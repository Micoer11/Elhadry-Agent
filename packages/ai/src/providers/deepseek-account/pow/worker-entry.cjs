'use strict';

/**
 * Worker-thread entry for solving DeepSeek's "DeepSeekHashV1" proof-of-work.
 *
 * DeepSeek's web client runs this algorithm in a browser Web Worker
 * (static/76608.*.js + static/8138.*.js). We run the same vendored worker code
 * inside Node/Bun worker_threads so the main event loop is never blocked.
 */
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const chunkSource = fs.readFileSync(path.join(__dirname, 'vendor', 'pow-chunk-8138.js'), 'utf8');
let workerSource = fs.readFileSync(path.join(__dirname, 'vendor', 'pow-worker.js'), 'utf8');

// The bundled worker assigns `onmessage = handler` at module scope. A strict
// module cannot assign to an undeclared identifier, so rename it to a global
// hook that we can call ourselves once the bundle has initialised.
workerSource = workerSource.replace('onmessage=t=>{', 'globalThis.__deepseekPowHandler=t=>{');

globalThis.self = globalThis;
globalThis.rspackChunk_deepseek_chat = [];
globalThis.importScripts = () => {
  vm.runInThisContext(chunkSource, { filename: 'deepseek-pow-chunk-8138.js' });
};
globalThis.postMessage = (message) => parentPort.postMessage(message);

vm.runInThisContext(workerSource, { filename: 'deepseek-pow-worker.js' });

let initialized = false;
let waitingChallenge = null;

function initHandler() {
  if (initialized) return true;
  if (typeof globalThis.__deepseekPowHandler !== 'function') return false;
  initialized = true;
  if (waitingChallenge) {
    const challenge = waitingChallenge;
    waitingChallenge = null;
    globalThis.__deepseekPowHandler({ data: { type: 'pow-challenge', challenge } });
  }
  return true;
}

parentPort.on('message', (challenge) => {
  if (!challenge || typeof challenge !== 'object') {
    parentPort.postMessage({ type: 'pow-error', error: 'Invalid challenge payload' });
    return;
  }
  if (initHandler()) {
    globalThis.__deepseekPowHandler({ data: { type: 'pow-challenge', challenge } });
    return;
  }
  waitingChallenge = challenge;
  const started = Date.now();
  const timer = setInterval(() => {
    if (initHandler()) {
      clearInterval(timer);
    } else if (Date.now() - started > 5000) {
      clearInterval(timer);
      parentPort.postMessage({ type: 'pow-error', error: 'PoW worker failed to initialise' });
    }
  }, 5);
});
