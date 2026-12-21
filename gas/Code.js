/**
 * SPDX-License-Identifier: MIT
 * リーフの値の置き場（Google Apps Script のウェブアプリ。無料）。
 * iPhone のページ（Bluefy・GitHub Pages）が POST で送り、Muse が GET で要約（文章）を読む。
 *
 * - 公開の設定: 実行するユーザー = 自分、アクセスできるユーザー = 全員（合言葉で守る）
 * - 合言葉 2 つ（送信用・読み取り用）: デプロイしたあと、最初にこの URL を開いた人（＝デプロイした本人）に作って見せる。
 *   iPhone が初めて送ってくるまでは何度でも見られ、そのあとは見せない。作り直すときは、エディタの「プロジェクトの設定」
 *   →「スクリプト プロパティ」で keys を消して、もう一度 URL を開く（下の UPLOAD_KEY・READ_KEY に直接書いた場合は、そちらを使う）
 * - 受け取るのは決まった項目の、決まった範囲の数値だけ（leaf_decode.js の decode() と同じ名前）と、位置
 * - 走行ごと・今日の集計はここで計算する。Muse には計算済みの文を返す（数字を作らせない）
 * - 保存先はスクリプトのプロパティ（最新値と、走行・今日の始まりと終わり、最後の位置と止めた場所だけ。履歴は持たない）
 */
var UPLOAD_KEY = '__UPLOAD_KEY__';
var READ_KEY = '__READ_KEY__';
var PAGE_URL = 'https://degawa1013-gif.github.io/leaf-link/';   // iPhone で開くページ
var STALE_SEC = 30 * 60;   // これより古ければ「今は乗っていない」
var LIVE_SEC = 3 * 60;     // 走行中の値として扱う新しさ

var NUMBERS = {
  soc: [0, 100], soh: [0, 120], hx: [0, 150], ahr: [0, 300], pack_v: [0, 500], speed_kmh: [0, 250],
  v12: [0, 20], a12: [-200, 200], qc_count: [0, 100000], ac_count: [0, 100000], odo_km: [0, 2000000],
  range_km: [0, 1000], steering_deg: [-1000, 1000], current_a: [-1000, 1000], power_kw: [-500, 500],
};
var GROUPS = {
  bat_temps_c: [['sensor1', 'sensor2', 'sensor3', 'sensor4'], [-40, 90]],
  cells_mv: [['min', 'max', 'spread'], [0, 5000]],
  tpms_kpa: [['FR', 'FL', 'RR', 'RL'], [0, 1000]],
};
var SHIFTS = ['P', 'R', 'N', 'D', 'B'];
var MODES = { drive: '走行中', park: '停車中', off: '車は OFF' };

function num_(v, range) {
  return typeof v === 'number' && isFinite(v) && v >= range[0] && v <= range[1] ? v : null;
}

function sanitize_(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var out = {};
  Object.keys(NUMBERS).forEach(function (k) { var v = num_(obj[k], NUMBERS[k]); if (v !== null) out[k] = v; });
  Object.keys(GROUPS).forEach(function (k) {
    var g = obj[k];
    if (!g || typeof g !== 'object') return;
    var vals = {};
    GROUPS[k][0].forEach(function (kk) { var v = num_(g[kk], GROUPS[k][1]); if (v !== null) vals[kk] = v; });
    if (Object.keys(vals).length) out[k] = vals;
  });
  if (SHIFTS.indexOf(obj.shift) >= 0) out.shift = obj.shift;
  return Object.keys(out).length ? out : null;
}

// 位置: 緯度・経度（小数 5 桁 ≒ 1m）・誤差（m）・GPS の速さ・時刻（Unix ミリ秒）。おかしなものは捨てる
function sanitizeLoc_(o, nowMs) {
  if (!o || typeof o !== 'object') return null;
  var lat = num_(o.lat, [-90, 90]);
  var lon = num_(o.lon, [-180, 180]);
  var t = o.t === undefined ? nowMs : num_(o.t, [nowMs - 86400000, nowMs + 600000]);   // 時刻が無ければ受け取った時刻
  if (lat === null || lon === null || t === null) return null;
  var loc = { lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5, t: Math.round(t / 1000) };
  var acc = num_(o.acc, [0, 100000]);
  if (acc !== null) loc.acc = Math.round(acc);
  var kmh = num_(o.kmh, [0, 300]);
  if (kmh !== null) loc.kmh = Math.round(kmh * 10) / 10;
  return loc;
}

function avgTemp_(d) {
  var vals = Object.keys(d.bat_temps_c || {}).map(function (k) { return d.bat_temps_c[k]; });
  return vals.length ? Math.round(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length * 10) / 10 : null;
}

function jst_(t) {   // Unix 秒 → 日本時間の 'YYYY-MM-DD HH:MM'
  return new Date((t + 9 * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function snap_(d, t) {
  return { t: t, odo: d.odo_km != null ? d.odo_km : null, soc: d.soc != null ? d.soc : null, temp: avgTemp_(d) };
}

// 区間（走行・今日）に 1 回分の読み取りを足す。始まりに無かった値は、最初に届いた値で埋める
function extend_(seg, d, t) {
  var s = snap_(d, t);
  ['odo', 'soc', 'temp'].forEach(function (k) { if (seg.start[k] == null && s[k] != null) seg.start[k] = s[k]; });
  ['odo', 'soc', 'temp'].forEach(function (k) { if (s[k] != null) seg.end[k] = s[k]; });
  seg.end.t = t;
  if (s.temp != null) seg.maxTemp = seg.maxTemp == null ? s.temp : Math.max(seg.maxTemp, s.temp);
  if (d.v12 != null) seg.v12Min = seg.v12Min == null ? d.v12 : Math.min(seg.v12Min, d.v12);
  if (d.speed_kmh != null) seg.maxSpeed = seg.maxSpeed == null ? d.speed_kmh : Math.max(seg.maxSpeed, d.speed_kmh);
  if (d.power_kw != null) seg.maxPower = seg.maxPower == null ? d.power_kw : Math.max(seg.maxPower, d.power_kw);
  if (d.power_kw != null) seg.minPower = seg.minPower == null ? d.power_kw : Math.min(seg.minPower, d.power_kw);
  seg.n += 1;
}

function newSeg_(d, t) {
  var s = snap_(d, t);
  return {
    start: s, end: JSON.parse(JSON.stringify(s)), maxTemp: s.temp, v12Min: d.v12 != null ? d.v12 : null,
    maxSpeed: d.speed_kmh != null ? d.speed_kmh : null, maxPower: d.power_kw != null ? d.power_kw : null,
    minPower: d.power_kw != null ? d.power_kw : null, n: 1,
  };
}

// mode: 'drive' | 'park' | 'off'（ページが決める）。loc: sanitizeLoc_ の結果か null
function update_(state, d, trip, t, mode, loc) {
  state.latest = { t: t, data: d };
  if (MODES[mode]) state.mode = { m: mode, t: t };
  if (trip != null) {   // ページが 1 回読み続けている間 = 1 回の走行（同じ trip 番号）
    if (!state.trip || state.trip.id !== trip) state.trip = Object.assign({ id: trip }, newSeg_(d, t));
    else extend_(state.trip, d, t);
    if (mode === 'off') state.trip.off = t;
  }
  var date = jst_(t).slice(0, 10);
  if (!state.today || state.today.date !== date) state.today = Object.assign({ date: date }, newSeg_(d, t));
  else extend_(state.today, d, t);
  if (loc) {
    state.loc = loc;
    if (mode === 'park' || mode === 'off') state.parked = Object.assign({ mode: mode }, loc);
  }
  return state;
}

function ago_(sec) {
  var s = Math.max(0, Math.floor(sec));
  if (s < 60) return s + '秒前';
  var m = Math.floor(s / 60);
  if (m < 60) return m + '分前';
  var h = Math.floor(m / 60);
  m = m % 60;
  if (h < 48) return m ? h + '時間' + m + '分前' : h + '時間前';
  return Math.floor(h / 24) + '日前';
}

function fix_(v, n) { return Number(v).toFixed(n); }

function segLine_(label, s) {
  var parts = [label + ': ' + jst_(s.start.t).slice(11) + '〜' + jst_(s.end.t).slice(11)];
  if (s.start.odo != null && s.end.odo != null) parts.push(Math.max(0, s.end.odo - s.start.odo).toLocaleString('ja-JP') + 'km');
  if (s.start.soc != null && s.end.soc != null) parts.push('残量 ' + fix_(s.start.soc, 1) + '% → ' + fix_(s.end.soc, 1) + '%');
  if (s.start.temp != null && s.end.temp != null) {
    parts.push('電池温度（平均） ' + fix_(s.start.temp, 1) + '℃ → ' + fix_(s.end.temp, 1) + '℃（最高 ' + fix_(s.maxTemp, 1) + '℃）');
  }
  if (s.maxSpeed != null && s.maxSpeed > 0) parts.push('最高速度 ' + fix_(s.maxSpeed, 0) + 'km/h');
  if (s.maxPower != null && s.maxPower > 0) parts.push('最大出力 ' + fix_(s.maxPower, 1) + 'kW');
  if (s.minPower != null && s.minPower < -0.5) parts.push('最大回生 ' + fix_(-s.minPower, 1) + 'kW');
  if (s.v12Min != null) parts.push('12V の最低 ' + fix_(s.v12Min, 2) + 'V');
  return parts.join('、');
}

// 住所（Google マップの逆ジオコーディング。無料の回数内、同じ場所は 6 時間覚えておく）。使えなければ空
function address_(lat, lon) {
  var key = 'addr:' + lat.toFixed(4) + ',' + lon.toFixed(4);
  try {
    var cache = CacheService.getScriptCache();
    var hit = cache.get(key);
    if (hit) return hit;
    var res = Maps.newGeocoder().setLanguage('ja').reverseGeocode(lat, lon);
    var a = res && res.results && res.results[0] && res.results[0].formatted_address;
    if (a) {
      a = String(a).replace(/^日本、\s*/, '').replace(/^〒\d{3}-\d{4}\s*/, '');
      cache.put(key, a, 6 * 3600);
      return a;
    }
  } catch (err) { /* 使えない環境・回数切れ */ }
  return '';
}

function placeLine_(label, loc, note, lookup) {
  var addr = lookup ? lookup(loc.lat, loc.lon) : '';
  return '- ' + label + ': ' + (addr ? addr + '（' : '（') + '緯度 ' + fix_(loc.lat, 5) + '、経度 ' + fix_(loc.lon, 5) +
    (loc.acc != null ? '、誤差 約' + loc.acc + 'm' : '') + '、' + note + '）地図: https://maps.google.com/?q=' +
    fix_(loc.lat, 5) + ',' + fix_(loc.lon, 5);
}

var RULE = '答え方: 数値・時刻・場所はこの文のとおりに使い、計算し直したり補ったりしない。書いていないことは分からないと答える。';

function summaryText_(state, now, lookup) {
  if (!state.latest) return 'リーフの値: まだ一度も届いていない（iPhone が乗っている間に読んで送ってくる）。\n' + RULE;
  var r = state.latest.data;
  var age = now - state.latest.t;
  var mode = state.mode ? state.mode.m : null;   // 走行中・停車中・OFF（位置だけ届いたときも変わる）
  var modeT = state.mode ? state.mode.t : state.latest.t;
  var live = mode === 'drive' && age <= LIVE_SEC;
  var L = ['リーフの値（iPhone が乗っている間に読んで送ってくる。最後に届いたのは ' + jst_(state.latest.t) + '、' + ago_(age) + '）'];
  if (mode === 'off') L.push('- 状態: 車は OFF（' + jst_(modeT) + ' に OFF になった）。どれもそのときの値');
  else if (age > STALE_SEC) L.push('- 状態: 今は乗っていない。どれも最後に乗っていたときの値');
  else if (mode === 'drive' && !live) L.push('- 状態: 走行中の値が ' + ago_(age) + 'から届いていない（iPhone の画面が消えたか、車を降りた）');
  else if (mode) L.push('- 状態: ' + MODES[mode] + '（' + ago_(age) + 'の時点）');
  if (r.shift || r.speed_kmh != null || r.power_kw != null) {
    var m = [];
    if (r.speed_kmh != null) m.push('車速 ' + fix_(r.speed_kmh, 0) + 'km/h');
    if (r.shift) m.push('シフト ' + r.shift);
    if (r.power_kw != null) {
      m.push('出力 ' + (r.power_kw > 0 ? '+' : '') + fix_(r.power_kw, 1) + 'kW（' +
        (r.power_kw < -0.5 ? '回生・充電' : r.power_kw > 0.5 ? '電池から使っている' : 'ほぼ 0') + '）');
    }
    L.push('- ' + m.join(' / '));
  }
  if (r.soc != null) L.push('- 残量: SOC ' + fix_(r.soc, 1) + '%' + (r.range_km ? ' / 航続可能距離 ' + r.range_km + 'km' : ''));
  var b = [];
  if (r.soh != null) b.push('SOH ' + fix_(r.soh, 2) + '%');
  if (r.hx != null) b.push('Hx ' + fix_(r.hx, 2) + '%');
  if (r.ahr != null) b.push('容量 ' + fix_(r.ahr, 2) + 'Ah');
  if (b.length) L.push('- 駆動用バッテリーの劣化: ' + b.join(' / '));
  if (r.bat_temps_c) {
    L.push('- 駆動用バッテリーの温度（センサーごと）: ' + Object.keys(r.bat_temps_c).sort().map(function (k) {
      return k.slice(-1) + '番 ' + fix_(r.bat_temps_c[k], 1) + '℃';
    }).join(' / '));
  }
  if (r.cells_mv) {
    L.push('- セル電圧: 最小 ' + r.cells_mv.min + 'mV / 最大 ' + r.cells_mv.max + 'mV / 差 ' + r.cells_mv.spread + 'mV' +
      (r.pack_v != null ? ' / 総電圧 ' + fix_(r.pack_v, 1) + 'V' : '') + (r.current_a != null ? ' / 電流 ' + fix_(r.current_a, 1) + 'A' : ''));
  }
  if (r.v12 != null) {
    L.push('- 12V バッテリー: ' + fix_(r.v12, 2) + 'V' +
      (r.a12 != null ? ' / ' + fix_(r.a12, 2) + 'A（' + (r.a12 > 0 ? '充電中' : '12V から持ち出し') + '）' : ''));
  }
  if (r.qc_count != null || r.ac_count != null) {
    L.push('- 充電回数: 急速 ' + (r.qc_count != null ? r.qc_count : '?') + '回 / 普通 ' + (r.ac_count != null ? r.ac_count : '?') + '回');
  }
  if (r.odo_km != null) L.push('- 走行距離（オドメーター）: ' + r.odo_km.toLocaleString('ja-JP') + 'km');
  if (r.tpms_kpa) {
    var tv = Object.keys(r.tpms_kpa).map(function (k) { return r.tpms_kpa[k]; });
    L.push(tv.some(function (v) { return v > 0; })
      ? '- タイヤ空気圧: ' + Object.keys(r.tpms_kpa).map(function (k) { return k + ' ' + fix_(r.tpms_kpa[k], 0) + 'kPa'; }).join(' / ')
      : '- タイヤ空気圧: センサーなし');
  }
  // 場所: 走っている間は今の位置、止めたあとは止めた場所
  var loc = state.loc;
  var parked = state.parked;
  if (live && loc && now - loc.t <= LIVE_SEC) {
    L.push(placeLine_('今いる場所', loc, jst_(loc.t).slice(11) + ' の位置', lookup));
  } else if (parked && (!loc || parked.t >= loc.t - 120)) {
    L.push(placeLine_('止めた場所', parked, jst_(parked.t) + (parked.mode === 'off' ? ' に車を OFF にした位置' : ' に停車していた位置'), lookup));
  } else if (loc) {
    L.push(placeLine_('最後に分かった場所', loc, jst_(loc.t) + ' の位置', lookup));
  }
  if (state.trip && state.trip.n >= 2) L.push('- ' + segLine_('最後の走行', state.trip));
  if (state.today && state.today.n >= 2) L.push('- ' + segLine_('今日（' + state.today.date + '）の記録', state.today));
  L.push(RULE + (loc || parked ? '' : '（場所は届いていないので分からない）'));
  return L.join('\n');
}

// ---- 合言葉 ----

function props_() { return PropertiesService.getScriptProperties(); }

function keys_() {
  if (UPLOAD_KEY.indexOf('__') !== 0 && READ_KEY.indexOf('__') !== 0) return { upload: UPLOAD_KEY, read: READ_KEY, fixed: true };
  var s = props_().getProperty('keys');
  return s ? JSON.parse(s) : null;
}

function newKey_() { return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8); }

// 最初に開いた人（デプロイした本人）に合言葉を作る。iPhone が初めて送ってくる（claimed）までは同じものを見せる
function setupKeys_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return 'busy';
  try {
    var k = keys_();
    if (k && (k.fixed || k.claimed)) return null;
    if (!k) {
      k = { upload: newKey_(), read: newKey_(), claimed: false };
      props_().setProperty('keys', JSON.stringify(k));
    }
    return k;
  } finally {
    lock.releaseLock();
  }
}

function claim_(k) {
  if (k.fixed || k.claimed) return;
  k.claimed = true;
  props_().setProperty('keys', JSON.stringify(k));
}

// エディタで実行: 合言葉と記録を消す。次にこのウェブアプリの URL を開くと、新しい合言葉が出る
// （コードを触らずにするなら「プロジェクトの設定」→「スクリプト プロパティ」で keys を消す。記録は残る）
function resetKeys() {
  props_().deleteProperty('keys');
  props_().deleteProperty('state');
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}

var EXEC_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;

function page_(title, body) {
  return '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc_(title) + '</title><style>body{font:16px/1.6 -apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;' +
    'max-width:34rem;margin:0 auto;padding:1rem;color:#1c1f1a}h1{font-size:1.25rem}h2{font-size:1.05rem;margin-top:1.6rem}' +
    'a.btn{display:block;text-align:center;background:#2f7d4f;color:#fff;padding:.9rem;border-radius:.8rem;text-decoration:none;font-weight:700}' +
    'a.sub{display:block;text-align:center;margin:.6rem 0;color:#2f7d4f}' +
    'textarea{width:100%;box-sizing:border-box;font:inherit;font-size:.85rem;padding:.6rem;border:1px solid #ccc;border-radius:.6rem}' +
    '.note{color:#5d6459;font-size:.9rem}.warn{color:#b3541e;font-weight:700}</style></head><body>' + body + '</body></html>';
}

function setupHtml_(url, k) {
  if (!EXEC_RE.test(url || '')) {   // テスト用の URL（/dev）などで開いたとき。合言葉は見せない
    return page_('リーフ ⇄ Muse の受け口', '<h1>この URL ではなく、公開した URL を開く</h1>' +
      '<p class="warn">いま開いているのはテスト用の URL（末尾が /dev）か、古い URL。</p>' +
      '<p>Apps Script のエディタで「デプロイ」→「デプロイを管理」を開き、「ウェブアプリ」の URL（末尾が /exec）を開き直す。</p>');
  }
  var link = PAGE_URL + '#gas=' + encodeURIComponent(url) + '&upload=' + k.upload + '&read=' + k.read;
  var bluefy = 'bluefy://open?url=' + encodeURIComponent(link);
  var muse = 'これから私の日産リーフのことを聞いたら、毎回この URL を開いて読み、書いてある数値と時刻のとおりに答えて。' +
    '書いていないことは分からないと答えて。\n' + url + '?key=' + k.read;
  return page_('リーフ ⇄ Muse の受け口',
    '<h1>受け口ができた</h1><p class="note">この画面は、iPhone が初めて値を送ってくるまで、この URL を開けば何度でも出る。そのあとは出ない。' +
    'この画面とリンクは人に見せない（合言葉が入っている）。</p>' +
    '<h2>1. iPhone のページに送り先を入れる</h2>' +
    '<p>この画面を iPhone で見ているなら、下のボタンを押す（無料アプリ「Bluefy」が開く）。</p>' +
    '<a class="btn" href="' + esc_(bluefy) + '" target="_top">Bluefy で開く</a>' +
    '<a class="sub" href="' + esc_(link) + '" target="_top">うまく開かないとき（ページを開いてから Bluefy へ）</a>' +
    '<p class="note">PC で見ているなら、下のリンクを全部コピーして iPhone に送り（LINE やメールで自分あて）、iPhone で開いて「Bluefy で開く」を押す。</p>' +
    '<textarea rows="4" readonly onclick="this.select()">' + esc_(link) + '</textarea>' +
    '<h2>2. Muse に一度だけ伝える</h2><p>下の文を全部コピーして、Muse に送る。</p>' +
    '<textarea rows="6" readonly onclick="this.select()">' + esc_(muse) + '</textarea>' +
    '<h2>合言葉をなくしたら</h2><p class="note">Apps Script のエディタで「プロジェクトの設定」（歯車）→「スクリプト プロパティ」の keys を削除して、' +
    'もう一度この URL を開く。新しい合言葉が出る。</p>');
}

// ---- ウェブアプリの入口（Google Apps Script が呼ぶ）

function doPost(e) {
  try {
    return post_(e);
  } catch (err) {   // どんな失敗でも JSON で返す（ページが読める形にする）
    return json_({ error: 'server: ' + (err && err.message ? err.message : String(err)) });
  }
}

function post_(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ error: 'bad json' }); }
  var k = keys_();
  if (!body || !k || body.key !== k.upload) return json_({ error: 'forbidden' });
  if (body.reset === true) {   // 記録を消す（試しに送った値を残さないため。送信用の合言葉が要る）
    props_().deleteProperty('state');
    return json_({ ok: true, reset: true });
  }
  var nowMs = Date.now();
  var d = sanitize_(body.data);
  var loc = sanitizeLoc_(body.loc, nowMs);
  if (!d && !loc) return json_({ error: 'nothing usable' });
  var trip = typeof body.trip === 'number' && isFinite(body.trip) && body.trip > 0 ? Math.floor(body.trip) : null;
  var mode = MODES[body.state] ? body.state : null;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return json_({ error: 'busy' });   // 混んでいれば、ページは次の回に送る
  try {
    claim_(k);
    var props = props_();
    var state = JSON.parse(props.getProperty('state') || '{}');
    if (d) update_(state, d, trip, nowMs / 1000, mode, loc);
    else {   // 値は無く位置だけ（ショートカットから送るなど）
      state.loc = loc;
      if (mode) state.mode = { m: mode, t: nowMs / 1000 };
      if (mode === 'park' || mode === 'off') state.parked = Object.assign({ mode: mode }, loc);
      if (mode === 'off' && state.trip) state.trip.off = nowMs / 1000;
    }
    props.setProperty('state', JSON.stringify(state));
  } finally {
    lock.releaseLock();
  }
  return json_({ ok: true });
}

function doGet(e) {
  try {
    return get_(e);
  } catch (err) {
    return text_('エラー: ' + (err && err.message ? err.message : String(err)));
  }
}

function get_(e) {
  var p = (e && e.parameter) || {};
  if (p.ping) return json_({ ok: true, app: 'leaf-link' });   // 設定の確かめ用（合言葉は返さない）
  var k = keys_();
  if (!p.key) {
    var setup = setupKeys_();
    if (setup === 'busy') return text_('混んでいる。少し待ってから、もう一度開く');
    if (!setup) return text_('リーフ ⇄ Muse の受け口（設定済み）');
    return HtmlService.createHtmlOutput(setupHtml_(ScriptApp.getService().getUrl(), setup))
      .setTitle('リーフ ⇄ Muse の受け口').addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  if (!k || p.key !== k.read) return text_('unauthorized');
  var state = JSON.parse(props_().getProperty('state') || '{}');
  return text_(summaryText_(state, Date.now() / 1000, address_));
}

function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function text_(s) { return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT); }

if (typeof module !== 'undefined' && module.exports) {   // Node の試験用（Apps Script では使わない）
  module.exports = {
    sanitize_: sanitize_, sanitizeLoc_: sanitizeLoc_, update_: update_, summaryText_: summaryText_, jst_: jst_,
    setupHtml_: setupHtml_, doGet: doGet, doPost: doPost, resetKeys: resetKeys,
  };
}
