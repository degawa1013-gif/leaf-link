/* 試験用: Chrome DevTools Protocol を --remote-debugging-pipe で使う最小のクライアント（npm のパッケージは使わない）。
   google-chrome（環境変数 CHROME で変更可）を headless で起動し、ページを開いて操作する。 */
'use strict';
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const os = require('os');
const path = require('path');

async function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cdp-'));
  const proc = spawn(process.env.CHROME || 'google-chrome', [
    '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-extensions', `--user-data-dir=${dir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const toChrome = proc.stdio[3];
  const fromChrome = proc.stdio[4];
  const decoder = new StringDecoder('utf8');
  const pending = new Map();
  const listeners = new Set();
  let id = 0;
  let buf = '';
  fromChrome.on('data', chunk => {
    buf += decoder.write(chunk);
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else {
        for (const fn of listeners) fn(msg);
      }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const msg = { id: ++id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    pending.set(msg.id, { resolve, reject, method });
    toChrome.write(JSON.stringify(msg) + '\0');
  });
  const close = async () => {
    try { await Promise.race([send('Browser.close'), new Promise(r => setTimeout(r, 2000))]); } catch (e) { /* 終了済み */ }
    const exited = proc.exitCode !== null ? Promise.resolve() : new Promise(r => proc.once('exit', r));
    proc.kill('SIGKILL');
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    // Chrome の子プロセスが少し遅れて書き込むことがあるので、何度か試す（消せなくても試験の結果は変えない）
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { /* 一時フォルダが残るだけ */ }
  };
  return { send, listeners, close };
}

// 1 枚のタブを開いて、そのタブ用の操作をまとめて返す
async function openTab(browser, { preload = [], intercept = [], onRequest } = {}) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => browser.send(method, params, sessionId);
  const consoleLines = [];
  const exceptions = [];
  const onMsg = msg => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.consoleAPICalled') {
      consoleLines.push(msg.params.args.map(a => a.value !== undefined ? a.value : a.description).join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      exceptions.push((d.exception && d.exception.description) || d.text);
    } else if (msg.method === 'Fetch.requestPaused') {
      const { requestId, request } = msg.params;
      Promise.resolve(onRequest ? onRequest(request) : { status: 404, body: '' }).then(res => (res.fail
        ? s('Fetch.failRequest', { requestId, errorReason: 'Failed' })   // CORS で読めないときなど、ページからは失敗に見える
        : s('Fetch.fulfillRequest', {
        requestId, responseCode: res.status || 200,
        responseHeaders: [{ name: 'Content-Type', value: res.type || 'application/json' },
          { name: 'Access-Control-Allow-Origin', value: '*' }],
        body: Buffer.from(res.body || '').toString('base64'),
      }))).catch(() => {});
    }
  };
  browser.listeners.add(onMsg);
  await s('Page.enable');
  await s('Runtime.enable');
  for (const source of preload) await s('Page.addScriptToEvaluateOnNewDocument', { source });
  if (intercept.length) await s('Fetch.enable', { patterns: intercept.map(urlPattern => ({ urlPattern })) });

  const evaluate = async expr => {
    const r = await s('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('evaluate: ' + (r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text));
    return r.result.value;
  };
  const tab = {
    send: s, evaluate, consoleLines, exceptions,
    async goto(url) {
      const loaded = new Promise(resolve => {
        const fn = msg => { if (msg.sessionId === sessionId && msg.method === 'Page.loadEventFired') { browser.listeners.delete(fn); resolve(); } };
        browser.listeners.add(fn);
      });
      await s('Page.navigate', { url });
      await loaded;
    },
    // 本物の指の操作と同じ扱い（ユーザー操作の印が付く）でクリックする
    async click(selector) {
      const box = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null;
        e.scrollIntoView({block: 'center'}); const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; })()`);
      if (!box) throw new Error('見つからない: ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await s('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      }
    },
    async waitFor(expr, ms = 10000, label = expr) {
      const end = Date.now() + ms;
      for (;;) {
        const v = await evaluate(expr).catch(() => undefined);
        if (v) return v;
        if (Date.now() > end) throw new Error(`待ちきれなかった（${ms}ms）: ${label}`);
        await new Promise(r => setTimeout(r, 50));
      }
    },
    async close() {
      browser.listeners.delete(onMsg);
      await browser.send('Target.closeTarget', { targetId }).catch(() => {});
    },
  };
  return tab;
}

module.exports = { launch, openTab };
