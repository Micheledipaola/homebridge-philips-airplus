'use strict';

// Local control over the encrypted CoAP protocol used by Philips purifiers of
// the AC2xxx/AC3xxx/AC4xxx generation (for example the AC4236), which do not
// appear in the Air+ (DaConnect) cloud. Port of aioairctrl's CoAP client:
// https://github.com/kongo09/aioairctrl
//
// Protocol summary (UDP port 5683, non-confirmable messages):
//   POST /sys/dev/sync    payload: 8 random hex chars -> device answers its key
//   GET  /sys/dev/status  (Observe) -> encrypted {"state":{"reported":{...}}}
//   POST /sys/dev/control encrypted {"state":{"desired":{...}}} -> {"status":"success"}
// Payloads are AES-128-CBC encrypted; key and IV come from MD5("JiangPan"+key).

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const C = require('./constants');
const { coapProfile } = require('./coap-models');

// ------------------------------------------------------------------ codec

const TYPE = { CON: 0, NON: 1, ACK: 2, RST: 3 };
const CODE = { EMPTY: 0, GET: 1, POST: 2 };
const OPT = { OBSERVE: 6, URI_PATH: 11, CONTENT_FORMAT: 12, BLOCK2: 23 };

function uintBuf(n) {
  if (!n) return Buffer.alloc(0);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from(bytes);
}

function bufUint(b) {
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return n;
}

function nibble(v) {
  if (v < 13) return [v, Buffer.alloc(0)];
  if (v < 269) return [13, Buffer.from([v - 13])];
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v - 269);
  return [14, b];
}

/** @param {{type:number, code:number, mid:number, token?:Buffer, options?:Array<[number, Buffer]>, payload?:Buffer}} m */
function encode(m) {
  const token = m.token || Buffer.alloc(0);
  const parts = [Buffer.from([(1 << 6) | (m.type << 4) | token.length, m.code, (m.mid >> 8) & 0xff, m.mid & 0xff]), token];
  const opts = [...(m.options || [])].sort((a, b) => a[0] - b[0]);
  let last = 0;
  for (const [num, value] of opts) {
    const [d, dExt] = nibble(num - last);
    const [l, lExt] = nibble(value.length);
    parts.push(Buffer.from([(d << 4) | l]), dExt, lExt, value);
    last = num;
  }
  if (m.payload && m.payload.length) parts.push(Buffer.from([0xff]), m.payload);
  return Buffer.concat(parts);
}

function decode(buf) {
  if (buf.length < 4 || buf[0] >> 6 !== 1) throw new Error('not a CoAP message');
  const type = (buf[0] >> 4) & 3;
  const tkl = buf[0] & 0x0f;
  const m = { type, code: buf[1], mid: buf.readUInt16BE(2), token: buf.subarray(4, 4 + tkl), options: [], payload: Buffer.alloc(0) };
  let i = 4 + tkl;
  let num = 0;
  const ext = (v) => {
    if (v === 13) return buf[i++] + 13;
    if (v === 14) {
      const x = buf.readUInt16BE(i) + 269;
      i += 2;
      return x;
    }
    return v;
  };
  while (i < buf.length) {
    if (buf[i] === 0xff) {
      m.payload = buf.subarray(i + 1);
      break;
    }
    const b = buf[i++];
    num += ext(b >> 4);
    const len = ext(b & 0x0f);
    m.options.push([num, buf.subarray(i, i + len)]);
    i += len;
  }
  return m;
}

function option(m, num) {
  const o = m.options.find(([n]) => n === num);
  return o ? o[1] : null;
}

// ------------------------------------------------------------- encryption

const SECRET = 'JiangPan';

class EncryptionContext {
  constructor() {
    this.clientKey = null;
  }

  setClientKey(key) {
    this.clientKey = key;
  }

  _next() {
    const n = (parseInt(this.clientKey, 16) + 1) >>> 0; // 32-bit counter, wraps at FFFFFFFF
    this.clientKey = n.toString(16).toUpperCase().padStart(8, '0');
    return this.clientKey;
  }

  static _keyIv(key) {
    const h = crypto.createHash('md5').update(SECRET + key).digest('hex').toUpperCase();
    return [Buffer.from(h.slice(0, 16)), Buffer.from(h.slice(16))];
  }

  encrypt(text) {
    const key = this._next();
    const [k, iv] = EncryptionContext._keyIv(key);
    const c = crypto.createCipheriv('aes-128-cbc', k, iv);
    const cipher = Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('hex').toUpperCase();
    const digest = crypto.createHash('sha256').update(key + cipher).digest('hex').toUpperCase();
    return key + cipher + digest;
  }

  static decrypt(payload) {
    if (payload.length < 72) throw new Error(`encrypted payload too short (${payload.length})`);
    const key = payload.slice(0, 8);
    const cipher = payload.slice(8, -64);
    const digest = payload.slice(-64);
    const calc = crypto.createHash('sha256').update(key + cipher).digest('hex').toUpperCase();
    if (calc !== digest.toUpperCase()) throw new Error('digest mismatch');
    const [k, iv] = EncryptionContext._keyIv(key);
    const d = crypto.createDecipheriv('aes-128-cbc', k, iv);
    return Buffer.concat([d.update(Buffer.from(cipher, 'hex')), d.final()]).toString('utf8');
  }
}

// ----------------------------------------------------------------- client

const SYNC_PATH = '/sys/dev/sync';
const STATUS_PATH = '/sys/dev/status';
const CONTROL_PATH = '/sys/dev/control';
const REQUEST_TIMEOUT_MS = 4000;
const CONTROL_DEADLINE_MS = 6000;

function pathOptions(path) {
  return path.split('/').filter(Boolean).map((p) => [OPT.URI_PATH, Buffer.from(p)]);
}

class CoapClient {
  /**
   * @param {object} opts
   * @param {string} opts.host
   * @param {number} [opts.port]
   * @param {Function} [opts.createSocket] injectable for tests (defaults to dgram.createSocket)
   */
  constructor({ host, port = 5683, log, createSocket } = {}) {
    this.host = host;
    this.port = port;
    this.log = log || { debug() {} };
    this.createSocket = createSocket || ((t) => dgram.createSocket(t));
    this.socket = null;
    this.pending = new Map(); // token hex -> { resolve, reject, timer }
    this.observers = new Map(); // token hex -> callback(message)
    this.mid = crypto.randomInt(0, 0xffff);
    this.enc = new EncryptionContext();
  }

  open() {
    if (this.socket) return;
    this.socket = this.createSocket('udp4');
    this.socket.on('message', (buf, rinfo) => this._onDatagram(buf, rinfo));
    this.socket.on('error', (e) => this.log.debug(`CoAP socket error: ${e.message}`));
  }

  close() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('closed'));
    }
    this.pending.clear();
    this.observers.clear();
    if (this.socket) {
      this.socket.removeAllListeners('message');
      try {
        this.socket.close();
      } catch {
        // already closed
      }
      this.socket = null;
    }
  }

  _send(m) {
    if (!this.socket) return;
    this.socket.send(encode(m), this.port, this.host, (e) => e && this.log.debug(`CoAP send failed: ${e.message}`));
  }

  _onDatagram(buf, rinfo) {
    let m;
    try {
      m = decode(buf);
    } catch {
      return;
    }
    // With an IP address configured, ignore datagrams from anyone else.
    if (rinfo && rinfo.address && /^\d+\.\d+\.\d+\.\d+$/.test(this.host) && rinfo.address !== this.host) return;
    const key = m.token.toString('hex');
    const known = this.pending.has(key) || this.observers.has(key);
    // Confirmable notifications must be acknowledged, unknown ones rejected so
    // the device stops sending them.
    if (m.type === TYPE.CON) this._send({ type: known ? TYPE.ACK : TYPE.RST, code: CODE.EMPTY, mid: m.mid });
    if (m.code === CODE.EMPTY) return;
    const p = this.pending.get(key);
    if (p) {
      this.pending.delete(key);
      clearTimeout(p.timer);
      p.resolve(m);
      return;
    }
    const obs = this.observers.get(key);
    if (obs) obs(m);
  }

  _token() {
    return crypto.randomBytes(4);
  }

  /** One request, one response. Observe requests stay registered for notifications. */
  _request({ code, path, payload, observe, block2, onNotify }) {
    this.open();
    const token = this._token();
    const key = token.toString('hex');
    const options = pathOptions(path);
    if (observe !== undefined) options.push([OPT.OBSERVE, uintBuf(observe)]);
    if (block2 !== undefined) options.push([OPT.BLOCK2, uintBuf(block2)]);
    this.mid = (this.mid + 1) & 0xffff;
    const msg = { type: TYPE.NON, code, mid: this.mid, token, options, payload: payload ? Buffer.from(payload) : null };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        this.observers.delete(key);
        reject(new Error(`no CoAP response from ${this.host}:${this.port}${path} within ${REQUEST_TIMEOUT_MS / 1000}s`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(key, { resolve, reject, timer });
      if (onNotify) this.observers.set(key, onNotify);
      this._send(msg);
    }).then((m) => ({ m, key }));
  }

  /** Follow Block2 (blockwise transfer) if the device splits a large status. */
  async _complete(m, path) {
    let payload = m.payload;
    let blk = option(m, OPT.BLOCK2);
    let guard = 0;
    while (blk && bufUint(blk) & 0x08 && guard++ < 32) {
      const v = bufUint(blk);
      const next = (((v >> 4) + 1) << 4) | (v & 0x07);
      const r = await this._request({ code: CODE.GET, path, block2: next });
      payload = Buffer.concat([payload, r.m.payload]);
      blk = option(r.m, OPT.BLOCK2);
    }
    return payload;
  }

  async sync() {
    const req = crypto.randomBytes(4).toString('hex').toUpperCase();
    const { m } = await this._request({ code: CODE.POST, path: SYNC_PATH, payload: req });
    const key = m.payload.toString('utf8').trim();
    if (!/^[0-9A-Fa-f]{8}$/.test(key)) throw new Error(`unexpected sync response "${key.slice(0, 20)}"`);
    this.enc.setClientKey(key.toUpperCase());
    this.log.debug(`CoAP synced, key ${key}`);
    return key;
  }

  _decodeStatus(payload) {
    const obj = JSON.parse(EncryptionContext.decrypt(payload.toString('utf8')));
    return (obj && obj.state && obj.state.reported) || {};
  }

  async getStatus() {
    const { m } = await this._request({ code: CODE.GET, path: STATUS_PATH });
    return this._decodeStatus(await this._complete(m, STATUS_PATH));
  }

  /**
   * Start an observation of the status. Returns the first status; later
   * changes are passed to onStatus. Calling it again replaces the observation.
   */
  async observeStatus(onStatus, onError) {
    if (this.observeKey) this.observers.delete(this.observeKey);
    const notify = async (msg) => {
      try {
        onStatus(this._decodeStatus(await this._complete(msg, STATUS_PATH)));
      } catch (e) {
        if (onError) onError(e);
      }
    };
    const { m, key } = await this._request({ code: CODE.GET, path: STATUS_PATH, observe: 0, onNotify: notify });
    this.observeKey = key;
    return this._decodeStatus(await this._complete(m, STATUS_PATH));
  }

  async _controlOnce(data) {
    const body = JSON.stringify({ state: { desired: { CommandType: 'app', DeviceId: '', EnduserId: '', ...data } } });
    const { m } = await this._request({ code: CODE.POST, path: CONTROL_PATH, payload: this.enc.encrypt(body) });
    const text = m.payload.toString('utf8');
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      try {
        result = JSON.parse(EncryptionContext.decrypt(text));
      } catch {
        result = {};
      }
    }
    return result && result.status === 'success';
  }

  /** Send control values; on refusal resync the key and retry (up to 5 times, 6 s overall). */
  async control(data) {
    const deadline = Date.now() + CONTROL_DEADLINE_MS;
    for (let attempt = 0; attempt <= 5; attempt++) {
      if (await this._controlOnce(data)) return true;
      if (Date.now() > deadline) break;
      this.log.debug('CoAP control refused, resyncing');
      await this.sync();
    }
    return false;
  }
}

// ------------------------------------------------------------- connection

/**
 * Same interface as DeviceConnection (cloud MQTT), so PurifierAccessory can
 * drive a local purifier unchanged. Device values are translated by the model
 * profile into the property names the accessory reads.
 */
class CoapConnection extends EventEmitter {
  constructor({ host, port, model, log, createSocket }) {
    super();
    this.host = String(host).trim();
    this.log = log;
    this.profile = coapProfile(model);
    this.client = new CoapClient({ host: this.host, port: port || 5683, log, createSocket });
    this.connected = false;
    this.connecting = false;
    this.stopped = true;
    this.attempt = 0;
    this.failures = 0;
    this.ports = { ...C.DEFAULT_PORTS };
    this.lastMessageAt = Date.now();
    this.lastNotifyAt = 0;
    this.chain = Promise.resolve();
  }

  get available() {
    return this.connected || this.connecting;
  }

  setPorts() {}

  async refreshIfNeeded() {}

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.connected = false;
    this.connecting = false;
    this.client.close();
  }

  reconnect() {
    if (this.stopped) return;
    this.connected = false;
    clearTimeout(this.timer);
    this._connect();
  }

  async _connect() {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    this.connected = false;
    try {
      this.client.close();
      await this.client.sync();
      const status = await this.client.observeStatus(
        (s) => {
          this.lastNotifyAt = Date.now();
          this._onStatus(s);
        },
        (e) => this.log.debug(`CoAP notification ignored: ${e.message}`),
      );
      if (this.stopped) return;
      this.connected = true;
      this.connecting = false;
      this.failures = 0;
      this.lastNotifyAt = Date.now();
      const msg = `Connected locally to ${this.host}`;
      if (this.attempt === 0 && !this._connectedOnce) this.log.info(msg);
      else this.log.debug(msg);
      if (this.attempt > 0 && this._warnedOffline) this.log.info(`Purifier at ${this.host} is reachable again`);
      this._connectedOnce = true;
      this._warnedOffline = false;
      this.attempt = 0;
      this.emit('connected');
      this._onStatus(status);
    } catch (e) {
      this.connecting = false;
      if (this.stopped) return;
      this.attempt = Math.min(this.attempt + 1, 7);
      const delay = Math.min(5000 * 2 ** (this.attempt - 1), 300000);
      const msg = `No answer from the purifier at ${this.host} (${e.message}); retrying in ${Math.round(delay / 1000)} s`;
      if (this._warnedOffline) this.log.debug(msg);
      else this.log.warn(`${msg}. Check the IP address and that Homebridge is on the same network as the purifier.`);
      this._warnedOffline = true;
      this.timer = setTimeout(() => this._connect(), delay);
    }
  }

  _onStatus(reported) {
    if (!reported || typeof reported !== 'object') return;
    this.lastMessageAt = Date.now();
    if (!this._loggedRaw) {
      this._loggedRaw = true;
      this.log.info(`Local status reported by the device: ${JSON.stringify(reported)}`);
      const id = String(reported.modelid || reported.type || '');
      if (this.profile.key !== 'generic' && id && !id.toUpperCase().startsWith(this.profile.key)) {
        this.log.warn(`Device reports model ${id}, configured profile is ${this.profile.key}`);
      }
    }
    this.emit('message', { data: { portName: this.ports.status, properties: this.profile.fromDevice(reported) } }, 'coap');
  }

  async _poll() {
    if (!this.connected) return false;
    try {
      // Observations can silently expire on the device: renew if quiet.
      if (Date.now() - this.lastNotifyAt > 5 * 60 * 1000) {
        const s = await this.client.observeStatus((x) => {
          this.lastNotifyAt = Date.now();
          this._onStatus(x);
        });
        this.lastNotifyAt = Date.now();
        this._onStatus(s);
      } else {
        this._onStatus(await this.client.getStatus());
      }
      this.failures = 0;
      return true;
    } catch (e) {
      this.failures++;
      this.log.debug(`Status request failed (${e.message})`);
      if (this.failures >= 3) {
        this.failures = 0;
        this.reconnect();
      }
      return false;
    }
  }

  getPort(port) {
    if (port === this.ports.status) this._poll();
    return true;
  }

  requestAll() {}

  shadowGet() {}

  discover() {
    this._loggedRaw = false;
    this._poll();
  }

  /** Commands run one after another; while (re)connecting they wait up to 20 s. */
  _control(data) {
    if (!data || !Object.keys(data).length) return false;
    this.chain = this.chain.then(async () => {
      const until = Date.now() + 20000;
      while (!this.connected && !this.stopped && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
      if (!this.connected) {
        this.log.warn(`Purifier at ${this.host} not reachable, command dropped`);
        return;
      }
      this.log.debug(`CoAP control ${JSON.stringify(data)}`);
      try {
        const ok = await this.client.control(data);
        if (!ok) this.log.warn(`The purifier did not accept ${JSON.stringify(data)}`);
      } catch (e) {
        this.log.warn(`Command not confirmed by the purifier (${e.message})`);
      }
      await this._poll();
    });
    return true;
  }

  setPower(on) {
    return this._control(this.profile.toDevice({ [this.profile.properties.power]: on ? 1 : 0 }));
  }

  setControl(properties) {
    return this._control(this.profile.toDevice(properties));
  }

  setPort(port, properties) {
    if (port === this.ports.control) return this.setControl(properties);
    return false; // filter reset is not available over local CoAP
  }
}

module.exports = { CoapClient, CoapConnection, EncryptionContext, encode, decode, TYPE, CODE, OPT };
