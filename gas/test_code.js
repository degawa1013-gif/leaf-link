// Apps Script の受け口（Code.js）の試験。Node で動かす（Apps Script の機能は下で真似る）。
//   node gas/test_code.js
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const G = require('./Code.js');
const P = require(path.join(__dirname, '..', 'test', 'paths'));
const D = require(path.join(P.APP, 'leaf_decode.js'));
const fx = require(path.join(P.FIXTURES, 'ze1_on.json'));

// 実車の生の応答を解読した値（iPhone のページが送るものと同じ）
const got = {};
for (const r of fx.responses) got[r.req] = D.payload(r.req, r.lines, r.rx);
const real = D.decode(k => got[k] || null);

// 受け取るのは決まった項目と範囲だけ
const clean = G.sanitize_({ ...real, lat: 35.1, soc: 150, shift: 'X', bat_temps_c: { sensor1: 10, evil: 1, sensor2: 999 } });
assert.equal(clean.lat, undefined);
assert.equal(clean.soc, undefined);
assert.equal(clean.shift, undefined);
assert.deepEqual(clean.bat_temps_c, { sensor1: 10 });
assert.equal(G.sanitize_({ lat: 1 }), null);
assert.equal(G.sanitize_('x'), null);

// 位置: 範囲外・古すぎるものは捨て、小数 5 桁にそろえる
const nowMs = Date.parse('2026-12-21T12:00:00+09:00');
assert.deepEqual(G.sanitizeLoc_({ lat: 35.6812362, lon: 139.7671248, acc: 12.4, kmh: 48.26, t: nowMs - 5000, x: 1 }, nowMs),
  { lat: 35.68124, lon: 139.76712, acc: 12, kmh: 48.3, t: (nowMs - 5000) / 1000 });
assert.equal(G.sanitizeLoc_({ lat: 95, lon: 139, t: nowMs }, nowMs), null);
assert.equal(G.sanitizeLoc_({ lat: 35, lon: 139, t: nowMs - 3 * 86400000 }, nowMs), null);
assert.equal(G.sanitizeLoc_({ lat: 35, lon: 139 }, nowMs).t, nowMs / 1000);
assert.equal(G.sanitizeLoc_('x', nowMs), null);

// 走行と今日の集計（2026-12-21 正午 JST の前後）
const noon = nowMs / 1000;
const state = {};
const loc = (lat, lon, t) => ({ lat, lon, acc: 10, t });
G.update_(state, G.sanitize_({ odo_km: 32090, soc: 85.0, bat_temps_c: { sensor1: 5 } }), 1, noon - 4 * 3600, 'drive', null);
G.update_(state, G.sanitize_({ odo_km: 32100, soc: 80.1, bat_temps_c: { sensor1: 8 } }), 1, noon - 3.5 * 3600, 'off', loc(35.1, 139.1, noon - 3.5 * 3600));
G.update_(state, G.sanitize_({ odo_km: 32100, soc: 80.1, bat_temps_c: { sensor1: 11, sensor2: 13 }, v12: 14.1, speed_kmh: 0, shift: 'P' }), 2, noon - 1800, 'park', null);
G.update_(state, G.sanitize_({ odo_km: 32109, soc: 75.5, bat_temps_c: { sensor1: 15, sensor2: 16 }, v12: 13.9, speed_kmh: 62, shift: 'D', power_kw: 21.5 }), 2, noon - 900, 'drive', loc(35.2, 139.2, noon - 900));
G.update_(state, G.sanitize_({ ...real, odo_km: 32118, soc: 71.2, bat_temps_c: { sensor1: 14, sensor2: 15 }, v12: 14.0, speed_kmh: 48, shift: 'D', power_kw: -8.25 }), 2, noon, 'drive', loc(35.68124, 139.76712, noon - 2));
const addr = (lat, lon) => (lat === 35.68124 ? '東京都千代田区丸の内1丁目' : lat === 35.1 ? '神奈川県某所' : '');
let text = G.summaryText_(state, noon + 30, addr);
for (const want of [
  '最後に届いたのは 2026-12-21 12:00、30秒前',
  '状態: 走行中（30秒前の時点）',
  '車速 48km/h / シフト D / 出力 -8.3kW（回生・充電）',
  'SOH 83.69%', '1番 14.0℃ / 2番 15.0℃', '差 19mV', '急速 60回 / 普通 421回', '32,118km', 'タイヤ空気圧: センサーなし',
  '今いる場所: 東京都千代田区丸の内1丁目（緯度 35.68124、経度 139.76712、誤差 約10m、11:59 の位置）地図: https://maps.google.com/?q=35.68124,139.76712',
  '最後の走行: 11:30〜12:00、18km、残量 80.1% → 71.2%、電池温度（平均） 12.0℃ → 14.5℃（最高 15.5℃）、最高速度 62km/h、最大出力 21.5kW、最大回生 8.3kW、12V の最低 13.90V',
  '今日（2026-12-21）の記録: 08:00〜12:00、28km、残量 85.0% → 71.2%',
]) assert.ok(text.includes(want), `要約に「${want}」が無い:\n${text}`);
assert.ok(!text.includes('止めた場所'), '走行中に止めた場所を出した');

// 車を OFF にした → 止めた場所を出す
G.update_(state, G.sanitize_({ ...real, odo_km: 32120, soc: 70.9 }), 2, noon + 600, 'off', loc(35.68124, 139.76712, noon + 598));
text = G.summaryText_(state, noon + 3600, addr);
assert.ok(text.includes('状態: 車は OFF（2026-12-21 12:10 に OFF になった）'), text);
assert.ok(text.includes('止めた場所: 東京都千代田区丸の内1丁目（緯度 35.68124、経度 139.76712、誤差 約10m、2026-12-21 12:09 に車を OFF にした位置）'), text);

// 走行中の値が途切れた（画面が消えたなど）
const st2 = {};
G.update_(st2, G.sanitize_({ soc: 50, speed_kmh: 40, shift: 'D' }), 3, noon, 'drive', loc(35.3, 139.3, noon));
assert.ok(G.summaryText_(st2, noon + 600, addr).includes('走行中の値が 10分前から届いていない'));
assert.ok(G.summaryText_(st2, noon + 600, addr).includes('最後に分かった場所'));

// 古い値と、まだ何も無いとき・場所が無いとき
assert.ok(G.summaryText_(state, noon + 3 * 3600, addr).includes('車は OFF'));
const st3 = {};
G.update_(st3, G.sanitize_({ soc: 50 }), 4, noon, null, null);
assert.ok(G.summaryText_(st3, noon + 3 * 3600).includes('今は乗っていない'));
assert.ok(G.summaryText_(st3, noon).includes('場所は届いていないので分からない'));
assert.ok(G.summaryText_({}, noon).includes('まだ一度も届いていない'));

// ---- ウェブアプリとして（合言葉を作る・送る・読む）。Apps Script の機能を真似る ----
const mem = {};
global.PropertiesService = { getScriptProperties: () => ({
  getProperty: k => (k in mem ? mem[k] : null), setProperty: (k, v) => { mem[k] = String(v); }, deleteProperty: k => { delete mem[k]; } }) };
let lockFree = true;
global.LockService = { getScriptLock: () => ({ tryLock: () => lockFree, releaseLock() {} }) };
global.Utilities = { getUuid: () => crypto.randomUUID() };
const URL_ = 'https://script.google.com/macros/s/TESTDEPLOYMENT/exec';
let serviceUrl = URL_;
global.ScriptApp = { getService: () => ({ getUrl: () => serviceUrl }) };
const out = kind => content => ({ kind, content, setMimeType() { return this; }, setTitle() { return this; }, addMetaTag() { return this; } });
global.ContentService = { createTextOutput: out('text'), MimeType: { JSON: 'json', TEXT: 'text' } };
global.HtmlService = { createHtmlOutput: out('html') };
const cache = {};
global.CacheService = { getScriptCache: () => ({ get: k => cache[k] || null, put: (k, v) => { cache[k] = v; } }) };
let geocodes = 0;
global.Maps = { newGeocoder: () => ({ setLanguage() { return this; },
  reverseGeocode: () => { geocodes++; return { results: [{ formatted_address: '日本、〒100-0005 東京都千代田区丸の内１丁目９' }] }; } }) };
const post = body => JSON.parse(G.doPost({ postData: { contents: JSON.stringify(body) } }).content);

// 設定の確かめ（合言葉は返さない）
assert.deepEqual(JSON.parse(G.doGet({ parameter: { ping: '1' } }).content), { ok: true, app: 'leaf-link' });
// テスト用の URL（/dev）で開いたら、合言葉を見せない
serviceUrl = 'https://script.google.com/macros/s/TESTDEPLOYMENT/dev';
const dev = G.doGet({ parameter: {} });
assert.ok(dev.content.includes('/exec') && !dev.content.includes('upload='), dev.content);
serviceUrl = URL_;
// 混んでいる（ロックが取れない）ときは、待たずにそう返す
lockFree = false;
assert.match(G.doGet({ parameter: {} }).content, /混んでいる/);
lockFree = true;

// 最初に開いた人に合言葉を作って見せる。iPhone が送ってくるまでは同じものを何度でも
const first = G.doGet({ parameter: {} });
assert.equal(first.kind, 'html');
const keys = JSON.parse(mem.keys);
assert.match(keys.upload, /^[0-9a-f]{40}$/);
assert.ok(first.content.includes(`#gas=${encodeURIComponent(URL_)}&amp;upload=${keys.upload}&amp;read=${keys.read}`), first.content);
assert.ok(first.content.includes('bluefy://open?url=https%3A%2F%2Fdegawa1013-gif.github.io%2Fleaf-link%2F%23gas%3D'));
assert.ok(first.content.includes(`${URL_}?key=${keys.read}`));
assert.equal(G.doGet({ parameter: {} }).content, first.content);
assert.equal(post({ key: 'wrong', data: { soc: 50 } }).error, 'forbidden');
assert.equal(G.doGet({ parameter: { key: 'wrong' } }).content, 'unauthorized');
assert.equal(post({ key: keys.upload, data: { soc: 'x' } }).error, 'nothing usable');
lockFree = false;
assert.equal(post({ key: keys.upload, data: { soc: 50 } }).error, 'busy');
lockFree = true;
// 思わぬ失敗でも、ページが読める JSON で返す
const realProps = global.PropertiesService;
global.PropertiesService = { getScriptProperties: () => { throw new Error('boom'); } };
assert.match(post({ key: 'x', data: { soc: 50 } }).error, /^server: boom/);
global.PropertiesService = realProps;
assert.equal(post({ key: keys.upload, trip: 9, state: 'drive', data: { soc: 61.5, speed_kmh: 30, shift: 'D' },
  loc: { lat: 35.6812, lon: 139.7671, acc: 8, t: Date.now() } }).ok, true);
// 送ってきたあとは、合言葉の画面を出さない
assert.equal(G.doGet({ parameter: {} }).kind, 'text');
assert.match(G.doGet({ parameter: {} }).content, /設定済み/);
const live = G.doGet({ parameter: { key: keys.read } }).content;
assert.ok(live.includes('今いる場所: 東京都千代田区丸の内１丁目９（緯度 35.68120'), live);
G.doGet({ parameter: { key: keys.read } });
assert.equal(geocodes, 1, '同じ場所の住所を何度も引いた');
// 位置だけ（ショートカットから。時刻なし）
assert.equal(post({ key: keys.upload, state: 'off', loc: { lat: 35.7, lon: 139.8 } }).ok, true);
assert.ok(G.doGet({ parameter: { key: keys.read } }).content.includes('止めた場所'));
// 記録を消す・合言葉を作り直す
assert.equal(post({ key: keys.upload, reset: true }).reset, true);
assert.ok(G.doGet({ parameter: { key: keys.read } }).content.includes('まだ一度も届いていない'));
G.resetKeys();
assert.equal(G.doGet({ parameter: {} }).kind, 'html');
assert.notEqual(JSON.parse(mem.keys).upload, keys.upload);
console.log('gas: ok');
