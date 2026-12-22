import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"

/**
 * Live speech recognition through Google's speech recognition service, the same keyless endpoint
 * Chromium's Web Speech API uses. Every chunk is probed for Arabic (Egyptian/MSA) and English in
 * parallel, independent of the interface language. When both probes return competing text, the
 * locally cached tiny Whisper model only performs language detection to decide which transcript to
 * keep; it never replaces the transcript unless Google is unreachable, in which case it falls back
 * to local faster-whisper transcription so dictation still works offline.
 */
const helperSource = String.raw`
import sys, json, base64, os, threading, time, unicodedata
import urllib.request, urllib.parse
import concurrent.futures as cf
import numpy as np

GOOGLE_KEY = "AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw"
GOOGLE_URL = "https://www.google.com/speech-api/v2/recognize"
LANGUAGES = (("ar", "ar-EG"), ("en", "en-US"))
GOOGLE_TIMEOUT = 8
EMIT_LOCK = threading.Lock()
DETECTOR_READY = threading.Event()
DETECT_LOCK = threading.Lock()
DETECTOR = None
FALLBACK = None
FALLBACK_LOCK = threading.Lock()

def emit(payload):
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    with EMIT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()

def clean(text):
    if not text:
        return ""
    text = "".join(ch for ch in text if unicodedata.category(ch) != "Cf")
    return " ".join(text.replace("\u200b", " ").split())

def has_arabic(text):
    return any("\u0600" <= ch <= "\u06ff" for ch in text)

def load_detector():
    global DETECTOR
    try:
        from faster_whisper import WhisperModel
        name = os.environ.get("ELHADRY_DICTATION_DETECT_MODEL") or "tiny"
        threads = max(1, min(6, os.cpu_count() or 2))
        DETECTOR = WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=threads, local_files_only=True)
    except Exception as error:
        DETECTOR = None
        emit({"log": "language detector unavailable: " + type(error).__name__})
    finally:
        DETECTOR_READY.set()

def detect_language(samples):
    if not DETECTOR_READY.wait(timeout=8):
        return None, 0.0
    with DETECT_LOCK:
        model = DETECTOR
        if model is None:
            return None, 0.0
        try:
            result = model.detect_language(audio=samples)
            return result[0], float(result[1])
        except Exception:
            return None, 0.0

def google(lang, pcm):
    params = urllib.parse.urlencode({"client": "chromium", "lang": lang, "key": GOOGLE_KEY, "pFilter": 0})
    request = urllib.request.Request(
        GOOGLE_URL + "?" + params,
        data=pcm,
        headers={
            "Content-Type": "audio/l16; rate=16000; channels=1",
            "User-Agent": "Mozilla/5.0",
        },
    )
    with urllib.request.urlopen(request, timeout=GOOGLE_TIMEOUT) as response:
        body = response.read().decode("utf-8", "replace")
    best = None
    for line in body.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            data = json.loads(line)
        except Exception:
            continue
        results = data.get("result")
        if not results:
            continue
        alternatives = results[0].get("alternative") or []
        if not alternatives:
            continue
        transcript = clean(alternatives[0].get("transcript"))
        if transcript:
            best = transcript
    return best

def google_retry(lang, pcm):
    last_error = None
    for attempt in range(2):
        try:
            return google(lang, pcm)
        except Exception as error:
            last_error = error
            if attempt == 0:
                time.sleep(0.25)
    raise last_error

def local_transcribe(samples):
    global FALLBACK
    with FALLBACK_LOCK:
        if FALLBACK is None:
            from faster_whisper import WhisperModel
            name = os.environ.get("ELHADRY_DICTATION_MODEL") or "small"
            threads = max(1, min(4, os.cpu_count() or 2))
            FALLBACK = WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=threads)
        model = FALLBACK
    segments, _ = model.transcribe(
        samples,
        language=None,
        beam_size=5,
        vad_filter=True,
        condition_on_previous_text=False,
        without_timestamps=True,
    )
    return clean(" ".join(segment.text for segment in segments if segment.text))

def choose(ar_text, en_text, language, confidence):
    ar_text = clean(ar_text)
    en_text = clean(en_text)
    if not ar_text and not en_text:
        return ""
    if ar_text and not en_text:
        return ar_text
    if en_text and not ar_text:
        return en_text
    ar_script = has_arabic(ar_text)
    en_script = has_arabic(en_text)
    if ar_script and not en_script:
        # Both probes returned text. The Arabic probe produced Arabic script; the English probe
        # produced Latin text, which is either correct English speech or a hallucinated English
        # phrase for Arabic speech. Only a confident local language decision overrides Arabic.
        if language == "en" and confidence >= 0.5:
            return en_text
        if language == "ar" and confidence >= 0.5:
            return ar_text
        return ar_text
    if en_script and not ar_script:
        return en_text
    if not ar_script and not en_script:
        # Both probes returned Latin script; the Arabic probe is echoing English speech.
        return en_text
    return ar_text

threading.Thread(target=load_detector, name="dictation-detector", daemon=True).start()
emit({"ready": True})

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = {}
    try:
        req = json.loads(line)
        op = req.get("op")
        if op == "close":
            break
        if op == "warmup":
            emit({"id": req.get("id"), "text": "", "engine": "google"})
            continue
        raw = base64.b64decode(req.get("audio") or "")
        if not raw:
            emit({"id": req.get("id"), "text": ""})
            continue
        pcm = raw if len(raw) % 2 == 0 else raw[:-1]
        samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        texts = {}
        failed = False
        with cf.ThreadPoolExecutor(2) as pool:
            futures = {key: pool.submit(google_retry, tag, pcm) for key, tag in LANGUAGES}
            for key, future in futures.items():
                try:
                    texts[key] = future.result()
                except Exception:
                    texts[key] = None
                    failed = True
        ar_text = texts.get("ar")
        en_text = texts.get("en")
        if ar_text is None and en_text is None and failed:
            result = local_transcribe(samples)
            engine = "local"
            language = None
        else:
            language = None
            confidence = 0.0
            ar_clean = clean(ar_text)
            en_clean = clean(en_text)
            # Only probe the audio language when the two recognizers returned competing text and
            # the Arabic probe produced Arabic script; every other case resolves without detection.
            if ar_clean and en_clean and has_arabic(ar_clean) and not has_arabic(en_clean):
                language, confidence = detect_language(samples)
            result = choose(ar_text, en_text, language, confidence)
            engine = "google"
        emit({"id": req.get("id"), "text": clean(result), "engine": engine, "language": language})
    except Exception as error:
        emit({"id": req.get("id") if isinstance(req, dict) else None, "error": f"{type(error).__name__}: {error}"})
`

type Pending = {
  resolve: (text: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const REQUEST_TIMEOUT_MS = 90_000

export function createDictation() {
  let child: ChildProcessWithoutNullStreams | undefined
  let buffer = ""
  let stderr = ""
  let nextID = 1
  const pending = new Map<number, Pending>()

  const rejectPending = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }

    pending.clear()
  }

  const stop = () => {
    const current = child
    child = undefined
    buffer = ""
    stderr = ""

    if (!current) return

    try {
      current.stdin.write(JSON.stringify({ op: "close" }) + "\n")
    } catch {}

    try {
      current.kill()
    } catch {}
  }

  const failAll = (error: Error) => {
    stop()
    rejectPending(error)
  }

  const handleLine = (line: string) => {
    if (!line.trim()) return
    let message: { id?: number; text?: string; error?: string; ready?: boolean; log?: string }

    try {
      message = JSON.parse(line)
    } catch {
      return
    }

    if (message.id === undefined) {
      if (message.log) console.warn("[dictation] helper:", message.log)

      return
    }

    const entry = pending.get(message.id)

    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)

    if (message.error) entry.reject(new Error(message.error))
    else entry.resolve(message.text ?? "")
  }

  const ensure = () => {
    if (child) return child
    const command = process.env.ELHADRY_PYTHON || (process.platform === "win32" ? "python" : "python3")

    const spawned = spawn(command, ["-u", "-c", helperSource], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
      },
    })

    child = spawned
    buffer = ""
    stderr = ""
    spawned.stdout.setEncoding("utf8")
    spawned.stdout.on("data", (chunk: string) => {
      buffer += chunk
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      lines.forEach(handleLine)
    })
    spawned.stderr.setEncoding("utf8")
    spawned.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    spawned.on("error", (error) => {
      if (child !== spawned) return
      child = undefined
      rejectPending(new Error(`dictation helper failed to start: ${error.message}`))
    })
    spawned.on("exit", (code) => {
      if (child !== spawned) return
      child = undefined
      buffer = ""
      rejectPending(new Error(`dictation helper exited (${code ?? "signal"}) ${stderr.trim().slice(-300)}`))
    })
    spawned.stdin.on("error", () => undefined)

    return spawned
  }

  const transcribe = (audio: Uint8Array, language: string) =>
    new Promise<string>((resolve, reject) => {
      let proc: ChildProcessWithoutNullStreams

      try {
        proc = ensure()
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))

        return
      }

      const id = nextID++

      const timer = setTimeout(() => {
        if (!pending.delete(id)) return
        reject(new Error("dictation timed out"))
      }, REQUEST_TIMEOUT_MS)

      pending.set(id, { resolve, reject, timer })
      const bytes = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)

      const payload = {
        id,
        op: bytes.length === 0 ? "warmup" : "transcribe",
        language,
        audio: bytes.length === 0 ? "" : bytes.toString("base64"),
      }

      try {
        proc.stdin.write(JSON.stringify(payload) + "\n")
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })

  const dispose = () => {
    failAll(new Error("dictation closed"))
  }

  return { transcribe, dispose }
}
