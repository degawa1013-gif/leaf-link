/* 試験用: ページに差し込む偽の navigator.bluetooth と、ELM327 互換アダプタ（このリーフの実車の応答）の模型。
   fakeBluetoothSource(cfg, fixture) が、ページの読み込み前に実行する JavaScript の文字列を返す。
   cfg（すべて省略可）:
     アダプタ: name 'OBDII' / profile 'FFF0'|'FFE0'|'18F0' / advertisesService true / mtu 20 / connectMs 80
     選択画面: requireGesture true（指の操作が要る）/ bareError null（数字を入れると失敗をその数字だけで返す。Bluefy の「2」）
       bluefy false（Bluefy のふり: userAgent に Bluefy/3.9.3、サービスの条件があると名前で合っても一覧に出ない機種を再現）
       stackAsleep false（Bluetooth の準備前は、一覧を出さずにすぐ断る。getAvailability() を呼ぶと 300ms で準備ができる）
       cancel false（一覧を閉じる）/ cancelMs 900
     接続: connectHang 0（最初の N 回の connect() が終わらない。disconnect() で取り消される）/ notifyHang false（受信開始の返事が来ない）
       dropAfter null（コマンドを N 回受けたら接続が切れる）/ granted false（前に選んだ機器がある）
     書き込み: noWithoutResponse / withoutResponseFails / withoutResponseDrops / withResponseFails false
     ELM327: asleep false（ATLP で寝ている）/ wakePrompt true / dpn '6'（ATDPN の返事）
       lvResetAt null（OBD の要求を N 回受けたら LV RESET して設定が初期値に戻る）
       nulIn null / stoppedOnce null / dropFrame null（その要求の応答に 1 回だけ、NUL を混ぜる・STOPPED を返す・続きの枠を 1 枚落とす）
     車: carOn true / carOffAfter null（OBD の要求を N 回受けたら車が OFF）/ offReply 'NO DATA'
       override {'797:221156': [0x04]}（応答の中身を差し替える。キーは 送信 ID:要求）/ ecuMs 30
     通知: onHandler true（oncharacteristicvaluechanged にも同じ通知を渡す）/ handlerOnly false（on… でしか届かない）
   ページの中の window.__bt に、受けたコマンドなどの記録が残る。 */
'use strict';

function install(cfg, fixture) {
  const C = Object.assign({
    name: 'OBDII', profile: 'FFF0', advertisesService: true, requireGesture: true, bareError: null,
    bluefy: false, stackAsleep: false, cancel: false, cancelMs: 900,
    noWithoutResponse: false, withoutResponseFails: false, withoutResponseDrops: false, withResponseFails: false,
    asleep: false, wakePrompt: true, dpn: '6', lvResetAt: null, nulIn: null, stoppedOnce: null, dropFrame: null,
    carOn: true, carOffAfter: null, offReply: 'NO DATA',
    dropAfter: null, granted: false, override: {}, ecuMs: 30, mtu: 20, connectMs: 80, connectHang: 0, notifyHang: false,
    onHandler: true, handlerOnly: false,
  }, cfg || {});
  const LOG = window.__bt = {
    commands: [], requestDevice: 0, requestOptions: [], getDevices: 0, availability: 0, connects: 0, aborted: 0, drops: 0, dim: [],
    writesWith: 0, writesWithout: 0, stopped: 0, notifyStarts: 0, resets: 0, eeprom: 0,
  };
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const full = u => (typeof u === 'number'
    ? '0000' + u.toString(16).padStart(4, '0') + '-0000-1000-8000-00805f9b34fb' : String(u).toLowerCase());
  const PROFILES = {
    FFF0: { svc: full(0xfff0), rx: full(0xfff1), tx: full(0xfff2) },
    FFE0: { svc: full(0xffe0), rx: full(0xffe1), tx: full(0xffe1) },
    '18F0': { svc: full(0x18f0), rx: full(0x2af0), tx: full(0x2af1) },
  };
  const PF = PROFILES[C.profile];
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const err = (name, msg) => (C.bareError !== null ? C.bareError : new DOMException(msg, name));
  const RX_OF = { '79B': '7BB', '797': '79A', '743': '763', '740': '760', '7DF': '7E8' };
  const hex = n => n.toString(16).toUpperCase().padStart(2, '0');
  try { if (C.granted) localStorage.setItem('__bt_granted', '1'); } catch (e) { /* 無ければ無視 */ }
  if (C.bluefy) {
    const ua = navigator.userAgent + ' Bluefy/3.9.3';
    Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => ua, configurable: true });
  }

  // ---- ELM327 の模型 ----
  const elm = { echo: true, headers: false, sh: '7DF', proto: C.dpn, asleep: !!C.asleep, waking: false, inbuf: '', busy: null, obd: 0, cmds: 0 };
  const once = { nul: C.nulIn, stopped: C.stoppedOnce, drop: C.dropFrame };
  let rxChar = null;
  let queue = Promise.resolve();
  function emit(text) {   // 通知で返す。MTU ごとに分ける
    const bytes = enc.encode(text);
    for (let i = 0; i < bytes.length; i += C.mtu) {
      const chunk = bytes.slice(i, i + C.mtu);
      queue = queue.then(() => delay(1)).then(() => { if (rxChar) rxChar._notify(chunk); });
    }
  }
  function frames(rx, bytes) {   // ISO-TP の枠に入れて、ATH1 ATS1 の表示にする
    if (bytes.length <= 7) return [[rx, hex(bytes.length), ...bytes.map(hex)].join(' ')];
    const out = [[rx, hex(0x10 | (bytes.length >> 8)), hex(bytes.length & 0xff), ...bytes.slice(0, 6).map(hex)].join(' ')];
    let n = 1;
    for (let i = 6; i < bytes.length; i += 7, n++) {
      const part = bytes.slice(i, i + 7);
      while (part.length < 7) part.push(0xff);
      out.push([rx, hex(0x20 | (n & 0x0f)), ...part.map(hex)].join(' '));
    }
    return out;
  }
  function obd(req) {
    elm.obd++;
    if (C.lvResetAt !== null && elm.obd === C.lvResetAt) { reset(); LOG.resets++; return 'LV RESET'; }
    if (C.carOffAfter !== null && elm.obd > C.carOffAfter) return C.offReply;
    if (!C.carOn) return C.offReply;
    if (once.stopped === req) { once.stopped = null; return 'STOPPED'; }
    let lines;
    const ov = C.override[elm.sh + ':' + req];
    if (ov) {
      const head = [parseInt(req.slice(0, 2), 16) + 0x40, ...req.slice(2).match(/../g).map(h => parseInt(h, 16))];
      lines = frames(RX_OF[elm.sh] || '7E8', head.concat(ov));
    } else {
      const f = fixture.responses.find(r => r.tx === elm.sh && r.req === req);
      if (!f) return 'NO DATA';
      lines = f.lines.slice();
    }
    if (once.drop === req && lines.length > 2) { once.drop = null; lines.splice(1, 1); }   // 最初の続きの枠を落とす
    if (!elm.headers) lines = lines.map(l => l.replace(/^[0-9A-F]{3} /, ''));   // ATH0 なら ID を出さない
    let text = lines.join('\r');
    if (once.nul === req) { once.nul = null; text = text.slice(0, 7) + '\0' + text.slice(7); }
    return text;
  }
  function reset() { elm.echo = true; elm.headers = false; elm.sh = '7DF'; elm.proto = C.dpn; }
  function command(raw) {
    const c = raw.replace(/\s+/g, '').toUpperCase();
    if (!c) return;
    elm.cmds++;
    LOG.commands.push({ cmd: c, sh: elm.sh, t: Date.now() });
    if (C.dropAfter !== null && elm.cmds > C.dropAfter && gatt.connected) {
      C.dropAfter = null;
      LOG.drops++;
      gatt._lost();
      return;
    }
    const echo = elm.echo ? c + '\r' : '';
    if (/^AT/.test(c)) {
      const a = c.slice(2);
      if (a === 'Z' || a === 'WS') {
        reset();
        LOG.resets++;
        elm.busy = delay(a === 'Z' ? 700 : 60).then(() => { elm.busy = null; emit(echo + '\r\rELM327 v1.5\r\r>'); });
        return;
      }
      if (a === 'LP') {
        emit(echo + 'OK\r');
        setTimeout(() => { elm.asleep = true; }, 1000);
        return;
      }
      let reply = 'OK';
      if (a === 'E0') elm.echo = false;
      else if (a === 'E1') elm.echo = true;
      else if (a === 'H1') elm.headers = true;
      else if (a === 'H0') elm.headers = false;
      else if (/^SH[0-9A-F]{3}$/.test(a)) elm.sh = a.slice(2);
      else if (/^SP[0-9A-C]$/.test(a)) { elm.proto = a.slice(2); LOG.eeprom++; }
      else if (a === 'DPN') reply = elm.proto;
      else if (a === 'D') reset();
      else if (a === 'RV') reply = '12.6V';
      else if (a === 'I') reply = 'ELM327 v1.5';
      else if (!/^(S[01]|CAF[01]|CFC[01]|CRA[0-9A-F]{3}|FCSH[0-9A-F]{3}|FCSD[0-9A-F]{2,10}|FCSM[0-2]|L[01]|AT[0-2]|ST[0-9A-F]{2})$/.test(a)) reply = '?';
      emit(echo + reply + '\r\r>');
      return;
    }
    if (/^[0-9A-F]+$/.test(c) && c.length % 2 === 0) {
      let cancelled = false;
      const job = delay(C.ecuMs).then(() => { if (!cancelled) { elm.busy = null; emit(echo + obd(c) + '\r\r>'); } });
      job.cancel = () => { cancelled = true; };
      elm.busy = job;
      return;
    }
    emit(echo + '?\r\r>');
  }
  function receive(text) {
    if (elm.asleep) {   // 寝ていれば、最初の文字で起きる。起きるまでに受けた文字は捨てる
      if (!elm.waking) {
        elm.waking = true;
        setTimeout(() => {
          elm.asleep = false; elm.waking = false; reset();
          emit('\r\rELM327 v1.5\r\r' + (C.wakePrompt ? '>' : ''));
        }, 1000);
      }
      return;
    }
    if (elm.busy && elm.busy.cancel) {   // 応答を待たずに次を送ると、ELM327 は今の要求をやめる
      elm.busy.cancel(); elm.busy = null; LOG.stopped++;
      emit('STOPPED\r\r>');
    }
    elm.inbuf += text;
    let i;
    while ((i = elm.inbuf.indexOf('\r')) >= 0) {
      const line = elm.inbuf.slice(0, i);
      elm.inbuf = elm.inbuf.slice(i + 1);
      command(line);
    }
  }

  // ---- Web Bluetooth の模型 ----
  const bytesOf = v => (v instanceof ArrayBuffer ? new Uint8Array(v)
    : new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength));
  class Characteristic extends EventTarget {
    constructor(service, uuid, props) {
      super(); this.service = service; this.uuid = uuid; this.properties = props; this.value = null; this._on = false;
    }
    async startNotifications() {
      if (!gatt.connected) throw err('NetworkError', 'GATT Server is disconnected.');
      if (!this.properties.notify) throw err('NotSupportedError', 'GATT operation not permitted.');
      LOG.notifyStarts++;
      await delay(20);
      this._on = true;
      if (C.notifyHang) await new Promise(() => {});   // 通知は届くのに、返事が来ない
      return this;
    }
    async stopNotifications() { this._on = false; return this; }
    _notify(chunk) {
      if (!this._on || !gatt.connected) return;
      this.value = new DataView(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
      const ev = new Event('characteristicvaluechanged');
      if (!C.handlerOnly) this.dispatchEvent(ev);
      // 本物の DOM と同じく、on… にも同じ通知を渡す（handlerOnly: addEventListener では届かない独自実装を真似る）
      if ((C.onHandler || C.handlerOnly) && typeof this.oncharacteristicvaluechanged === 'function') {
        if (C.handlerOnly) Object.defineProperty(ev, 'target', { value: this });
        this.oncharacteristicvaluechanged.call(this, ev);
      }
    }
    async _write(v) {
      if (!gatt.connected) throw err('NetworkError', 'GATT Server is disconnected.');
      await delay(3);
      receive(dec.decode(bytesOf(v)));
    }
    writeValueWithResponse(v) {
      LOG.writesWith++;
      return C.withResponseFails ? Promise.reject(err('NotSupportedError', 'GATT operation not permitted.')) : this._write(v);
    }
    writeValue(v) { return this.writeValueWithResponse(v); }
    async readValue() { throw err('NotSupportedError', 'GATT operation not permitted.'); }
  }
  class Service {
    constructor(device) {
      this.device = device; this.uuid = PF.svc; this.isPrimary = true;
      const rx = new Characteristic(this, PF.rx, { notify: true, write: true, writeWithoutResponse: C.profile !== 'FFE0' });
      const tx = PF.tx === PF.rx ? rx : new Characteristic(this, PF.tx, { write: true, writeWithoutResponse: true });
      if (!C.noWithoutResponse && C.profile !== 'FFE0') {
        for (const ch of new Set([rx, tx])) {
          ch.writeValueWithoutResponse = v => {
            LOG.writesWithout++;
            if (C.withoutResponseDrops) return delay(2);   // 受け付けたふりをして捨てる（iOS で起こりうる）
            return C.withoutResponseFails ? Promise.reject(err('NotSupportedError', 'GATT operation not permitted.')) : ch._write(v);
          };
        }
      }
      this._chars = { [PF.rx]: rx, [PF.tx]: tx };
      rxChar = rx;
    }
    async getCharacteristic(u) {
      if (typeof u === 'number') throw err('TypeError', 'bad uuid');
      if (!gatt.connected) throw err('NetworkError', 'GATT Server is disconnected.');
      const ch = this._chars[full(u)];
      if (!ch) throw err('NotFoundError', 'No Characteristics matching UUID found in Service.');
      return ch;
    }
    async getCharacteristics() { return [...new Set(Object.values(this._chars))]; }
  }
  class Server {
    constructor(device) { this.device = device; this.connected = false; this._svc = null; this._pending = []; }
    async connect() {
      LOG.connects++;
      if (C.connectHang > 0) {   // iOS の接続は、自分では時間切れにならない
        C.connectHang--;
        return new Promise((_, reject) => this._pending.push(reject));
      }
      await delay(C.connectMs);
      this.connected = true;
      this._svc = new Service(this.device);
      return this;
    }
    disconnect() {   // 待っている接続も取り消す（Web Bluetooth の決まり）
      for (const reject of this._pending.splice(0)) { LOG.aborted++; reject(new DOMException('Connection attempt aborted.', 'AbortError')); }
      if (this.connected) this._lost();
    }
    _lost() {
      this.connected = false;
      if (rxChar) rxChar._on = false;
      setTimeout(() => this.device.dispatchEvent(new Event('gattserverdisconnected')), 5);
    }
    async getPrimaryService(u) {
      if (typeof u === 'number') throw err('TypeError', 'bad uuid');
      if (!this.connected) throw err('NetworkError', 'GATT Server is disconnected.');
      if (full(u) !== PF.svc) throw err('NotFoundError', 'No Services matching UUID found in Device.');
      return this._svc;
    }
    async getPrimaryServices() { return [this._svc]; }
  }
  class Device extends EventTarget {
    constructor() { super(); this.id = 'fake-obd'; this.name = C.name; this.gatt = new Server(this); }
    async watchAdvertisements() {
      setTimeout(() => this.dispatchEvent(new Event('advertisementreceived')), 100);
    }
  }
  const device = new Device();
  const gatt = device.gatt;
  const matches = f => (f.namePrefix && C.name.startsWith(f.namePrefix)) || (f.name && f.name === C.name)
    || (f.services && C.advertisesService && f.services.some(u => full(u) === PF.svc));
  let stack = C.stackAsleep ? 'asleep' : 'ready';
  const bluetooth = {
    async getAvailability() {
      LOG.availability++;
      await delay(7);
      if (stack === 'asleep') { stack = 'waking'; setTimeout(() => { stack = 'ready'; }, 300); return false; }
      return stack === 'ready';
    },
    async requestDevice(opts) {
      LOG.requestDevice++;
      LOG.requestOptions.push(JSON.parse(JSON.stringify(opts || {})));
      if (C.requireGesture && !(navigator.userActivation && navigator.userActivation.isActive)) {
        throw err('SecurityError', 'Must be handling a user gesture to show a permission request.');
      }
      if (stack !== 'ready') { await delay(5); throw 2; }   // Bluefy: 準備前は一覧を出さずに番号だけで断る
      const all = opts && opts.acceptAllDevices;
      const filters = (opts && opts.filters) || [];
      // Bluefy の一部: サービスの条件があると、広告にそのサービスが無い機器は名前で合っても出ない
      const hidden = C.bluefy && !C.advertisesService && filters.some(f => f.services);
      const listed = all || (!hidden && filters.some(matches));
      if (C.cancel || !listed) {   // 一覧を閉じる（空の一覧も、閉じるしかない）
        await delay(C.cancelMs);
        throw C.bluefy ? 2 : err('NotFoundError', 'User cancelled the requestDevice() chooser.');
      }
      await delay(50);
      try { localStorage.setItem('__bt_granted', '1'); } catch (e) { /* 無ければ無視 */ }
      return device;
    },
    async getDevices() {
      LOG.getDevices++;
      let ok = false;
      try { ok = !!localStorage.getItem('__bt_granted'); } catch (e) { /* 無ければ無視 */ }
      return ok ? [device] : [];
    },
    setScreenDimEnabled(v) { LOG.dim.push(v); },
  };
  Object.defineProperty(Navigator.prototype, 'bluetooth', { get: () => bluetooth, configurable: true });
  window.__fakeCar = {   // 試験の途中で車の状態を変える
    set(next) { Object.assign(C, next); },
    get config() { return C; },
  };
}

function fakeBluetoothSource(cfg, fixture) {
  return `(${install.toString()})(${JSON.stringify(cfg || {})}, ${JSON.stringify(fixture)});`;
}

module.exports = { fakeBluetoothSource };
