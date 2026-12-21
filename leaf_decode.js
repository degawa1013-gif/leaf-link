/* SPDX-License-Identifier: MIT
   リーフ（ZE1）の OBD の応答を解読する。tools/obd/leaf_read.py と同じ解読。
   位置と換算は OVMS v3 の vehicle_nissanleaf（MIT）と、公開されている測定記録に合わせて、ここで書き直したもの
   （出典は THIRD_PARTY_NOTICES.md）。
   ブラウザでは window.LeafDecode、Node では require() で使う。 */
(function (root) {
  'use strict';

  // 送る要求は固定。読み取りのサービス（0x21・0x22）だけ
  const REQUESTS = [
    { tx: '79B', rx: '7BB', req: '2101' }, { tx: '79B', rx: '7BB', req: '2161' },
    { tx: '79B', rx: '7BB', req: '2104' }, { tx: '79B', rx: '7BB', req: '2102' },
    { tx: '797', rx: '79A', req: '221156' }, { tx: '797', rx: '79A', req: '22121A' },
    { tx: '797', rx: '79A', req: '221103' }, { tx: '797', rx: '79A', req: '221183' },
    { tx: '797', rx: '79A', req: '221203' }, { tx: '797', rx: '79A', req: '221205' },
    { tx: '743', rx: '763', req: '220E01' }, { tx: '743', rx: '763', req: '220E2E' },
    { tx: '743', rx: '763', req: '220E25' }, { tx: '743', rx: '763', req: '220E26' },
    { tx: '743', rx: '763', req: '220E27' }, { tx: '743', rx: '763', req: '220E28' },
  ];
  // 読む間隔ごとの組（走行中に何度も読むもの・1 分ごと・つないだときに 1 回）
  const pick = (...reqs) => reqs.map(q => REQUESTS.find(x => x.req === q));
  const GROUPS = {
    fast: pick('2101', '221156', '22121A'),
    slow: pick('2104', '2102', '221103', '221183', '220E01', '220E2E'),
    once: pick('2161', '221203', '221205', '220E25', '220E26', '220E27', '220E28'),
  };
  // 宛先（ECU）の切り替えを減らすため、同じ宛先を続けて送る順に並べる
  const ECU_ORDER = ['79B', '797', '743', '740'];
  const order = reqs => reqs.slice().sort((a, b) => ECU_ORDER.indexOf(a.tx) - ECU_ORDER.indexOf(b.tx));
  // 操舵角（ABS）。運転支援・制動系なので、シフト P で止まっているときだけ送る
  const STEERING = { tx: '740', rx: '760', req: '221208' };
  const READ_ONLY = /^(21|22)[0-9A-F]{2,4}$/;

  function parseFrames(lines) {
    const out = [];
    for (const ln of lines) {
      const p = String(ln).trim().split(/\s+/);
      if (p.length >= 2 && /^[0-9A-F]{3}$/.test(p[0]) && p.slice(1).every(x => /^[0-9A-F]{2}$/.test(x))) {
        out.push({ id: p[0], bytes: p.slice(1).map(x => parseInt(x, 16)) });
      }
    }
    return out;
  }

  // ATH1 で表示した CAN フレームから ISO-TP の中身を組み立てる。
  // 続きの枠の番号（1, 2, … 15, 0, 1 …）と全体の長さを確かめる。1 枚でも欠けたら null（ずれた値を使わない）
  function isotp(frames, rxid) {
    let data = null;
    let total = null;
    let sn = 0;
    for (const f of frames) {
      if (f.id !== rxid || !f.bytes.length) continue;
      const kind = f.bytes[0] >> 4;
      if (kind === 0) {
        const n = f.bytes[0] & 0x0f;
        return n >= 1 && 1 + n <= f.bytes.length ? f.bytes.slice(1, 1 + n) : null;
      }
      if (kind === 1) {
        if (f.bytes.length < 3) return null;
        total = ((f.bytes[0] & 0x0f) << 8) | f.bytes[1];
        data = f.bytes.slice(2);
        sn = 1;
      } else if (kind === 2 && total !== null) {
        if ((f.bytes[0] & 0x0f) !== sn) return null;
        sn = (sn + 1) & 0x0f;
        data = data.concat(f.bytes.slice(1));
      }
    }
    return total !== null && data.length >= total ? data.slice(0, total) : null;
  }

  // 肯定応答（サービス + 0x40 と要求の続き）を外して中身だけ返す。違えば null
  function payload(req, lines, rxid) {
    const p = isotp(parseFrames(lines), rxid);
    if (!p) return null;
    const want = [parseInt(req.slice(0, 2), 16) + 0x40];
    for (let i = 2; i < req.length; i += 2) want.push(parseInt(req.slice(i, i + 2), 16));
    for (let i = 0; i < want.length; i++) if (p[i] !== want[i]) return null;
    return p.slice(want.length);
  }

  const u = b => b.reduce((a, x) => a * 256 + x, 0);
  const s16 = b => { const v = (b[0] << 8) | b[1]; return v >= 0x8000 ? v - 0x10000 : v; };
  const s32 = b => { const v = u(b.slice(0, 4)); return v >= 0x80000000 ? v - 0x100000000 : v; };
  const r2 = x => Math.round(x * 100) / 100;
  const r1 = x => Math.round(x * 10) / 10;

  // get(req) は要求ごとの中身（payload）か null を返す関数
  function decode(get) {
    const r = {};
    let d = get('2101');
    if (d && d.length === 51) {   // ZE1 は 51 バイト
      r.soc = r2(u(d.slice(31, 34)) / 10000);
      r.hx = r2(u(d.slice(28, 30)) / 102.4);
      r.ahr = r2(u(d.slice(35, 38)) / 10000);
      // 電池の電流（2 番目のセンサー・1/1024 A）。生の値は「電池に入る向き」が正なので、向きを逆にして「使っている」を正にする
      const amps = -s32(d.slice(6, 10)) / 1024;
      const volts = u(d.slice(18, 20)) / 100;
      r.pack_v = r2(volts);
      r.current_a = r2(amps) || 0;
      r.power_kw = r2(amps * volts / 1000) || 0;   // プラス = 電池から使っている、マイナス = 回生・充電
    }
    d = get('2161');
    if (d && d.length >= 4) r.soh = r2(u(d.slice(2, 4)) / 100);
    d = get('2104');
    if (d && d.length >= 12) {
      r.bat_temps_c = {};
      for (let i = 0; i < 4; i++) {
        const th = u(d.slice(i * 3, i * 3 + 2));
        if (th !== 0xffff) r.bat_temps_c['sensor' + (i + 1)] = r1(-0.102 * (th - 710));   // センサー 3 は 2013 年以降ない
      }
    }
    d = get('2102');
    if (d && d.length === 196) {
      const cells = [];
      for (let i = 0; i < 96; i++) cells.push(u(d.slice(i * 2, i * 2 + 2)));
      const mn = Math.min(...cells);
      const mx = Math.max(...cells);
      r.cells_mv = { min: mn, max: mx, spread: mx - mn };
      r.pack_v = r2(u(d.slice(192, 194)) / 100);
    }
    d = get('221156');
    if (d && d.length) r.shift = ({ 1: 'P', 2: 'R', 3: 'N', 4: 'D', 7: 'B' })[d[0]] || ('code ' + d[0]);
    d = get('22121A');
    if (d && d.length >= 2) r.speed_kmh = u(d.slice(0, 2)) / 10;
    d = get('221103');
    if (d && d.length) r.v12 = r2(d[0] * 0.08);
    d = get('221183');
    if (d && d.length >= 2) r.a12 = r2(s16(d) / 256);   // プラスなら 12V バッテリーを充電中（OVMS と同じ）
    d = get('221203');
    if (d && d.length >= 2 && u(d.slice(0, 2)) !== 0xffff) r.qc_count = u(d.slice(0, 2));
    d = get('221205');
    if (d && d.length >= 2 && u(d.slice(0, 2)) !== 0xffff) r.ac_count = u(d.slice(0, 2));
    d = get('220E01');
    if (d && d.length >= 3) r.odo_km = u(d.slice(0, 3));
    d = get('220E2E');
    if (d && d.length >= 2 && u(d.slice(0, 2)) > 0 && u(d.slice(0, 2)) < 0x07ff) r.range_km = u(d.slice(0, 2));   // 起動直後は 0、OFF では 2047
    const tpms = {};
    for (const [wheel, req] of [['FR', '220E25'], ['FL', '220E26'], ['RR', '220E27'], ['RL', '220E28']]) {
      const x = get(req);
      if (x && x.length) tpms[wheel] = r1(x[0] * 0.25 * 6.894757);   // PSI → kPa。センサーが無いと 0
    }
    if (Object.keys(tpms).length) r.tpms_kpa = tpms;
    d = get('221208');
    if (d && d.length >= 2) r.steering_deg = s16(d) / 10;
    return r;
  }

  const parked = r => r.shift === 'P' && !r.speed_kmh;

  // Muse に貼る文（受け口の /summary と同じ考え方: 数値はこのまま、無いものは分からない）
  function summary(r, when) {
    const L = [`リーフの値（${when} に iPhone から読んだ）`];
    if (r.soc != null) L.push(`- 残量: SOC ${r.soc.toFixed(1)}%`);
    if (r.power_kw != null) {
      L.push(`- 出力: ${r.power_kw.toFixed(1)}kW（${r.power_kw > 0.5 ? '電池から使っている' : r.power_kw < -0.5 ? '回生・充電' : 'ほぼ 0'}）` +
        (r.current_a != null ? ` / 電流 ${r.current_a.toFixed(1)}A` : ''));
    }
    if (r.soh != null) {
      L.push(`- 駆動用バッテリーの劣化: SOH ${r.soh.toFixed(2)}%` +
        (r.hx != null ? ` / Hx ${r.hx.toFixed(2)}%` : '') + (r.ahr != null ? ` / 容量 ${r.ahr.toFixed(2)}Ah` : ''));
    }
    if (r.bat_temps_c && Object.keys(r.bat_temps_c).length) {
      L.push('- 駆動用バッテリーの温度（センサーごと）: ' +
        Object.entries(r.bat_temps_c).map(([k, v]) => `${k.slice(-1)}番 ${v.toFixed(1)}℃`).join(' / '));
    }
    if (r.cells_mv) {
      L.push(`- セル電圧: 最小 ${r.cells_mv.min}mV / 最大 ${r.cells_mv.max}mV / 差 ${r.cells_mv.spread}mV / 総電圧 ${r.pack_v.toFixed(1)}V`);
    }
    if (r.v12 != null) {
      L.push(`- 12V バッテリー: ${r.v12.toFixed(2)}V` +
        (r.a12 != null ? ` / ${r.a12.toFixed(2)}A（${r.a12 > 0 ? '充電中' : '12V から持ち出し'}）` : ''));
    }
    if (r.qc_count != null || r.ac_count != null) {
      L.push(`- 充電回数: 急速 ${r.qc_count != null ? r.qc_count : '?'}回 / 普通 ${r.ac_count != null ? r.ac_count : '?'}回`);
    }
    if (r.odo_km != null) {
      L.push(`- 走行距離: ${r.odo_km.toLocaleString('ja-JP')}km` + (r.range_km ? ` / 航続可能距離 ${r.range_km}km` : ''));
    }
    if (r.shift) L.push(`- シフト ${r.shift} / 車速 ${(r.speed_kmh || 0).toFixed(0)}km/h`);
    if (r.tpms_kpa) {
      L.push(Object.values(r.tpms_kpa).some(v => v > 0)
        ? '- タイヤ空気圧: ' + Object.entries(r.tpms_kpa).map(([k, v]) => `${k} ${v.toFixed(0)}kPa`).join(' / ')
        : '- タイヤ空気圧: センサーなし');
    }
    if (r.steering_deg != null) L.push(`- 操舵角: ${r.steering_deg.toFixed(1)}°`);
    L.push('答え方: 数値と時刻はこのとおりに使う。書いていないことは分からないと答える。');
    return L.join('\n');
  }

  const api = { REQUESTS, GROUPS, order, STEERING, READ_ONLY, parseFrames, isotp, payload, decode, parked, summary };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LeafDecode = api;
})(typeof window !== 'undefined' ? window : this);
