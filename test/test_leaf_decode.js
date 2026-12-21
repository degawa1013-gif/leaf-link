// leaf_decode.js の試験。実車（ZE1・車 ON・停車中）の生の応答で、PC 版（leaf_read.py）と同じ値になるか。
//   node test/test_leaf_decode.js
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const P = require('./paths');
const D = require(path.join(P.APP, 'leaf_decode.js'));
const fx = require(path.join(P.FIXTURES, 'ze1_on.json'));

const got = {};
for (const r of fx.responses) got[r.req] = D.payload(r.req, r.lines, r.rx);
const r = D.decode(k => got[k] || null);
if (process.argv.includes('--json')) {   // Python 版との突き合わせ用（test_receiver.py）
  console.log(JSON.stringify(r));
  process.exit(0);
}

// 2026-12-21 に PC 版で読んだ値の近くになること（記録は PC 版の数分後で、残量は少し減っている）
assert.ok(r.soc > 26.5 && r.soc < 27.5, `SOC ${r.soc}`);
assert.equal(r.soh, 83.69);
assert.equal(r.hx, 71.04);
assert.equal(r.ahr, 96.61);
assert.deepEqual(Object.keys(r.bat_temps_c), ['sensor1', 'sensor2', 'sensor4']);
for (const v of Object.values(r.bat_temps_c)) assert.ok(v > 2 && v < 7, `温度 ${v}`);
assert.ok(r.cells_mv.min >= 3560 && r.cells_mv.max <= 3590 && r.cells_mv.spread < 30, JSON.stringify(r.cells_mv));
assert.ok(Math.abs(r.pack_v - 343.2) < 0.2, `総電圧 ${r.pack_v}`);
assert.equal(r.shift, 'P');
assert.equal(r.speed_kmh, 0);
assert.equal(r.v12, 13.04);
assert.ok(r.a12 < 0 && r.a12 > -1.5, `12V 電流 ${r.a12}`);
assert.equal(r.qc_count, 60);
assert.equal(r.ac_count, 421);
assert.equal(r.odo_km, 35901);
assert.deepEqual(r.tpms_kpa, { FR: 0, FL: 0, RR: 0, RL: 0 });
assert.equal(r.steering_deg, -1.9);
assert.ok(D.parked(r));

// 電流と出力（2101 の 2 番目の電流センサー × 総電圧）。記録は車 ON・READY 前なので、ほぼ 0
assert.equal(r.current_a, 0.42);
assert.equal(r.power_kw, 0.15);
// 向き: 生の電流がプラス（電池に入る = 充電・回生）なら、出力はマイナス
const p2101 = got['2101'].slice();
p2101.splice(6, 4, 0x00, 0x00, 0x28, 0x00);   // +10A（10 × 1024）
const charging = D.decode(k => (k === '2101' ? p2101 : null));
assert.equal(charging.current_a, -10);
assert.equal(charging.power_kw, -3.43);

// 航続可能距離: 起動直後の 0 と、OFF のときの 2047 は使わない
const range = v => D.decode(k => (k === '220E2E' ? [v >> 8, v & 0xff] : null)).range_km;
assert.equal(range(0), undefined);
assert.equal(range(0x7ff), undefined);
assert.equal(range(123), 123);

// 枠（CAN フレーム）が 1 枚でも欠けた応答は使わない（2104 の温度などがずれた値になるのを防ぐ）
for (const req of ['2101', '2102', '2104', '2161']) {
  const x = fx.responses.find(y => y.req === req);
  const fr = x.lines.filter(l => l.startsWith(x.rx + ' '));
  assert.ok(fr.length > 2, `${req} の枠の数`);
  for (let i = 1; i < fr.length; i++) {
    assert.equal(D.payload(req, fr.slice(0, i).concat(fr.slice(i + 1)), x.rx), null, `${req}: ${i} 枚目が欠けても受け取った`);
  }
}

// 違う要求の応答は中身として受け取らない
const lbc = fx.responses.find(x => x.req === '2101');
assert.equal(D.payload('2102', lbc.lines, '7BB'), null);
assert.equal(D.payload('2101', lbc.lines, '79A'), null);

// 送るのは読み取りのサービスだけ
for (const q of [...D.REQUESTS, D.STEERING]) assert.ok(D.READ_ONLY.test(q.req), q.req);
for (const bad of ['04', '14FFFF', '1101', '2E0101', '3101', '1081']) assert.ok(!D.READ_ONLY.test(bad), bad);

const text = D.summary(r, '2026-12-21 15:17');
for (const want of ['SOH 83.69%', '出力: 0.1kW（ほぼ 0）', '1番', '急速 60回', '35,901km', 'タイヤ空気圧: センサーなし', '操舵角: -1.9°']) {
  assert.ok(text.includes(want), `要約に「${want}」が無い:\n${text}`);
}
console.log('leaf_decode: ok');
