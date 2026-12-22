import { createStore } from "solid-js/store"

export type DictationPhase = "idle" | "starting" | "listening"

export type DictationError = "unsupported" | "denied" | "failed" | "noSpeech"

export type ComposerDictationOptions = {
  /** Converts 16 kHz mono 16-bit PCM audio into text. */
  transcribe?: (audio: Uint8Array, language: string) => Promise<string>
  language: () => string
  onText: (text: string) => void
  onError: (error: DictationError) => void
}

const SAMPLE_RATE = 16000

const MIN_CHUNK_MS = 220

const MAX_CHUNK_MS = 3200

const SILENCE_FLUSH_MS = 620

const MIN_REPORTABLE_MS = 600

const VAD_THRESHOLD = 0.008

function isPermissionDenied<Input>(error: Input) {
  if (!(error instanceof DOMException)) return false

  return error.name === "NotAllowedError" || error.name === "SecurityError" || error.name === "PermissionDeniedError"
}

/**
 * Live dictation through Google's speech recognition service. Audio stays local until a short voiced chunk is
 * complete, then the chunk is transcribed and appended to the composer. Nothing is kept after the session ends.
 */
export function createComposerDictation(options: ComposerDictationOptions) {
  const [state, setState] = createStore<{ phase: DictationPhase; error: DictationError | undefined }>({
    phase: "idle",
    error: undefined,
  })

  let session = 0
  let stopCapture: (() => void) | undefined
  let disposeCapture: (() => void) | undefined

  const report = (error: DictationError) => {
    setState("error", error)
    options.onError(error)
  }

  const stop = () => {
    session += 1

    const finish = stopCapture
    stopCapture = undefined
    disposeCapture = undefined
    finish?.()

    if (state.phase !== "idle") setState({ phase: "idle", error: undefined })
  }

  const start = async () => {
    if (state.phase !== "idle") return

    const transcribe = options.transcribe

    if (
      !transcribe ||
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === "undefined"
    ) {
      report("unsupported")

      return
    }

    const run = ++session
    setState({ phase: "starting", error: undefined })

    let stream: MediaStream

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
    } catch (error) {
      if (run !== session) return
      setState("phase", "idle")
      report(isPermissionDenied(error) ? "denied" : "failed")

      return
    }

    if (run !== session) {
      stream.getTracks().forEach((track) => track.stop())

      return
    }

    // Warm the local recognizer while the user starts speaking so the first chunk is not delayed.
    void transcribe(new Uint8Array(0), options.language()).catch(() => undefined)

    let context: AudioContext | undefined
    let source: MediaStreamAudioSourceNode | undefined
    let processor: ScriptProcessorNode | undefined
    let mute: GainNode | undefined

    const releaseNodes = () => {
      try {
        processor?.disconnect()
        source?.disconnect()
        mute?.disconnect()
      } catch {}

      processor = undefined
      source = undefined
      mute = undefined
      stream.getTracks().forEach((track) => track.stop())

      if (context) void context.close().catch(() => undefined)
      context = undefined
    }

    try {
      context = new AudioContext()
      await context.resume().catch(() => undefined)

      if (run !== session) {
        stream.getTracks().forEach((track) => track.stop())
        void context.close().catch(() => undefined)

        return
      }

      source = context.createMediaStreamSource(stream)
      processor = context.createScriptProcessor(4096, 1, 1)
      mute = context.createGain()
      mute.gain.value = 0
      source.connect(processor)
      processor.connect(mute)
      mute.connect(context.destination)

      const inputRate = context.sampleRate
      const language = options.language()
      const rawBlockSize = Math.max(256, Math.round(inputRate * 0.16))
      let raw: number[] = []
      let chunk: number[] = []
      let speech = false
      let voicedInChunk = false
      let silenceMs = 0
      let elapsedMs = 0
      let recognizedAny = false
      let reportedFailure = false
      let pending = Promise.resolve()
      let finished = false
      let disposed = false

      const flush = () => {
        const samples = chunk
        const detected = voicedInChunk
        chunk = []
        voicedInChunk = false
        speech = false
        silenceMs = 0

        if (!detected || samples.length < Math.round((SAMPLE_RATE * MIN_CHUNK_MS) / 1000)) return

        const pcm = new Int16Array(samples.length)

        for (let index = 0; index < samples.length; index++) {
          const sample = Math.max(-1, Math.min(1, samples[index]!))
          pcm[index] = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff)
        }

        const audio = new Uint8Array(pcm.buffer)
        pending = pending.then(async () => {
          if (disposed) return

          try {
            const text = await transcribe(audio, language)

            if (disposed) return

            if (text.trim()) {
              recognizedAny = true
              options.onText(text.trim())
            }
          } catch (error) {
            console.warn("[dictation] transcription chunk failed", error)

            if (disposed || reportedFailure) return
            reportedFailure = true
            finished = true
            releaseNodes()

            if (run === session) {
              session += 1
              stopCapture = undefined
              disposeCapture = undefined
              setState("phase", "idle")
            }

            report("failed")
          }
        })
      }

      const finish = () => {
        if (finished || disposed) return
        finished = true
        flush()
        releaseNodes()
        void pending.then(() => {
          if (recognizedAny || reportedFailure || disposed) return

          if (elapsedMs >= MIN_REPORTABLE_MS) report("noSpeech")
        })
      }

      stopCapture = finish
      disposeCapture = () => {
        disposed = true
        finished = true
        releaseNodes()
      }

      processor.onaudioprocess = (event) => {
        if (finished || disposed) return
        const data = event.inputBuffer.getChannelData(0)
        const bufferMs = (data.length / inputRate) * 1000
        elapsedMs += bufferMs

        let energy = 0

        for (let index = 0; index < data.length; index++) energy += data[index]! * data[index]!
        const rms = Math.sqrt(energy / data.length)
        const voiced = rms >= VAD_THRESHOLD

        if (voiced && !speech) {
          speech = true
          silenceMs = 0
        }

        for (let index = 0; index < data.length; index++) raw.push(data[index]!)

        if (raw.length >= rawBlockSize) {
          if (speech || voiced) {
            const step = inputRate / SAMPLE_RATE
            const count = Math.floor((raw.length - 1) / step)
            const block = raw

            for (let index = 0; index < count; index++) {
              const position = index * step
              const base = Math.floor(position)
              const fraction = position - base
              const value = block[base]! + (block[base + 1]! - block[base]!) * fraction
              chunk.push(value)
            }

            if (voiced) voicedInChunk = true
          }

          raw = []
        }

        if (!speech) return

        if (voiced) {
          silenceMs = 0
        } else {
          silenceMs += bufferMs
        }

        const chunkMs = (chunk.length / SAMPLE_RATE) * 1000

        if (voicedInChunk && chunkMs >= MIN_CHUNK_MS && (silenceMs >= SILENCE_FLUSH_MS || chunkMs >= MAX_CHUNK_MS)) {
          flush()
        } else if (!voicedInChunk && chunkMs > 900) {
          chunk = []
          speech = false
          silenceMs = 0
        }
      }

      if (run !== session) {
        releaseNodes()

        return
      }

      setState("phase", "listening")
    } catch {
      releaseNodes()

      if (run === session) {
        setState("phase", "idle")
        report("failed")
      }
    }
  }

  const toggle = () => {
    if (state.phase === "idle") void start()
    else stop()
  }

  const dispose = () => {
    disposeCapture?.()
    disposeCapture = undefined
    stopCapture = undefined
    session += 1
  }

  return { state, start, stop, toggle, dispose }
}
