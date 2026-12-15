// Branded HTML pages for local OAuth callback servers.
//
// These are served by the loopback HTTP servers that finish an OAuth exchange
// (MCP, Codex/ChatGPT, xAI, Snowflake, DigitalOcean, ...). The functions return
// a fully self-contained HTML string with no external assets, so they work
// offline and drop into any transport (`res.end(...)`, Effect `response.end`,
// etc.).
//
// The visual language mirrors the Elhadry Agent app: the design tokens are a curated
// subset of the OC-2 semantic tokens in `packages/ui/src/styles/theme.css`, and
// the wordmark is the same geometry as `packages/ui/src/components/logo.tsx`.
// Keep this file in sync with those sources when the brand changes.

import { LOGO_DATA_URI } from "./logo.js"

export interface CallbackPageOptions {
  /** Friendly integration name shown as a subtitle, e.g. "xAI", "Snowflake", "MCP". */
  provider?: string
  /** Copy variant: an MCP server was added to the app rather than a provider authorization finishing. */
  context?: "oauth" | "mcp"
  /** Extra confirmation line shown under the message, in the reader's own language. */
  note?: string
  /** Attempt to close the window shortly after success. Defaults to true. */
  autoClose?: boolean
}

export function success(options?: CallbackPageOptions) {
  const provider = options?.provider
  const added = options?.context === "mcp"
  return renderDocument({
    title: added ? "Server added" : "Authorization successful",
    body: renderCard({
      status: "success",
      headline: added ? "Server added successfully" : "Authorization successful",
      message: provider
        ? added
          ? `${escapeHtml(provider)} is now connected to Elhadry Agent.`
          : `Elhadry Agent is now connected to ${escapeHtml(provider)}.`
        : added
          ? "The server is now connected to Elhadry Agent."
          : "Elhadry Agent is now authorized.",
      note: options?.note,
      footnote: "You can close this window.",
    }),
    script: options?.autoClose === false ? undefined : AUTO_CLOSE_SCRIPT,
  })
}

export function error(detail: string, options?: CallbackPageOptions) {
  const provider = options?.provider
  return renderDocument({
    title: "Authorization failed",
    body: renderCard({
      status: "error",
      headline: "Authorization failed",
      message: provider
        ? `Elhadry Agent couldn't finish connecting to ${escapeHtml(provider)}.`
        : "Elhadry Agent couldn't complete authorization.",
      detail,
      footnote: "Close this window and try again from Elhadry Agent.",
    }),
  })
}

export interface BootstrapOptions {
  /** Same-origin path the in-browser script POSTs the parsed callback to. */
  tokenPath: string
  provider?: string
}

// For flows where the credential arrives in the URL fragment (implicit grant),
// the browser must relay it back to the loopback server. This renders a pending
// page whose script reads the fragment, POSTs it to `tokenPath`, then resolves
// to the success or error state in place.
export function bootstrap(options: BootstrapOptions) {
  return renderDocument({
    title: "Finishing sign-in",
    body: renderCard({
      status: "pending",
      headline: "Finishing sign-in",
      message: options.provider
        ? `Completing your ${escapeHtml(options.provider)} authorization.`
        : "Completing authorization.",
      footnote: "You can close this window once sign-in finishes.",
    }),
    script: bootstrapScript(options),
  })
}

export * as OauthCallbackPage from "./page.js"

type Status = "pending" | "success" | "error"

function renderCard(input: {
  status: Status
  headline: string
  message: string
  note?: string
  detail?: string
  footnote: string
}) {
  const detail = input.detail?.trim()
  return `<main class="card" id="oc-card" data-status="${input.status}" role="status" aria-live="polite">
      <div class="glow" aria-hidden="true"></div>
      <header class="brand">
        <img class="brand-mark" src="${LOGO_DATA_URI}" alt="" width="40" height="40" />
        <span class="brand-name">Elhadry Agent</span>
      </header>
      <div class="status" aria-hidden="true">
        <span class="icon icon-pending">${ICON_SPINNER}</span>
        <span class="icon icon-success">${ICON_CHECK}</span>
        <span class="icon icon-error">${ICON_CROSS}</span>
      </div>
      <h1 class="headline" id="oc-headline">${escapeHtml(input.headline)}</h1>
      <p class="message" id="oc-message">${input.message}</p>
      ${input.note ? `<p class="note" id="oc-note" dir="rtl" lang="ar">${escapeHtml(input.note)}</p>` : ""}
      <pre class="detail" id="oc-detail"${detail ? "" : " hidden"}>${detail ? escapeHtml(detail) : ""}</pre>
      <p class="footnote" id="oc-footnote">${escapeHtml(input.footnote)}</p>
    </main>`
}

function renderDocument(input: { title: string; body: string; script?: string }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${escapeHtml(input.title)} · Elhadry Agent</title>
    <style>${STYLES}</style>
  </head>
  <body>
    ${input.body}${input.script ? `\n    <script>${input.script}</script>` : ""}
  </body>
</html>`
}

const AUTO_CLOSE_SCRIPT = `setTimeout(function(){try{window.close()}catch(e){}},2500)`

function bootstrapScript(options: BootstrapOptions) {
  return `var PROVIDER=${scriptString(options.provider ?? "")};
var TOKEN_URL=new URL(${scriptString(options.tokenPath)},window.location.origin).href;
(function(){
  var card=document.getElementById("oc-card"),headline=document.getElementById("oc-headline"),message=document.getElementById("oc-message"),detail=document.getElementById("oc-detail"),footnote=document.getElementById("oc-footnote");
  function fail(text){card.dataset.status="error";headline.textContent="Authorization failed";message.textContent=PROVIDER?("Elhadry Agent couldn't finish connecting to "+PROVIDER+"."):"Elhadry Agent couldn't complete authorization.";if(text){detail.textContent=text;detail.hidden=false}footnote.textContent="Close this window and try again from Elhadry Agent."}
  function ok(){card.dataset.status="success";headline.textContent="Authorization successful";message.textContent=PROVIDER?("Elhadry Agent is now connected to "+PROVIDER+"."):"Elhadry Agent is now authorized.";detail.hidden=true;footnote.textContent="You can close this window.";setTimeout(function(){try{window.close()}catch(e){}},2500)}
  try{
    var hash=new URLSearchParams((window.location.hash||"").slice(1));
    var search=new URLSearchParams(window.location.search||"");
    var err=hash.get("error")||search.get("error");
    var errDescription=hash.get("error_description")||search.get("error_description");
    var body=err?{error:err,error_description:errDescription||""}:{access_token:hash.get("access_token")||"",expires_in:hash.get("expires_in")||"0",state:hash.get("state")||""};
    fetch(TOKEN_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(res){
      if(!res.ok)return res.text().catch(function(){return""}).then(function(t){throw new Error(t||("callback failed ("+res.status+")"))});
      if(err){fail(errDescription||err);return}
      ok();
    }).catch(function(e){fail(String(e&&e.message?e.message:e))});
  }catch(e){fail(String(e&&e.message?e.message:e))}
})()`
}

function scriptString(value: string) {
  return JSON.stringify(value).replaceAll("<", "\\u003c")
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

// Curated subset of OC-2 tokens (packages/ui/src/styles/theme.css). Default is
// light; dark applies via prefers-color-scheme. The [data-theme] selectors let a
// host force a scheme without changing the default.
const LIGHT_VARS = `
    --oc-bg: #f8f8f8;
    --oc-card: #fcfcfc;
    --oc-text-strong: #171717;
    --oc-text-base: #6f6f6f;
    --oc-text-weak: #8f8f8f;
    --oc-border-weak: #e5e5e5;
    --oc-icon-strong: #171717;
    --oc-icon-base: #8f8f8f;
    --oc-icon-weak: #dbdbdb;
    --oc-success: #2dba26;
    --oc-error: #ed4831;
    --oc-detail-bg: #fff8f6;
    --oc-detail-border: #fdc3b7;
    --oc-shadow: 0 16px 48px -6px rgba(0,0,0,.10), 0 6px 12px -2px rgba(0,0,0,.05), 0 1px 2px rgba(0,0,0,.06);`

const DARK_VARS = `
    --oc-bg: #101010;
    --oc-card: #161616;
    --oc-text-strong: rgba(255,255,255,.936);
    --oc-text-base: rgba(255,255,255,.618);
    --oc-text-weak: rgba(255,255,255,.422);
    --oc-border-weak: #282828;
    --oc-icon-strong: #ededed;
    --oc-icon-base: #7e7e7e;
    --oc-icon-weak: #343434;
    --oc-success: #12c905;
    --oc-error: #fc533a;
    --oc-detail-bg: #28110c;
    --oc-detail-border: #6a1206;
    --oc-shadow: 0 16px 48px -6px rgba(0,0,0,.55), 0 6px 12px -2px rgba(0,0,0,.35), 0 1px 2px rgba(0,0,0,.4);`

const STYLES = `
  :root { color-scheme: light dark;${LIGHT_VARS}
    --oc-font-sans: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --oc-font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
    --oc-accent: #2563eb;
    --oc-success-soft: rgba(45, 186, 38, 0.12);
    --oc-error-soft: rgba(237, 72, 49, 0.12);
  }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {${DARK_VARS}
      --oc-accent: #60a5fa;
      --oc-success-soft: rgba(18, 201, 5, 0.14);
      --oc-error-soft: rgba(252, 83, 58, 0.14);
  } }
  :root[data-theme="dark"] {${DARK_VARS}
      --oc-accent: #60a5fa;
      --oc-success-soft: rgba(18, 201, 5, 0.14);
      --oc-error-soft: rgba(252, 83, 58, 0.14);
  }
  :root[data-theme="light"] {${LIGHT_VARS}
      --oc-accent: #2563eb;
      --oc-success-soft: rgba(45, 186, 38, 0.12);
      --oc-error-soft: rgba(237, 72, 49, 0.12);
  }

  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
    background:
      radial-gradient(56rem 32rem at 50% -12%, rgba(96, 165, 250, 0.16), transparent 70%),
      var(--oc-bg);
    color: var(--oc-text-base);
    font-family: var(--oc-font-sans);
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .card {
    position: relative;
    overflow: hidden;
    width: min(100%, 29rem);
    padding: 2rem 2rem 1.75rem;
    background: var(--oc-card);
    border: 1px solid var(--oc-border-weak);
    border-radius: 22px;
    box-shadow: var(--oc-shadow);
    text-align: center;
  }
  .glow {
    position: absolute;
    inset: 0 0 auto 0;
    height: 7rem;
    background: radial-gradient(22rem 9rem at 50% 0%, var(--oc-success-soft), transparent 72%);
    opacity: 0;
    transition: opacity 0.25s ease;
    pointer-events: none;
  }
  .card[data-status="success"] .glow { opacity: 1; background: radial-gradient(22rem 9rem at 50% 0%, var(--oc-success-soft), transparent 72%); }
  .card[data-status="error"] .glow { opacity: 1; background: radial-gradient(22rem 9rem at 50% 0%, var(--oc-error-soft), transparent 72%); }
  .brand {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.3rem 0.85rem 0.3rem 0.3rem;
    border: 1px solid var(--oc-border-weak);
    border-radius: 999px;
    background: color-mix(in srgb, var(--oc-card) 82%, transparent);
  }
  .brand-mark { display: block; width: 34px; height: 34px; border-radius: 9px; }
  .brand-name { font-size: 0.9375rem; font-weight: 600; letter-spacing: -0.015em; color: var(--oc-text-strong); }
  .status {
    position: relative;
    display: flex;
    justify-content: center;
    margin: 1.75rem auto 1.125rem;
    width: 64px;
    height: 64px;
    border-radius: 50%;
    background: var(--oc-bg);
    border: 1px solid var(--oc-border-weak);
    align-items: center;
  }
  .card[data-status="success"] .status { background: var(--oc-success-soft); border-color: transparent; }
  .card[data-status="error"] .status { background: var(--oc-error-soft); border-color: transparent; }
  .icon { display: none; line-height: 0; }
  .icon svg { display: block; width: 30px; height: 30px; }
  .card[data-status="pending"] .icon-pending,
  .card[data-status="success"] .icon-success,
  .card[data-status="error"] .icon-error { display: block; }
  .icon-success { color: var(--oc-success); }
  .icon-error { color: var(--oc-error); }
  .icon-pending { color: var(--oc-accent); }
  .headline {
    position: relative;
    margin: 0;
    font-size: 1.375rem;
    font-weight: 650;
    line-height: 1.3;
    letter-spacing: -0.02em;
    color: var(--oc-text-strong);
  }
  .message { position: relative; margin: 0.5rem auto 0; max-width: 24rem; font-size: 0.9375rem; color: var(--oc-text-base); }
  .note {
    position: relative;
    display: inline-block;
    margin: 0.95rem 0 0;
    padding: 0.3rem 0.85rem;
    border-radius: 999px;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--oc-success);
    background: var(--oc-success-soft);
  }
  .detail {
    position: relative;
    margin: 1.25rem 0 0;
    padding: 0.75rem 0.875rem;
    text-align: left;
    font-family: var(--oc-font-mono);
    font-size: 0.8125rem;
    line-height: 1.55;
    color: var(--oc-text-strong);
    background: var(--oc-detail-bg);
    border: 1px solid var(--oc-detail-border);
    border-radius: 10px;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 9.5rem;
    overflow: auto;
  }
  .detail[hidden] { display: none; }
  .footnote {
    position: relative;
    margin: 1.5rem 0 0;
    padding-top: 1.125rem;
    border-top: 1px solid var(--oc-border-weak);
    font-size: 0.8125rem;
    color: var(--oc-text-weak);
  }
  .spinner { animation: oc-spin 0.8s linear infinite; transform-origin: center; }
  @keyframes oc-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
`

const ICON_CHECK = `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="m8.5 12.5 2.4 2.4 4.6-5.4" /></svg>`

const ICON_CROSS = `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" /></svg>`

const ICON_SPINNER = `<svg class="spinner" viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9" opacity="0.2" /><path d="M21 12a9 9 0 0 0-9-9" /></svg>`
