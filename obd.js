/* SPDX-License-Identifier: MIT
   OBD アダプタ（ELM327 互換・BLE）とのやりとり。送るのは AT コマンドと読み取りの要求（0x21・0x22）だけ。
   ブラウザでは window.LeafObd として使う。Web Bluetooth（Bluefy など）が要る。 */
(function (root) {
  'use strict';

  const uuid16 = n => `0000${n}-0000-1000-8000-00805f9b34fb`;
  // BLE の「シリアルの窓口」の組み合わせ（受信は notify、送信は write）。上から順に探す。UUID は小文字の 128 ビットで書く
  const PROFILES = [
    { name: 'FFF0', service: uuid16('fff0'), rx: uuid16('fff1'), tx: uuid16('fff2') },   // 多くの安いアダプタ・Veepeak・OBDLink CX など
    { name: 'Vgate 18F0', service: uuid16('18f0'), rx: uuid16('2af0'), tx: uuid16('2af1') },   // vLinker MC+/FD+・iCar Pro BLE
    { name: 'Vgate', service: 'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
      rx: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f', tx: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f' },
    { name: 'FFE0', service: uuid16('ffe0'), rx: uuid16('ffe1'), tx: uuid16('ffe1') },   // LELink など
    { name: 'Kiwi 3', service: 'e47c8027-cca1-4e3b-981f-bdc47abeb5b5',
      rx: 'cacc07ff-ffff-4c48-8fae-a9ef71b75e26', tx: '1cce1ea8-bd34-4813-a00a-c76e028fadcb' },
    { name: 'ISSC', service: '49535343-fe7d-4ae5-8fa9-9fafd205e455',
      rx: '49535343-1e4d-4bd9-ba61-23c647249616', tx: '49535343-8841-43f4-a8d4-ecbe34729bb3' },
    { name: 'NUS', service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
      rx: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', tx: '6e400002-b5a3-f393-e0a9-e50e24dcca9e' },
  ];
  const SERVICES = PROFILES.map(p => p.service);
  // 名前の先頭（大文字・小文字を区別する）
  const NAME_PREFIXES = ['OBD', 'Obd', 'obd', 'ELM', 'V-LINK', 'vLinker', 'IOS-Vlink', 'Android-Vlink', 'VEEPEAK', 'Veepeak',
    'OBDLink', 'LELink', 'KONNWEI', 'Viecar', 'iCar', 'Carista', 'Kiwi', 'IOS-HHOBD'];
  const READ_ONLY = /^(21|22)[0-9A-F]{2,4}$/;
  // 車（ゲートウェイ）が答えないときの返事。これだけが「車が OFF」の手がかりになる
  const CAR_SILENT = /^(NO DATA|CAN ERROR|BUS ERROR|BUS INIT.*ERROR|UNABLE TO CONNECT|ERR\d+)$/;
  // アダプタとのやりとりの乱れ（車の状態とは関係ない）。1 回だけやり直す
  const LINK_TROUBLE = /^(STOPPED|\?|BUFFER FULL|<?DATA ERROR|<RX ERROR|FB ERROR)$/;
  // アダプタの設定が初期値に戻った（戻る）しるし。設定し直してから続ける
  const ADAPTER_RESET = /^(ELM327|LV RESET|ERR94|!?LP ALERT)/;

  // 時間（ミリ秒）。試験では window.LEAF_TIMING.obd で短くする
  const T = Object.assign({ connect: 15000, discover: 10000, notify: 5000, write: 4000, wake: 1200, reply: 6000, settle: 600 },
    (root && root.LEAF_TIMING && root.LEAF_TIMING.obd) || {});

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Bluefy は番号だけのエラー（2 など）を返すことがあるので、中身を全部書き出す
  function errText(e) {
    if (e === null || e === undefined) return '不明';
    if (typeof e !== 'object') return `${typeof e} ${String(e)}`;
    return [e.name, e.message, e.code !== undefined ? `code ${e.code}` : ''].filter(Boolean).join(' / ') || String(e);
  }
  function withTimeout(p, ms, msg) {
    let t;
    return Promise.race([p, new Promise((_, reject) => { t = setTimeout(() => reject(Object.assign(new Error(msg), { timeout: true })), ms); })])
      .finally(() => clearTimeout(t));
  }
  const isBluefy = () => typeof navigator !== 'undefined' && /Bluefy/i.test(navigator.userAgent || '');

  // 選択画面の条件。Bluefy では「サービス」の条件を混ぜると、名前で合うアダプタまで一覧から消えることがあるので、名前だけにする。
  // 'all' は名前のないアダプタ用（近くの機器がすべて並ぶ）
  function requestKind(kind) { return kind || (isBluefy() ? 'name' : 'mixed'); }
  function requestOptions(kind) {
    const k = requestKind(kind);
    const names = NAME_PREFIXES.map(namePrefix => ({ namePrefix }));
    if (k === 'all') return { acceptAllDevices: true, optionalServices: SERVICES };
    if (k === 'name') return { filters: names, optionalServices: SERVICES };
    return { filters: names.concat(PROFILES.slice(0, 4).map(p => ({ services: [p.service] }))), optionalServices: SERVICES };
  }

  class Link {
    constructor(log) {
      this.log = log || (() => {});
      this.device = null;
      this.rx = null;
      this.tx = null;
      this.mode = 'with';
      this.switched = false;   // 書き込みの方式を一度切り替えたか
      this.heard = false;      // つないでから 1 文字でも受け取ったか
      this.lastRx = 0;
      this.buf = '';
      this.waiter = null;
      this.chain = Promise.resolve();
      this.target = null;
      this.needInit = true;
      this.identified = false;
      this.onlost = null;
      this._notify = this._notify.bind(this);
      this._gone = this._gone.bind(this);
    }

    get ready() { return !!(this.rx && this.device && this.device.gatt && this.device.gatt.connected); }

    use(device) {
      if (this.device === device) return;
      if (this.device) this.device.removeEventListener('gattserverdisconnected', this._gone);
      this.device = device;
      device.addEventListener('gattserverdisconnected', this._gone);
      try { device.ongattserverdisconnected = this._gone; } catch (e) { /* 読み取り専用なら無視 */ }
    }

    // つないで、受信を始める。どの段階にも時間切れを付ける（iOS の接続は自分では時間切れにならない）。
    // 失敗したら必ず切って（待っている接続も取り消して）、次はまた最初からやり直す
    async open() {
      if (!this.device) throw new Error('アダプタを選んでいない');
      this._clear();
      const d = this.device;
      let found = null;
      try {
        this.stage = 'つなぐ';
        const server = await withTimeout(d.gatt.connect(), T.connect,
          'つながらない（車のそばか・ほかのアプリや PC・Bluefy のほかのタブがつないでいないか）');
        for (const p of PROFILES) {
          this.stage = `窓口 ${p.name} を探す`;
          let svc;
          try { svc = await withTimeout(server.getPrimaryService(p.service), T.discover, '窓口を探せない'); } catch (e) {
            if (!d.gatt.connected || e.timeout) throw e;
            continue;
          }
          this.stage = `窓口 ${p.name} の受信・送信を取る`;
          const rx = await withTimeout(svc.getCharacteristic(p.rx), T.discover, '受信の窓口を取れない');
          const tx = p.tx === p.rx ? rx : await withTimeout(svc.getCharacteristic(p.tx), T.discover, '送信の窓口を取れない');
          found = { p, rx, tx };
          break;
        }
        if (!found) throw new Error('使える BLE の窓口が見つからない（このアダプタは未対応）');
        this.stage = '受信を始める';
        found.rx.addEventListener('characteristicvaluechanged', this._notify);   // 始める前に聞く（最初の通知を落とさない）
        // 独自実装のブラウザで addEventListener が届かない場合に備えて、on… にも入れる（同じ通知は _notify で 1 回にする）
        try { found.rx.oncharacteristicvaluechanged = this._notify; } catch (e) { /* 無視 */ }
        // Bluefy では、通知が届いているのに開始の返事が来ないことがある。少し待って来なければそのまま進み、
        // 本当に届かないかは次の ATE0 で分かる
        const started = Promise.resolve().then(() => found.rx.startNotifications());
        started.catch(() => {});
        const how = await Promise.race([started.then(() => 'ok'), sleep(T.notify).then(() => 'slow')]);
        if (how === 'slow') this.log('受信の開始の返事が来ない（そのまま試す）');
        const pr = found.tx.properties || {};   // 古い Bluefy では空のことがある
        const canWith = typeof found.tx.writeValueWithResponse === 'function' || typeof found.tx.writeValue === 'function';
        const canWithout = typeof found.tx.writeValueWithoutResponse === 'function';
        // 応答ありの書き込みを先に使う（iOS の応答なしは、届かなくても知らせがない）
        this.mode = (canWith && pr.write !== false) || !canWithout ? 'with' : 'without';
        this.rx = found.rx;
        this.tx = found.tx;
        this.profile = found.p.name;
        this.log(`つながった: ${d.name || '(名前なし)'}・窓口 ${found.p.name}・書き込み ${this.mode === 'without' ? '応答なし' : '応答あり'}`);
      } catch (e) {
        if (found) {
          try { found.rx.removeEventListener('characteristicvaluechanged', this._notify); found.rx.oncharacteristicvaluechanged = null; } catch (x) { /* 無視 */ }
        }
        this.close();
        throw e;
      }
    }

    close() {
      const rx = this.rx;
      this._clear();
      if (rx) {
        try { rx.removeEventListener('characteristicvaluechanged', this._notify); rx.oncharacteristicvaluechanged = null; } catch (e) { /* 無視 */ }
      }
      // つながっていなくても呼ぶ。待っている接続の取り消しにもなる（Web Bluetooth の決まり）
      try { if (this.device && this.device.gatt) this.device.gatt.disconnect(); } catch (e) { /* 切れている */ }
    }

    _clear() {
      this.rx = null;
      this.tx = null;
      this.target = null;
      this.needInit = true;
      this.heard = false;
      this.switched = false;
      this.buf = '';
      const w = this.waiter;
      this.waiter = null;
      if (w) { clearTimeout(w.timer); w.reject(new Error('アダプタとの接続が切れた')); }
    }

    _gone() {
      const was = !!this.rx;
      this._clear();
      if (was) {
        this.log('アダプタとの接続が切れた');
        if (this.onlost) this.onlost();
      }
    }

    _notify(ev) {
      if (ev && ev === this._lastEv) return;   // 同じ通知が addEventListener と on… の両方から届いたとき
      this._lastEv = ev;
      const v = (ev && ev.target && ev.target.value) || (this.rx && this.rx.value);
      if (!v) return;
      const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength);
      let s = '';
      for (const b of bytes) if (b === 0x0a || b === 0x0d || (b >= 0x20 && b < 0x7f)) s += String.fromCharCode(b);   // NUL や化けた文字は捨てる
      this.heard = true;
      this.lastRx = Date.now();
      this.buf += s;
      const w = this.waiter;
      if (w && /(^|[\r\n])>/.test(this.buf)) {   // 行の頭の > だけを「終わり」とみなす
        this.waiter = null;
        clearTimeout(w.timer);
        w.resolve(this.buf);
      }
    }

    // 1 回 20 バイト以下で書く（BLE の既定の大きさ）。どの書き込みにも時間切れを付ける（切れているのに返事が来ない状態を見つける）
    async _write(text) {
      const data = new TextEncoder().encode(text);
      for (let i = 0; i < data.length; i += 20) {
        await withTimeout(this._writeOne(data.slice(i, i + 20)), T.write, '書き込みが返ってこない');
      }
    }

    async _writeOne(part) {
      const tx = this.tx;
      if (!tx) throw new Error('アダプタとつながっていない');
      const viaWith = () => (typeof tx.writeValueWithResponse === 'function' ? tx.writeValueWithResponse(part) : tx.writeValue(part));
      if (this.mode === 'with') {
        try { return await viaWith(); } catch (e) {
          if (this.switched || typeof tx.writeValueWithoutResponse !== 'function' || !this.ready) throw e;
          this.log(`応答ありの書き込みに失敗（${errText(e)}）→ 応答なしに切り替える`);
          this.mode = 'without';
          this.switched = true;
        }
      }
      try { return await tx.writeValueWithoutResponse(part); } catch (e) {
        if (this.switched || !this.ready) throw e;
        this.log(`応答なしの書き込みに失敗（${errText(e)}）→ 応答ありに切り替える`);
        this.mode = 'with';
        this.switched = true;
        return viaWith();
      }
    }

    // 1 つ送って、プロンプト（>）までの行を返す。同時に 2 つは送らない（ELM327 は割り込まれると今の要求をやめる）
    send(cmd, ms) {
      const run = () => this._send(cmd, ms || T.reply, true);
      const p = this.chain.then(run, run);
      this.chain = p.catch(() => {});
      return p;
    }

    async _send(cmd, ms, retry) {
      if (!this.ready) throw new Error('アダプタとつながっていない');
      // 前の要求が時間切れなら、遅れて届く応答（とその >）を次の応答と取り違えないよう、少し待ってから捨てる
      const since = Date.now() - (this.lastTimeout || 0);
      if (since < T.settle) await sleep(T.settle - since);
      this.buf = '';
      const got = new Promise((resolve, reject) => {
        const w = { resolve, reject };
        w.timer = setTimeout(() => {
          if (this.waiter !== w) return;
          this.waiter = null;
          reject(Object.assign(new Error(`${cmd} に応答がない`), { timeout: true }));
        }, ms);
        this.waiter = w;
      });
      got.catch(() => {});
      try {
        await this._write(cmd + '\r');
      } catch (e) {
        const w = this.waiter;
        if (w) { this.waiter = null; clearTimeout(w.timer); }
        throw e;
      }
      let text;
      try {
        text = await got;
      } catch (e) {
        if (e.timeout) this.lastTimeout = Date.now();
        // 応答なしの書き込みが黙って捨てられている（つないでから何も届かない）なら、応答ありで送り直す
        if (e.timeout && retry && !this.heard && this.mode === 'without' && !this.switched && this.ready &&
          (typeof this.tx.writeValueWithResponse === 'function' || typeof this.tx.writeValue === 'function')) {
          this.log(`${cmd}: 何も返ってこない → 応答ありの書き込みで送り直す`);
          this.mode = 'with';
          this.switched = true;
          return this._send(cmd, ms, false);
        }
        throw e;
      }
      const lines = text.split(/(?:^|[\r\n])>/)[0].split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
      if (lines.some(s => ADAPTER_RESET.test(s))) this.needInit = true;
      return lines.filter(s => !/^!?(ACT|LP) ALERT$/.test(s));
    }

    // アダプタを起こして、設定を決まった状態にそろえる。
    // 寝ていれば最初の 1 文字で起きる（約 1 秒。そのあいだに届いた文字は捨てられることがある）。起きていれば空白は無視される
    async init() {
      this.stage = 'アダプタを起こす';
      this.target = null;
      await this._write(' ');
      for (const t0 = Date.now(); Date.now() - t0 < T.wake + 3000;) {   // 起きるのを待ち、静かになってから捨てる
        await sleep(100);
        if (Date.now() - t0 >= T.wake && Date.now() - (this.lastRx || 0) >= 300) break;
      }
      this.buf = '';
      // 初期値に戻す（ほかのアプリが変えた設定を消す）。起動の表示を返さない機種もあるので、返事は問わない
      await this.send('ATWS', 4000).catch(e => { if (!this.ready) throw e; });
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        const lines = await this.send('ATE0', 3000).catch(e => { if (!this.ready) throw e; return []; });
        ok = lines.includes('OK');
      }
      if (!ok) throw new Error('アダプタが応答しない（ATE0）');
      if (!this.identified) {
        this.identified = true;
        const id = await this.send('ATI').catch(() => []);
        this.log(`アダプタの名乗り: ${id.join(' ') || '（なし）'}`);
      }
      this.stage = '表示の設定';
      // リーフは 1 つの応答が何枚にも分かれて届く。それを受け取るための命令（安いアダプタには無いことがある）
      for (const c of ['ATH1', 'ATS1', 'ATCAF1', 'ATFCSD300000', 'ATFCSM1']) {
        const lines = await this.send(c);
        if (lines.includes('OK')) continue;
        if (lines.includes('?')) throw Object.assign(new Error(`このアダプタは ${c} に対応していない（リーフの読み取りに要る命令）`), { unsupported: true });
        throw new Error(`${c} → ${lines.join(' ') || '応答なし'}`);
      }
      // 通信方式（CAN 500kbps・11 ビット = 6）。ATSP はアダプタの記憶に毎回書き込むので、違うときだけ送る
      const dp = await this.send('ATDPN');
      if (!dp.some(s => /^A?6$/.test(s))) {
        const sp = await this.send('ATSP6');
        if (!sp.includes('OK')) throw new Error(`ATSP6 → ${sp.join(' ') || '応答なし'}`);
        this.log(`通信方式を 6 にした（前は ${dp.join(' ') || '?'}）`);
      }
      this.target = null;
      this.needInit = false;
    }

    // 読み取りの要求を 1 つ送り、応答の行を返す。
    // 車が答えなければ { none, silent: true }、やりとりの乱れが続けば { none } を返す。ずれたままなら投げる（つなぎ直す）
    async ask(q, again) {
      if (!READ_ONLY.test(q.req)) throw new Error('読み取り以外の要求は送らない');
      if (this.needInit) await this.init();
      this.stage = `要求 ${q.tx} ${q.req}`;
      if (this.target !== q.tx) {
        this.target = null;
        for (const c of ['ATSH' + q.tx, 'ATCRA' + q.rx, 'ATFCSH' + q.tx]) {
          const lines = await this.send(c);
          if (lines.includes('OK')) continue;
          if (this.needInit && !again) { await this.init(); return this.ask(q, true); }
          throw new Error(`${c} → ${lines.join(' ') || '応答なし'}`);
        }
        this.target = q.tx;
      }
      for (let attempt = 0; ; attempt++) {
        const lines = await this.send(q.req);
        if (lines.some(s => s.startsWith(q.rx + ' '))) return { lines };
        if (this.needInit && !again) {   // 途中でアダプタの設定が初期値に戻った（寝て起きた・電圧低下など）
          this.log('アダプタの設定が初期値に戻った → 設定し直す');
          await this.init();
          return this.ask(q, true);
        }
        const silent = lines.find(s => CAR_SILENT.test(s));
        if (silent) return { none: silent, silent: true, lines };
        if (attempt === 0) { await sleep(300); continue; }
        const known = lines.find(s => LINK_TROUBLE.test(s));
        if (known) return { none: known, lines };
        throw new Error(`${q.req} → ${lines.join(' ') || '空'}（アダプタとのやりとりがずれた）`);
      }
    }
  }

  const api = { PROFILES, SERVICES, NAME_PREFIXES, READ_ONLY, CAR_SILENT, LINK_TROUBLE, requestKind, requestOptions, isBluefy,
    Link, errText, sleep, withTimeout };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LeafObd = api;
})(typeof window !== 'undefined' ? window : this);
