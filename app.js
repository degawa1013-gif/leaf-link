/* SPDX-License-Identifier: MIT
   ページの動き: アダプタを選ぶ・乗っている間ずっと読む・受け口へ送る・位置・はじめての設定。
   leaf_decode.js（解読）と obd.js（アダプタとのやりとり）を使う。 */
(function () {
  'use strict';
  const D = window.LeafDecode;
  const O = window.LeafObd;
  const $ = id => document.getElementById(id);
  // 間隔など（ミリ秒）。試験では window.LEAF_TIMING で短くする
  const T = Object.assign({
    drive: 4000,      // 走行中に「速い組」（残量・出力・シフト・車速）を読む間隔
    park: 30000,      // 停車中（P）
    slow: 60000,      // 「遅い組」（温度・セル電圧・12V・距離）
    upDrive: 15000,   // 走行中に受け口へ送る間隔
    upPark: 60000,
    offTries: 3,      // 車が続けてこの回数応答しなければ OFF とみなして止める
    offWait: 20000,
    backoff: [1000, 2000, 5000, 10000, 20000, 30000],
    quiet: 180000,    // アダプタとつながらない状態がこれだけ続いたら、画面を消してよい状態に戻す（つなぎ直しは続ける）
    giveUp: 1800000,  // これだけ続いたら止める
    adv: 5000,
    locFresh: 180000, // これより古い位置は送らない
    retryWindow: 4000, // 選択画面がすぐ断られたとき、押してからこの時間のうちに 1 回だけやり直す（指の操作の効き目は約 5 秒）
  }, window.LEAF_TIMING || {});

  // ---- 設定（この iPhone の中にだけ保存） ----
  const KEYS = { gas: 'leaf-gas', token: 'leaf-upload', read: 'leaf-read', loc: 'leaf-loc', dev: 'leaf-dev', dim: 'leaf-dim' };
  const store = {
    get(k) { try { return localStorage.getItem(KEYS[k]) || ''; } catch (e) { return ''; } },
    set(k, v) { try { localStorage.setItem(KEYS[k], v); } catch (e) { /* 保存できない環境 */ } },
  };
  const GAS_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
  const KEY_RE = /^[A-Za-z0-9_-]{16,}$/;
  const firstHash = location.hash;   // Bluefy 以外で開いたとき、Bluefy へそのまま渡す
  try {   // 受け口が出したリンクの #gas=…&upload=…&read=… を保存して、アドレス欄からは消す（# 以降はサーバーに送られない）
    const h = new URLSearchParams(location.hash.slice(1));
    if (GAS_RE.test(h.get('gas') || '')) store.set('gas', h.get('gas'));
    if (KEY_RE.test(h.get('upload') || '')) store.set('token', h.get('upload'));
    if (KEY_RE.test(h.get('read') || '')) store.set('read', h.get('read'));
    if (h.has('loc')) store.set('loc', h.get('loc') === '0' ? 'off' : 'on');
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  } catch (e) { /* 古いブラウザ */ }
  $('gas').value = store.get('gas');
  $('token').value = store.get('token');
  $('read').value = store.get('read');
  $('loc').checked = store.get('loc') !== 'off';
  $('dim-flip').checked = store.get('dim') === 'flip';
  for (const k of ['gas', 'token', 'read']) {
    $(k).addEventListener('change', () => { store.set(k, $(k).value.trim()); setup(); if (k === 'gas') checkGas(); });
  }
  $('loc').addEventListener('change', () => {
    store.set('loc', $('loc').checked ? 'on' : 'off');
    if ($('loc').checked && ctl) startGeo(); else stopGeo();
  });
  $('dim-flip').addEventListener('change', () => {
    store.set('dim', $('dim-flip').checked ? 'flip' : '');
    if (ctl) keepAwake(true);
  });
  const setting = k => ($(k).value || '').trim();

  // ---- 表示 ----
  const pad = n => String(n).padStart(2, '0');
  const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const hms = d => `${hm(d)}:${pad(d.getSeconds())}`;
  function status(text, err) { $('status').textContent = text; $('status').classList.toggle('err', !!err); }
  function mode(text, live) { $('mode').textContent = text; $('mode').classList.toggle('live', !!live); }
  const logs = [];
  function log(msg) {
    logs.push(`${hms(new Date())} ${msg}`);
    if (logs.length > 150) logs.shift();
    $('log').textContent = logs.join('\n');
  }
  const errText = O.errText;
  function tile(name, value, unit, sub) {
    const v = $('t-' + name);
    v.textContent = value === null || value === undefined ? '—' : value;
    if (unit && value !== null && value !== undefined) {
      const s = document.createElement('small');
      s.textContent = unit;
      v.append(s);
    }
    $('t-' + name + '-s').textContent = sub || '';
  }

  // ---- 値 ----
  let cur = {};        // いままでに読んだ値（最新で上書き）
  let readAt = null;   // 最後に「速い組」を読めた時刻
  function avgTemp(r) {
    const v = r.bat_temps_c ? Object.values(r.bat_temps_c) : [];
    return v.length ? { avg: v.reduce((a, b) => a + b, 0) / v.length, max: Math.max(...v) } : null;
  }
  function show() {
    const r = cur;
    tile('soc', r.soc != null ? r.soc.toFixed(1) : null, '%', r.range_km ? `航続 ${r.range_km}km` : (r.soh != null ? `SOH ${r.soh.toFixed(1)}%` : ''));
    if (r.power_kw != null) {
      tile('pow', (r.power_kw > 0.05 ? '+' : '') + r.power_kw.toFixed(1), 'kW',
        r.power_kw < -0.5 ? '回生・充電' : r.power_kw > 0.5 ? '電池から使っている' : 'ほぼ 0');
    } else tile('pow', null);
    tile('spd', r.speed_kmh != null ? r.speed_kmh.toFixed(0) : null, 'km/h', r.shift ? `シフト ${r.shift}` : '');
    const t = avgTemp(r);
    tile('tmp', t ? t.avg.toFixed(1) : null, '℃', t ? `最高 ${t.max.toFixed(1)}℃` : '');
    tile('v12', r.v12 != null ? r.v12.toFixed(2) : null, 'V',
      r.a12 != null ? `${r.a12 > 0 ? '充電中' : '持ち出し'} ${Math.abs(r.a12).toFixed(1)}A` : '');
    const rows = [];
    const add = (k, v) => { if (v !== undefined && v !== null && v !== '') rows.push([k, v]); };
    add('SOH / Hx', r.soh != null ? `${r.soh.toFixed(2)}% / ${r.hx != null ? r.hx.toFixed(1) + '%' : '?'}` : null);
    add('容量', r.ahr != null ? r.ahr.toFixed(1) + 'Ah' : null);
    if (r.bat_temps_c) add('電池温度（センサー別）', Object.entries(r.bat_temps_c).map(([k, v]) => `${k.slice(-1)}番 ${v.toFixed(1)}`).join(' / ') + '℃');
    add('セル電圧', r.cells_mv ? `${r.cells_mv.min}〜${r.cells_mv.max}mV（差 ${r.cells_mv.spread}）` : null);
    add('総電圧', r.pack_v != null ? r.pack_v.toFixed(1) + 'V' : null);
    add('電流', r.current_a != null ? `${r.current_a.toFixed(1)}A` : null);
    add('走行距離', r.odo_km != null ? r.odo_km.toLocaleString('ja-JP') + 'km' : null);
    add('充電回数', r.qc_count != null ? `急速 ${r.qc_count} / 普通 ${r.ac_count}` : null);
    if (r.tpms_kpa) add('タイヤ空気圧', Object.values(r.tpms_kpa).some(v => v > 0) ? Object.entries(r.tpms_kpa).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(' / ') + 'kPa' : 'センサーなし');
    add('ハンドル角', r.steering_deg != null ? r.steering_deg.toFixed(1) + '°' : null);
    const dl = $('values');
    dl.replaceChildren();
    for (const [k, v] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
    $('copy').disabled = !readAt;
  }

  // ---- 位置（Bluefy などで使えるときだけ） ----
  let geo = null;
  let geoId = null;
  let geoErr = '';
  function showGeo() {
    if (geo) tile('loc', '±' + geo.acc, 'm', `${hm(new Date(geo.t))} の位置`);
    else tile('loc', null, '', geoErr || ($('loc').checked ? (navigator.geolocation ? '待っている' : 'このブラウザでは取れない') : '送らない設定'));
  }
  function startGeo() {
    if (!$('loc').checked || geoId !== null) return showGeo();
    if (!navigator.geolocation) { geoErr = 'このブラウザでは取れない'; return showGeo(); }
    try {
      geoId = navigator.geolocation.watchPosition(p => {
        geoErr = '';
        geo = {
          lat: Math.round(p.coords.latitude * 1e5) / 1e5, lon: Math.round(p.coords.longitude * 1e5) / 1e5,
          acc: Math.round(p.coords.accuracy),
          kmh: p.coords.speed != null && p.coords.speed >= 0 ? Math.round(p.coords.speed * 36) / 10 : null,
          t: p.timestamp || Date.now(),
        };
        showGeo();
      }, e => {
        geoErr = e && e.code === 1 ? '許可されていない（Bluefy の位置情報を許可）' : '取れない';
        if (e && e.code === 1) stopGeo();
        showGeo();
      }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
    } catch (e) {
      geoErr = '取れない';
    }
    showGeo();
  }
  function stopGeo() {
    if (geoId !== null) { try { navigator.geolocation.clearWatch(geoId); } catch (e) { /* 無視 */ } }
    geoId = null;
    showGeo();
  }

  // ---- 画面を消さない（読み続けている間だけ） ----
  // 画面が消えると iPhone はこのページを止める。2 つの方法を併せて使う:
  //  1. Bluefy の setScreenDimEnabled。どちらの値で「消さない」になるかは公開されていないので、既定は true にして、
  //     消えてしまう人は設定で逆にできる
  //  2. 標準の Wake Lock。iPhone では最初の 1 回は画面のタップが要る（そのあとは同じページなら効く）
  let wakeLock = null;
  function keepAwake(on) {
    const bt = navigator.bluetooth;
    if (bt && typeof bt.setScreenDimEnabled === 'function') {
      const keep = store.get('dim') !== 'flip';
      try { bt.setScreenDimEnabled(on ? keep : !keep); } catch (e) { /* 無視 */ }
    }
    if (on) requestWake(false);
    else if (wakeLock) { const l = wakeLock; wakeLock = null; l.release().catch(() => {}); }
    showHint();
  }
  function requestWake(fromTap) {
    if (wakeLock || !navigator.wakeLock || document.visibilityState !== 'visible') return;
    let p;
    try { p = navigator.wakeLock.request('screen'); } catch (e) { p = Promise.reject(e); }
    p.then(l => {
      wakeLock = l;
      l.addEventListener('release', () => { if (wakeLock === l) { wakeLock = null; showHint(); } });
      showHint();
    }, e => { if (fromTap) log(`画面をつけたままにする許可が出ない: ${errText(e)}`); showHint(); });
  }
  function showHint() {
    const need = !!ctl && !wakeLock && !!navigator.wakeLock;
    $('hint').hidden = !need;
    if (need) $('hint').textContent = '画面を 1 回タップすると、画面が消えにくくなる（消えると読むのが止まる）';
  }
  // 画面のどこかを押したとき（指の操作の中）に、画面をつけたままにする
  document.addEventListener('click', () => { if (ctl) requestWake(true); }, true);

  // ---- 受け口へ送る ----
  // 受け口に届くかを 1 回だけ確かめる（合言葉は送らない）。デプロイの「アクセスできるユーザー」が「全員」でないと、
  // Google のログイン画面に回されてブラウザは中身を読めず（読めない = 失敗になる）、送れたかどうかも分からないため
  let gasOk = null;
  async function checkGas() {
    const gas = setting('gas');
    gasOk = null;
    if (!GAS_RE.test(gas)) { setup(); return; }
    try {
      const res = await O.withTimeout(fetch(gas + '?ping=1'), 15000, '時間切れ');
      const t = await res.text();
      gasOk = res.ok;   // 中身を読めた = 「全員」に公開されている
      if (res.ok && !t.includes('"app":"leaf-link"')) log('受け口の確認: 届くが、古い版の受け口かもしれない');
    } catch (e) {
      gasOk = navigator.onLine === false ? null : false;   // ネットにつながっていないだけなら決めない
      log(`受け口の確認: ${errText(e)}`);
    }
    setup();
  }
  let upBusy = false;
  let lastUp = 0;
  let trip = null;
  async function upload(state) {
    const gas = setting('gas');
    const token = setting('token');
    if (!gas || !token) { $('sent').textContent = '送り先か合言葉が未設定なので、送っていない（はじめての設定 2）'; return; }
    if (upBusy) return;
    upBusy = true;
    lastUp = Date.now();
    const body = { key: token, trip, state, at: Date.now(), data: cur };
    if (geo && $('loc').checked && Date.now() - geo.t < T.locFresh) body.loc = geo;
    const opts = { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) };
    try {
      // text/plain にすると、ブラウザが事前確認（preflight）をせずに Apps Script へ送れる
      const res = await O.withTimeout(fetch(gas, opts), 20000, '時間切れ');
      const j = await res.json().catch(() => ({}));
      if (j.ok) $('sent').textContent = `送った（${hms(new Date())}）`;
      else if (j.error === 'busy') { $('sent').textContent = '受け口が混んでいた。次の回に送る'; lastUp = 0; }
      else {
        $('sent').textContent = `送れなかった（${j.error || res.status}）`;
        log(`送れなかった: ${j.error || res.status}`);
      }
    } catch (e) {
      try {   // 応答を読めない環境でも、送ることはできる
        await O.withTimeout(fetch(gas, Object.assign({}, opts, { mode: 'no-cors' })), 20000, '時間切れ');
        $('sent').textContent = gasOk === false
          ? '送ったが、受け口に届いていないかもしれない（はじめての設定 2 を確かめる）'
          : `送った（届いたかは確認できない・${hms(new Date())}）`;
      } catch (e2) {
        $('sent').textContent = '送れなかった（ネットにつながっていない？）';
        log(`送れなかった: ${errText(e2)}`);
      }
    } finally {
      upBusy = false;
    }
  }

  // ---- Bluetooth の準備 ----
  // Bluefy は開いた直後など、Bluetooth の準備ができる前に選択画面を頼むと、一覧を出さずに「2」で断る。
  // getAvailability() を先に呼んでおくと準備が進む
  let avail = null;
  async function warm(why) {
    const bt = navigator.bluetooth;
    if (!bt || typeof bt.getAvailability !== 'function') return;
    const t0 = performance.now();
    let v = null;
    try { v = !!(await O.withTimeout(bt.getAvailability(), 800, '返事なし')); } catch (e) { v = null; }
    avail = { v, ms: Math.round(performance.now() - t0) };
    if (why) log(`Bluetooth の準備（${why}）: ${availText()}`);
  }
  const availText = () => (avail ? `${avail.v === null ? '返事なし' : avail.v ? 'OK' : 'まだ'}・${avail.ms}ms` : '未確認');
  // Bluefy は開いたあとで navigator.bluetooth を足すことがあるので、少し待ってから「使えない」と決める
  async function waitBluetooth() {
    for (const ms of [0, 300, 700, 1500, 2500]) {
      if (ms) await O.sleep(ms);
      if (navigator.bluetooth) return true;
    }
    return false;
  }
  const pageUrl = location.origin + location.pathname;
  const bluefyLink = rest => 'bluefy://open?url=' + encodeURIComponent(pageUrl + (rest || ''));
  function noBluetooth() {
    status('この画面では Bluetooth を使えない。下のボタンで Bluefy で開く', true);
    const a = $('open-bluefy');
    a.href = bluefyLink(location.search + firstHash);
    a.hidden = false;
    $('go').hidden = true;
  }

  // ---- アダプタ ----
  const link = new O.Link(log);
  let fromList = false;   // getDevices() で取り出した機器
  link.onlost = () => { if (ctl && ctl.wake) ctl.wake(); };
  function saveDevice(d) { store.set('dev', JSON.stringify({ id: d.id || '', name: d.name || '' })); }
  function savedDevice() { try { return JSON.parse(store.get('dev') || 'null'); } catch (e) { return null; } }

  // 選択画面は指の操作の中でしか出せない。ボタンを押したときに、待たずにすぐ呼ぶ。
  // Bluefy は失敗を番号（2）だけで返すので、かかった時間で見分ける:
  //   すぐ（0.6 秒未満）= 一覧を出す前に断られた（準備中）→ 少し待って 1 回だけやり直す
  //   人の速さ = 一覧を閉じた（アダプタが一覧に出なかった・選ばなかった）→「すべての機器から選ぶ」を出す
  let tapAt = 0;
  function pickAdapter(then, kind, again) {
    if (!navigator.bluetooth) { noBluetooth(); return; }
    const k = O.requestKind(kind);
    const t0 = performance.now();
    if (!again) tapAt = t0;
    let p;
    try { p = navigator.bluetooth.requestDevice(O.requestOptions(k)); } catch (e) { p = Promise.reject(e); }
    status(again ? 'もう一度アダプタを探す…' : 'アダプタを選ぶ…');
    $('pick-all').hidden = true;
    p.then(d => {
      link.close();
      link.use(d);
      fromList = false;
      saveDevice(d);
      log(`[選ぶ] 方法=${k} → ${d.name || '(名前なし)'}（${Math.round(performance.now() - t0)}ms）`);
      setup();
      if (then) then();
    }, async e => {
      const ms = Math.round(performance.now() - t0);
      log(`[選ぶ] 方法=${k} 準備=${availText()} → ${errText(e)}（${ms}ms${again ? '・やり直し' : ''}）`);
      if (ms < 600 && !again && performance.now() - tapAt < T.retryWindow - 1500) {
        status('Bluetooth の準備を待っている…');
        await O.sleep(1200);
        while (performance.now() - tapAt < T.retryWindow - 300) {
          await warm('やり直す前');
          if (avail && avail.v) break;
          await O.sleep(300);
        }
        pickAdapter(then, kind, true);
        return;
      }
      if (!ctl) keepAwake(false);
      if (ms < 600) {
        status('Bluetooth の準備ができていない。もう一度押す（だめなら Bluefy を閉じて開き直す。iPhone の設定 → Bluefy で Bluetooth がオンか確かめる）', true);
        return;
      }
      if (k === 'all') { status('アダプタを選ばなかった。車を ON にして、もう一度', true); return; }
      status('アダプタを選ばなかった。一覧に出なかったときは、下の「すべての機器から選ぶ」を押す', true);
      $('pick-all').hidden = false;
    });
  }

  // 前に選んだアダプタに、選択画面なしでつなぐ前に、広告を待つ（直接つなげなかったときだけ）
  async function waitAdvert(d) {
    if (typeof d.watchAdvertisements !== 'function') return;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      await Promise.race([
        new Promise(r => {
          d.addEventListener('advertisementreceived', r, { once: true });
          Promise.resolve().then(() => d.watchAdvertisements(ac ? { signal: ac.signal } : undefined)).catch(r);
        }),
        O.sleep(T.adv)]);
    } catch (e) { /* 対応していなければそのままつなぐ */ } finally {
      try { if (ac) ac.abort(); } catch (e) { /* 無視 */ }
    }
  }

  // ---- 1 つのアダプタを、2 つのタブで取り合わない ----
  // CarPlay のたびに開くと、Bluefy にタブが増えることがある。新しく読み始めたページが勝ち、前のページは止まる
  const me = Math.random().toString(36).slice(2);
  let chan = null;
  try {
    chan = new BroadcastChannel('leaf-link');
    chan.onmessage = ev => {
      if (ev.data && ev.data.take && ev.data.take !== me && ctl) {
        log('別のタブで読み始めたので、ここは止める');
        stopReading('別のタブで読んでいるので、ここは止めた');
      }
    };
  } catch (e) { /* 古いブラウザ */ }

  // ---- 乗っている間ずっと読む ----
  let ctl = null;
  function pause(ms) {
    return new Promise(resolve => {
      const c = ctl;
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); if (c && c.wake === done) c.wake = null; resolve(); }
      if (c) c.wake = done;
    });
  }

  async function readSet(reqs) {
    const got = {};
    let answered = 0;
    let first = true;
    for (const q of D.order(reqs)) {
      if (!ctl || ctl.stop) break;
      let res = await link.ask(q);
      let p = res.none ? null : D.payload(q.req, res.lines, q.rx);
      if (!res.none && !p) {   // 枠が欠けた・ずれた（BLE で 1 行落ちたなど）→ 1 回だけ読み直す
        log(`${q.req}: 応答が欠けていた（${res.lines.filter(s => s.startsWith(q.rx + ' ')).length} 枚）→ 読み直す`);
        res = await link.ask(q);
        p = res.none ? null : D.payload(q.req, res.lines, q.rx);
      }
      for (let n = 0; q.req === '220E2E' && n < 2 && p && !p[0] && !p[1]; n++) {   // 航続可能距離は、ときどき 0 が返る
        res = await link.ask(q);
        p = res.none ? null : D.payload(q.req, res.lines, q.rx);
      }
      if (first && res.silent) {   // 最初の要求に車が答えなければ、残りは送らない（OFF の車を何度も起こさない）
        log(`車が応答しない: ${q.tx} ${q.req} → ${res.none}`);
        return { r: {}, answered: 0, silent: true };
      }
      first = false;
      if (p) answered++;
      got[q.req] = p;
    }
    return { r: D.decode(k => got[k] || null), answered, silent: false };
  }

  async function loop(c) {
    let misses = 0;
    let lastSlow = 0;
    let onceDone = false;
    let steeringDone = false;
    let wasParked = null;
    let okAt = Date.now();   // 最後にアダプタとやりとりできた時刻
    let quiet = false;       // 画面を消してよい状態に戻したか
    c.fails = 0;
    trip = Math.floor(Date.now() / 60000);   // 1 回読み続けている間を 1 回の走行として集計する
    keepAwake(true);
    startGeo();
    mode('読んでいる', true);
    while (!c.stop) {
      try {
        if (!link.ready) {
          status(c.fails ? 'つなぎ直している…' : 'アダプタにつないでいる…');
          await link.open();
          await link.init();
          log('アダプタの準備ができた');
        }
        const now = Date.now();
        const slowDue = now - lastSlow >= T.slow;
        const reqs = D.GROUPS.fast.concat(slowDue ? D.GROUPS.slow : [], onceDone ? [] : D.GROUPS.once);
        if (!readAt) status('車を読んでいる…');
        const { r, answered, silent } = await readSet(reqs);
        if (c.stop) break;
        if (!answered && !silent) throw new Error('読めた値がない（アダプタとのやりとりが乱れた）');
        okAt = Date.now();
        c.fails = 0;
        if (quiet) { quiet = false; keepAwake(true); }
        if (!answered) {
          misses++;
          if (misses >= T.offTries) { await carOff(c); break; }
          status(`車が応答しない（${misses}/${T.offTries}）。車を ON にすると読む`, true);
          await pause(T.offWait);
          continue;
        }
        misses = 0;
        if (slowDue) lastSlow = now;
        onceDone = true;
        Object.assign(cur, r);
        readAt = new Date();
        const parked = D.parked(cur);
        if (parked && !steeringDone) {   // ハンドル角は P で止まっているときだけ、つないでいる間に 1 回
          steeringDone = true;
          const res = await link.ask(D.STEERING);
          const p = res.none ? null : D.payload(D.STEERING.req, res.lines, D.STEERING.rx);
          Object.assign(cur, D.decode(k => (k === D.STEERING.req ? p : null)));
        }
        show();
        status(`${parked ? '停車中' : '走行中'}・${hms(readAt)} に読んだ`);
        mode(parked ? '停車中' : '走行中', true);
        const changed = wasParked !== null && wasParked !== parked;
        wasParked = parked;
        if (changed || !lastUp || Date.now() - lastUp >= (parked ? T.upPark : T.upDrive)) upload(parked ? 'park' : 'drive');
        await pause(parked ? T.park : T.drive);
      } catch (e) {
        if (c.stop) break;
        c.fails++;
        log(`失敗（${link.stage || '準備'}）: ${errText(e)}`);
        link.close();
        if (e && e.unsupported) {
          status(`止めた: ${e.message}。別のアダプタが要る`, true);
          break;
        }
        const down = Date.now() - okAt;
        if (down >= T.giveUp) {
          status(`止めた: アダプタと ${Math.round(down / 60000)} 分やりとりできない（${errText(e)}）`, true);
          break;
        }
        if (!quiet && down >= T.quiet) {
          quiet = true;
          keepAwake(false);
          log('つながらない状態が続いたので、画面を消してよい状態に戻した（つなぎ直しは続ける）');
        }
        const wait = T.backoff[Math.min(c.fails - 1, T.backoff.length - 1)];
        status(`失敗（${link.stage || '準備'}）: ${errText(e)}。${Math.round(wait / 1000)} 秒後にもう一度`, true);
        if (c.fails === 1 && fromList && link.device) await waitAdvert(link.device);   // 直接つなげなかったときだけ広告を待つ
        await pause(wait);
      }
    }
    if (ctl === c) ctl = null;
    keepAwake(false);
    stopGeo();
    $('go').textContent = '読み始める';
    $('go').classList.remove('stop');
    if (!$('mode').textContent.startsWith('車 OFF')) mode('止めている');
  }

  async function carOff(c) {
    const at = new Date();
    log('車が OFF になったとみなす');
    mode(`車 OFF ${hm(at)}`);
    status(`車が OFF になった（${hm(at)}）。${auto ? '次に乗ったら自動で読む' : 'また読むときは「読み始める」'}`);
    await upload('off');
    link.close();
    c.stop = true;
  }

  function begin() {
    if (ctl) return;
    if (!link.device) { pickAdapter(begin); return; }
    ctl = { stop: false, wake: null, fails: 0 };
    try { if (chan) chan.postMessage({ take: me }); } catch (e) { /* 無視 */ }
    $('go').textContent = '止める';
    $('go').classList.add('stop');
    $('pick-all').hidden = true;
    loop(ctl);
  }
  function stopReading(why) {
    if (!ctl) return;
    ctl.stop = true;
    if (ctl.wake) ctl.wake();
    link.close();
    status(why || '止めた');
    mode('止めている');
  }

  $('go').addEventListener('click', () => {
    if (ctl) { stopReading(); return; }
    if (!link.device) pickAdapter(begin);   // 指の操作の中ですぐに選択画面を出す
    else begin();
    requestWake(true);
  });
  $('pick-all').addEventListener('click', () => { stopReading(); pickAdapter(begin, 'all'); requestWake(true); });
  $('pick').addEventListener('click', () => { stopReading(); pickAdapter(null); });
  $('pick-any').addEventListener('click', () => { stopReading(); pickAdapter(null, 'all'); });

  // ---- 画面に戻ったとき ----
  // iPhone は画面が消えたり別のアプリに切り替えたりすると、このページを止める。戻ったら、待ち時間を切り上げてすぐ読む
  // （切れていればつなぎ直す）。visibilitychange が来ないことがあるので、時計の飛びでも気づく
  let lastTick = Date.now();
  let lastResume = 0;
  function resume(why) {
    if (!ctl || Date.now() - lastResume < 2000) return;
    lastResume = Date.now();
    log(`戻った（${why}）`);
    keepAwake(true);
    warm();
    ctl.fails = 0;
    if (ctl.wake) ctl.wake();
  }
  setInterval(() => {
    const now = Date.now();
    if (now - lastTick > 5000) resume(`${Math.round((now - lastTick) / 1000)} 秒止まっていた`);
    lastTick = now;
  }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { warm(); resume('画面に戻った'); }
  });
  window.addEventListener('pageshow', () => resume('pageshow'));

  // ---- Muse 向けの文 ----
  function museText() {
    if (!readAt) return '';
    let text = D.summary(cur, `${readAt.toLocaleDateString('ja-JP')} ${hm(readAt)}`);
    if (geo && $('loc').checked) {
      text = text.replace(/\n答え方:/, `\n- 位置: https://maps.google.com/?q=${geo.lat},${geo.lon}（±${geo.acc}m・${hm(new Date(geo.t))}）\n答え方:`);
    }
    return text;
  }
  async function copy(text, done) {
    try { await navigator.clipboard.writeText(text); status(done); } catch (e) { status('コピーできなかった', true); }
  }
  $('copy').addEventListener('click', () => { const t = museText(); if (t) copy(t, 'コピーした。Muse に貼る'); });

  // ---- はじめての設定 ----
  const autoUrl = bluefyLink('?auto=1');
  $('auto-url').textContent = autoUrl;
  $('copy-auto').addEventListener('click', () => copy(autoUrl, 'URL をコピーした。ショートカットの「URLを開く」に貼る'));
  function museInstruction() {
    const gas = setting('gas');
    const read = setting('read');
    if (!gas || !read) return '';
    return `これから私の日産リーフのことを聞いたら、毎回この URL を開いて読み、書いてある数値と時刻のとおりに答えて。書いていないことは分からないと答えて。\n${gas}?key=${read}`;
  }
  $('copy-muse').addEventListener('click', () => { const t = museInstruction(); if (t) copy(t, 'コピーした。Muse に送る'); });
  function setup() {
    const done = (id, ok) => $(id).classList.toggle('done', !!ok);
    done('s-bt', !!navigator.bluetooth);
    done('s-gas', setting('gas') && setting('token') && gasOk !== false);
    $('s-gas-p').textContent = gasOk === false
      ? '受け口に届かない。Apps Script の「デプロイを管理」で、アクセスできるユーザーが「全員」（「Google アカウントを持つ全員」ではない）か、URL の末尾が /exec かを確かめる。'
      : gasOk ? '受け口に届くことを確かめた。'
        : '受け口を作ったときに出たリンク（「Bluefy で開く」）を押すと、自動で入る。下の「設定」に貼ってもよい。';
    done('s-dev', !!link.device);
    $('s-dev-p').textContent = link.device
      ? `選んだアダプタ: ${link.device.name || '(名前なし)'}`
      : '車を ON にして「読み始める」を押し、出てきたアダプタ（OBDII など）を選ぶ。一覧に出ないときは「すべての機器から選ぶ」。';
    const muse = museInstruction();
    $('copy-muse').hidden = !muse;
    $('s-muse-p').textContent = muse
      ? '下のボタンでコピーして Muse に送る。初めて読むとき、Muse の画面の「Allow Muse to access …」を許可する。'
      : '受け口を作ったときに出た「Muse に伝える文」を Muse に送る。';
    if (!navigator.bluetooth || !setting('gas') || !setting('token') || !link.device || gasOk === false) $('setup').open = true;
  }

  // ---- 開いたとき ----
  const auto = new URLSearchParams(location.search).get('auto') === '1';
  showGeo();
  (async () => {
    if (!(await waitBluetooth())) {
      noBluetooth();
      setup();
      return;
    }
    log(`ブラウザ: ${(navigator.userAgent.match(/Bluefy\/[\d.]+/) || ['Bluefy 以外'])[0]}`);
    warm('開いたとき');
    try { navigator.bluetooth.addEventListener('backgroundstatechanged', () => resume('Bluefy')); } catch (e) { /* Bluefy 以外 */ }
    if (navigator.bluetooth.getDevices) {   // 前に選んだアダプタを取り出す（選択画面は出さない）
      const list = await navigator.bluetooth.getDevices().catch(e => { log(`getDevices: ${errText(e)}`); return []; });
      const saved = savedDevice();
      const d = (saved && saved.id && list.find(x => x.id === saved.id)) ||
        (saved && saved.name && list.find(x => x.name === saved.name)) ||
        list.find(x => O.NAME_PREFIXES.some(p => (x.name || '').startsWith(p))) || list[0];
      if (d) { link.use(d); fromList = true; log(`前に選んだアダプタ: ${d.name || '(名前なし)'}`); }
    }
    setup();
    checkGas();
    if (auto) {
      if (link.device) begin();
      else status('最初の 1 回は「読み始める」を押してアダプタを選ぶ', true);
    } else {
      status(link.device ? '「読み始める」で、乗っている間ずっと読む' : '車を ON にして「読み始める」を押す');
    }
  })();
})();
