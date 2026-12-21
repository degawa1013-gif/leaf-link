#!/usr/bin/env node
/* ページ（tools/muse/app/）を、偽のアダプタ（実車の応答の記録）とつないで通しで試す。
   使い方: node test/test_page.js [試験名の一部]
   要るもの: node 22 以上、google-chrome（環境変数 CHROME で変更可）。npm のパッケージは使わない */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { launch, openTab } = require('./cdp');
const { fakeBluetoothSource } = require('./fake_bluetooth');

const P = require('./paths');
const APP = P.APP;
const fixture = JSON.parse(fs.readFileSync(path.join(P.FIXTURES, 'ze1_on.json'), 'utf8'));
const GAS = 'https://script.google.com/macros/s/TESTDEPLOYMENT_abcdef/exec';
const TOKEN = 'test-upload-key-1234567890';

function serve() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(APP, p.endsWith('/') ? p + 'index.html' : p);
    if (!file.startsWith(APP) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// 1 つのタブの最初の読み込みだけで、保存場所を空にして設定を入れる
const presetSource = settings => `(() => { try { if (!sessionStorage.getItem('__init')) { sessionStorage.setItem('__init', '1');
  localStorage.clear(); const s = ${JSON.stringify(settings)}; for (const k in s) localStorage.setItem(k, s[k]); } } catch (e) {} })();`;

const results = [];
function check(cond, msg) { if (!cond) throw new Error(msg); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 間隔を短くして、走行中・停車中・OFF の切り替えを数秒で試す
const FAST = `window.LEAF_TIMING = { drive: 250, park: 700, slow: 1500, upDrive: 600, upPark: 1200, offTries: 3, offWait: 250,
  backoff: [100, 200, 300], quiet: 3000, giveUp: 60000, adv: 150, locFresh: 600000,
  obd: { connect: 1500, discover: 1500, notify: 300, write: 1500, wake: 150, reply: 2500, settle: 100 } };`;
// Safari など、Bluetooth の無いブラウザのふり
const NO_BT = `Object.defineProperty(Navigator.prototype, 'bluetooth', { get: () => undefined, configurable: true });`;

async function run(browser, base, t) {
  const posts = [];
  const tab = await openTab(browser, {
    preload: [presetSource(t.settings || { 'leaf-gas': GAS, 'leaf-upload': TOKEN }), FAST,
      ...(t.preload || []), t.noBluetooth ? NO_BT : fakeBluetoothSource(t.cfg, fixture)],
    intercept: ['https://script.google.com/*'],
    onRequest: req => {
      if (/[?&]ping=1/.test(req.url)) return t.gasPing || { body: JSON.stringify({ ok: true, app: 'leaf-link' }) };
      posts.push({ url: req.url, method: req.method, body: req.postData ? JSON.parse(req.postData) : null });
      return { body: JSON.stringify({ ok: true }) };
    },
  });
  const started = Date.now();
  try {
    if (t.before) await t.before(tab, { browser, base });
    await tab.goto(base + (t.path || '/'));
    await t.run(tab, { posts, browser, base });
    check(!tab.exceptions.length, '例外: ' + tab.exceptions.join(' | '));
    if (!t.noBluetooth) {
      const cmds = await tab.evaluate(bt('commands'));
      check(cmds.every(c => /^AT/.test(c.cmd) || /^(21|22)[0-9A-F]{2,4}$/.test(c.cmd)), '読み取り以外の要求を送った');
      check(!cmds.some(c => !/^AT/.test(c.cmd) && c.sh === '7DF'), '宛先を決めずに（7DF に）要求を送った');
      check(!cmds.some(c => /^AT(Z|SP)/.test(c.cmd)), 'ATZ か ATSP を送った（記憶への書き込み・LED 試験は要らない）');
    }
    results.push({ name: t.name, ok: true, ms: Date.now() - started });
  } catch (e) {
    const status = await tab.evaluate("document.getElementById('status') && document.getElementById('status').textContent").catch(() => '?');
    const log = await tab.evaluate("document.getElementById('log') ? document.getElementById('log').textContent.split('\\n').slice(-14).join('\\n') : ''").catch(() => '');
    const cmds = await tab.evaluate('window.__bt ? window.__bt.commands.map(c => c.cmd).slice(-15).join(" ") : ""').catch(() => '');
    results.push({ name: t.name, ok: false, ms: Date.now() - started, error: e.message, status, log, cmds, console: tab.consoleLines.slice(-8) });
  } finally {
    await tab.close();
  }
}

const statusIs = re => `(() => { const t = document.getElementById('status').textContent; return ${re}.test(t) ? t : ''; })()`;
const bt = expr => `window.__bt.${expr}`;
const text = id => `document.getElementById(${JSON.stringify(id)}).textContent`;
const obdAfter = (cmds, t0) => cmds.filter(c => c.t > t0 && !/^AT/.test(c.cmd));

const TESTS = [
  {
    name: '手で読み始める: 選んで、読んで、送る（停車中）',
    async run(tab, { posts }) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/停車中.*読んだ/), 20000);
      check(/27\.1/.test(await tab.evaluate(text('t-soc'))), '残量の表示: ' + await tab.evaluate(text('t-soc')));
      await tab.waitFor(`${'document.getElementById("values").textContent.includes("急速 60")'}`, 5000, '充電回数の表示');
      for (let i = 0; i < 50 && !posts.length; i++) await sleep(100);
      check(posts.length >= 1, '送っていない');
      const b = posts[0].body;
      check(b.key === TOKEN && b.state === 'park' && b.data.soc === 27.09, '送った中身: ' + JSON.stringify(b).slice(0, 200));
      const cmds = await tab.evaluate(bt('commands'));
      check(cmds.filter(c => c.cmd === '221208' && c.sh === '740').length === 1, 'P で止まっているときのハンドル角は 1 回だけ読む');
      check(await tab.evaluate(bt('requestDevice')) === 1, '選択画面は 1 回');
      check(cmds.filter(c => c.cmd === 'ATFCSD300000').length === 1, '分割応答の設定は、つないだときに 1 回だけ');
      check(cmds.some(c => c.cmd === 'ATWS'), '初期値に戻していない（ATWS）');
      check(/0\.1/.test(await tab.evaluate(text('t-pow'))), '出力の表示: ' + await tab.evaluate(text('t-pow')));
      check(typeof b.data.power_kw === 'number' && typeof b.data.current_a === 'number', '出力・電流を送っていない');
      const opts = (await tab.evaluate(bt('requestOptions')))[0];
      check(opts.filters.some(f => f.services) && opts.optionalServices.includes('0000fff0-0000-1000-8000-00805f9b34fb'),
        'Bluefy 以外では名前とサービスの両方で探す: ' + JSON.stringify(opts).slice(0, 160));
      await tab.click('#go');   // 止める
      await tab.waitFor(statusIs(/止めた/), 3000);
      const t0 = Date.now();
      await sleep(1500);
      check(!obdAfter(await tab.evaluate(bt('commands')), t0 + 300).length, '止めたあとも読んでいる');
    },
  },
  {
    name: '応答ありの書き込みが番号（2）だけで失敗 → 応答なしに切り替えて読む',
    cfg: { withResponseFails: true, bareError: 2 },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|失敗|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
      check(await tab.evaluate(bt('writesWithout')) > 0, '応答なしで書いていない');
    },
  },
  {
    name: '既定は応答ありの書き込み（iOS の応答なしは届いた保証がない）',
    cfg: { withoutResponseDrops: true },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
      check(await tab.evaluate(bt('writesWithout')) === 0, '応答なしで書いた');
    },
  },
  {
    name: 'LELink 型（FFE0・窓口 1 つ・応答なしの書き込み無し）でも読む',
    cfg: { profile: 'FFE0', name: 'OBDBLE' },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
    },
  },
  {
    name: 'Vgate 型（18F0・名前が OBD で始まらない）でも読む',
    cfg: { profile: '18F0', name: 'vLinker MC-IOS' },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
    },
  },
  {
    name: '通知が on… でしか届かないブラウザでも読む',
    cfg: { handlerOnly: true },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
      check(/27\.1/.test(await tab.evaluate(text('t-soc'))), '残量の表示');
    },
  },
  {
    name: 'アダプタが寝ている（ATLP）→ 起こして読む',
    cfg: { asleep: true },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|止めた/), 30000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
    },
  },
  {
    name: '?auto=1・前に選んだアダプタあり → 押さずに読む・画面を消さない',
    cfg: { granted: true },
    path: '/?auto=1',
    async run(tab, { posts }) {
      await tab.waitFor(statusIs(/停車中.*読んだ/), 20000);
      check(await tab.evaluate(bt('requestDevice')) === 0, '選択画面を出した');
      check((await tab.evaluate(bt('dim'))).includes(true), '画面を消さない設定をしていない');
      for (let i = 0; i < 50 && !posts.length; i++) await sleep(100);
      check(posts.length >= 1, '送っていない');
    },
  },
  {
    name: '?auto=1・まだ選んでいない → 選択画面を出さずに案内する',
    path: '/?auto=1',
    async run(tab) {
      await tab.waitFor(statusIs(/最初の 1 回/), 5000);
      await sleep(300);
      check(await tab.evaluate(bt('requestDevice')) === 0, '指の操作なしで選択画面を出した');
      check(await tab.evaluate("document.getElementById('setup').open"), 'はじめての設定が開いていない');
    },
  },
  {
    name: '走行中（D・50km/h）→ 速く読み続け、ハンドル角は読まない、走行中として送る',
    cfg: { granted: true, override: { '797:221156': [0x04], '797:22121A': [0x01, 0xF4] } },
    path: '/?auto=1',
    async run(tab, { posts }) {
      await tab.waitFor(statusIs(/走行中.*読んだ/), 20000);
      await sleep(2500);
      const cmds = await tab.evaluate(bt('commands'));
      check(!cmds.some(c => c.sh === '740'), '走行中にハンドル角（ABS）へ送った');
      const fast = cmds.filter(c => c.cmd === '2101').length;
      check(fast >= 4, `走行中の読み取りが少ない（2101 を ${fast} 回）`);
      check(/50/.test(await tab.evaluate(text('t-spd'))), '車速: ' + await tab.evaluate(text('t-spd')));
      check(posts.some(p => p.body.state === 'drive'), '走行中として送っていない');
      const ups = posts.filter(p => p.body.state === 'drive').length;
      check(ups <= 6, `送りすぎ（${ups} 回）`);
    },
  },
  {
    name: '車が OFF になる → 3 回で止めて、OFF を送り、そのあとは送らない',
    cfg: { granted: true, carOffAfter: 40 },
    path: '/?auto=1',
    async run(tab, { posts }) {
      await tab.waitFor(statusIs(/車が OFF/), 30000);
      const t0 = Date.now();
      check(posts.some(p => p.body.state === 'off'), 'OFF を送っていない');
      const cmds = await tab.evaluate(bt('commands'));
      const offReqs = cmds.filter((c, i) => i > 0 && !/^AT/.test(c.cmd)).slice(-3);
      check(offReqs.every(c => c.cmd === '2101'), '応答しない間に最初の要求以外も送った: ' + offReqs.map(c => c.cmd).join(','));
      await sleep(1500);
      check(!obdAfter(await tab.evaluate(bt('commands')), t0).length, 'OFF とみなしたあとも要求を送った');
      check((await tab.evaluate(bt('dim'))).slice(-1)[0] === false, '画面を消せるように戻していない');
    },
  },
  {
    name: '途中で接続が切れる → つなぎ直して読み続ける',
    cfg: { granted: true, dropAfter: 45, override: { '797:221156': [0x04], '797:22121A': [0x00, 0xC8] } },
    path: '/?auto=1',
    async run(tab) {
      await tab.waitFor(`window.__bt.drops > 0`, 20000, '切れる');
      const t0 = Date.now();
      await tab.waitFor(`window.__bt.connects >= 2`, 10000, 'つなぎ直す');
      await tab.waitFor(`window.__bt.commands.filter(c => c.t > ${t0} && c.cmd === '2101').length >= 2`, 10000, 'つなぎ直したあとに読む');
      check(/走行中/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
    },
  },
  {
    name: '位置 → 送る中身に入る',
    cfg: { granted: true },
    path: '/?auto=1',
    async before(tab, { browser, base }) {
      await browser.send('Browser.grantPermissions', { origin: base, permissions: ['geolocation'] });
      await tab.send('Emulation.setGeolocationOverride', { latitude: 35.681236, longitude: 139.767125, accuracy: 12 });
    },
    async run(tab, { posts }) {
      await tab.waitFor(statusIs(/読んだ/), 20000);
      for (let i = 0; i < 50 && !posts.some(p => p.body.loc); i++) await sleep(100);
      const p = posts.find(x => x.body.loc);
      check(p && p.body.loc.lat === 35.68124 && p.body.loc.lon === 139.76713 && p.body.loc.acc === 12, '位置: ' + JSON.stringify(p && p.body.loc));
      check(/12/.test(await tab.evaluate(text('t-loc'))), '位置の表示');
    },
  },
  {
    name: '受け口のリンク（#gas=…&upload=…&read=…）→ 保存して、アドレス欄から消す',
    settings: {},
    path: `/#gas=${encodeURIComponent(GAS)}&upload=${TOKEN}&read=read-key-abcdefghijklmnop`,
    async run(tab) {
      await tab.waitFor(`localStorage.getItem('leaf-upload') === ${JSON.stringify(TOKEN)}`, 5000, '保存');
      check(await tab.evaluate("localStorage.getItem('leaf-read')") === 'read-key-abcdefghijklmnop', '読み取り用の合言葉');
      check(!(await tab.evaluate('location.hash')), 'アドレス欄に残っている');
      check(!(await tab.evaluate("document.getElementById('copy-muse').hidden")), 'Muse に伝える文のボタンが出ない');
    },
  },
  {
    name: 'Bluefy・広告にサービスが無いアダプタ → 名前だけで探して一覧に出す',
    cfg: { bluefy: true, advertisesService: false },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|選ばなかった|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
      const opts = (await tab.evaluate(bt('requestOptions')))[0];
      check(!opts.filters.some(f => f.services), 'Bluefy でサービスの条件を混ぜた');
      check(opts.optionalServices.includes('0000fff0-0000-1000-8000-00805f9b34fb'), '使う窓口を optionalServices に入れていない');
    },
  },
  {
    name: 'Bluefy・Bluetooth の準備前（すぐに「2」）→ 待って 1 回だけやり直し、選んで読む',
    cfg: { bluefy: true, stackAsleep: true },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|準備ができていない|選ばなかった|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
      check(await tab.evaluate(bt('requestDevice')) === 2, '選択画面の要求は 2 回（最初とやり直し）');
      check(await tab.evaluate(bt('availability')) >= 2, '準備の確認（getAvailability）をしていない');
    },
  },
  {
    name: 'Bluefy・一覧を閉じる（「2」）→「すべての機器から選ぶ」を出し、それで選んで読む',
    cfg: { bluefy: true, cancel: true },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/選ばなかった/), 10000);
      check(await tab.evaluate(bt('requestDevice')) === 1, '閉じたあとに勝手にやり直した');
      check(!(await tab.evaluate("document.getElementById('pick-all').hidden")), '「すべての機器から選ぶ」が出ない');
      await tab.evaluate('window.__fakeCar.set({ cancel: false })');
      await tab.click('#pick-all');
      await tab.waitFor(statusIs(/読んだ/), 20000);
      const last = (await tab.evaluate(bt('requestOptions'))).slice(-1)[0];
      check(last.acceptAllDevices === true && last.optionalServices.length >= 4, 'すべての機器から選んでいない: ' + JSON.stringify(last).slice(0, 120));
    },
  },
  {
    name: '受信開始の返事が来ない（Bluefy）→ そのまま進んで読む',
    cfg: { notifyHang: true },
    async run(tab) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/読んだ|失敗|止めた/), 20000);
      check(/読んだ/.test(await tab.evaluate(text('status'))), '状態: ' + await tab.evaluate(text('status')));
    },
  },
  {
    name: '接続が終わらない（iOS）→ 時間切れで取り消して、つなぎ直す',
    cfg: { granted: true, connectHang: 1 },
    path: '/?auto=1',
    async run(tab) {
      await tab.waitFor(statusIs(/読んだ/), 20000);
      check(await tab.evaluate(bt('aborted')) >= 1, '終わらない接続を取り消していない（disconnect）');
      check(await tab.evaluate(bt('connects')) >= 2, 'つなぎ直していない');
    },
  },
  {
    name: '途中でアダプタが初期値に戻る（LV RESET）→ 設定し直して読み続ける',
    cfg: { granted: true, lvResetAt: 5 },
    path: '/?auto=1',
    async run(tab) {
      await tab.waitFor(statusIs(/読んだ/), 20000);
      await tab.waitFor(`window.__bt.commands.filter(c => c.cmd === '2101').length >= 3`, 10000, '読み続ける');
      check(await tab.evaluate(bt('resets')) >= 2, 'LV RESET が起きていない');
      check(/27\.1/.test(await tab.evaluate(text('t-soc'))), '残量の表示');
    },
  },
  {
    name: '応答の乱れ（NUL・STOPPED・枠が 1 枚落ちる）→ 正しい値だけ使う',
    cfg: { nulIn: '2101', stoppedOnce: '221156', dropFrame: '2104' },
    async run(tab, { posts }) {
      await tab.click('#go');
      await tab.waitFor(statusIs(/停車中.*読んだ/), 20000);
      for (let i = 0; i < 50 && !posts.length; i++) await sleep(100);
      const d = posts[0].body.data;
      check(d.soc === 27.09, 'SOC: ' + d.soc);
      check(JSON.stringify(Object.keys(d.bat_temps_c)) === '["sensor1","sensor2","sensor4"]', '温度センサー: ' + JSON.stringify(d.bat_temps_c));
      check(Object.values(d.bat_temps_c).every(v => v > 2 && v < 7), '温度がずれた: ' + JSON.stringify(d.bat_temps_c));
      check(d.shift === 'P', 'シフト: ' + d.shift);
    },
  },
  {
    name: 'Safari など Bluetooth の無いブラウザ → 設定のリンクごと Bluefy へ渡すボタン',
    noBluetooth: true,
    settings: {},
    path: `/#gas=${encodeURIComponent(GAS)}&upload=${TOKEN}&read=read-key-abcdefghijklmnop`,
    async run(tab) {
      await tab.waitFor(`!document.getElementById('open-bluefy').hidden`, 10000, 'Bluefy で開くボタン');
      const href = await tab.evaluate("document.getElementById('open-bluefy').href");
      check(href.startsWith('bluefy://open?url='), 'リンク: ' + href);
      const inner = decodeURIComponent(href.slice('bluefy://open?url='.length));
      check(inner.includes('#gas=') && inner.includes('upload=' + TOKEN), '設定が渡らない: ' + inner);
      check(await tab.evaluate("document.getElementById('go').hidden"), '使えない「読み始める」を出している');
    },
  },
  {
    name: '2 つのタブ → あとから読み始めたタブだけが読む',
    cfg: { granted: true },
    path: '/?auto=1',
    async run(tab, { browser, base }) {
      await tab.waitFor(statusIs(/読んだ/), 20000);
      const other = await openTab(browser, { preload: [FAST, fakeBluetoothSource({ granted: true }, fixture)],
        intercept: ['https://script.google.com/*'], onRequest: () => ({ body: JSON.stringify({ ok: true, app: 'leaf-link' }) }) });
      try {
        await other.goto(base + '/?auto=1');
        await other.waitFor(statusIs(/読んだ/), 20000);
        await tab.waitFor(statusIs(/別のタブ/), 5000, '前のタブが止まる');
      } finally {
        await other.close();
      }
    },
  },
  {
    name: '受け口に届かない設定（「全員」でない）→ はじめての設定で知らせる',
    gasPing: { fail: true },
    async run(tab) {
      await tab.waitFor(`document.getElementById('s-gas-p').textContent.includes('全員')`, 8000, '知らせる');
      check(await tab.evaluate("document.getElementById('setup').open"), 'はじめての設定が開いていない');
      check(!(await tab.evaluate("document.getElementById('s-gas').classList.contains('done')")), '済みの印が付いている');
    },
  },
];

(async () => {
  const only = process.argv[2];
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await launch();
  try {
    for (const t of TESTS) if (!only || t.name.includes(only)) await run(browser, base, t);
  } finally {
    await browser.close();
    server.close();
  }
  let bad = 0;
  for (const r of results) {
    console.log(`${r.ok ? 'OK  ' : 'NG  '} ${r.name}（${r.ms}ms）`);
    if (!r.ok) {
      bad++;
      console.log(`     ${r.error}\n     状態: ${r.status}\n     最後のコマンド: ${r.cmds}`);
      if (r.log) console.log('     記録:\n' + r.log.split('\n').map(s => '       ' + s).join('\n'));
      if (r.console.length) console.log('     console: ' + r.console.join(' | '));
    }
  }
  console.log(`${results.length - bad}/${results.length} 通過`);
  process.exit(bad ? 1 : 0);
})();
