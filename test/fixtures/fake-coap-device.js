'use strict';

// A purifier speaking the encrypted CoAP protocol on 127.0.0.1, for tests.

const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { encode, decode, EncryptionContext, TYPE, OPT } = require('../../src/coap');

const RESPONSE = { CONTENT: 0x45, CHANGED: 0x44 };

function encryptWith(key, text) {
  const e = new EncryptionContext();
  e.setClientKey(((parseInt(key, 16) - 1) >>> 0).toString(16).toUpperCase().padStart(8, '0'));
  return e.encrypt(text);
}

class FakeCoapDevice {
  constructor(state = {}) {
    this.state = { pwr: '1', mode: 'AG', om: '1', pm25: 7, iaql: 2, aqil: 100, uil: '1', cl: false, fltsts0: 300, flttotal0: 720, fltsts1: 4000, flttotal1: 4800, modelid: 'AC4236/10', ...state };
    this.key = 'A0000000';
    this.syncs = 0;
    this.controls = []; // decrypted desired payloads
    this.refuse = 0; // refuse this many control requests
    this.blockSize = 0; // >0: split status into Block2 blocks of 2^(4+szx)
    this.observers = [];
    this.cancels = 0;
    this.silent = false;
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (b, r) => this._on(b, r));
  }

  listen() {
    return new Promise((resolve) => this.socket.bind(0, '127.0.0.1', () => resolve(this.socket.address().port)));
  }

  close() {
    this.closed = true;
    this.socket.close();
  }

  _reply(r, req, code, payload, options = []) {
    if (this.closed) return;
    this.socket.send(encode({ type: TYPE.NON, code, mid: crypto.randomInt(0, 0xffff), token: this.dropToken ? Buffer.alloc(0) : req.token, options, payload: Buffer.from(payload) }), r.port, r.address);
  }

  _statusPayload() {
    return encryptWith('B0000001', JSON.stringify({ state: { reported: this.state } }));
  }

  _sendStatus(r, req, num = 0, extra = [], szx = this.blockSize) {
    const full = Buffer.from(this._statusPayload());
    if (!szx) {
      // dropLarge: datagrams above this size are lost, like IP fragments on some networks
      if (this.dropLarge && full.length > this.dropLarge) return undefined;
      return this._reply(r, req, RESPONSE.CONTENT, full, extra);
    }
    const size = 2 ** (szx + 4);
    const chunk = full.subarray(num * size, (num + 1) * size);
    const more = (num + 1) * size < full.length ? 1 : 0;
    const v = (num << 4) | (more << 3) | szx;
    return this._reply(r, req, RESPONSE.CONTENT, chunk, [...extra, [OPT.BLOCK2, Buffer.from(v > 255 ? [v >> 8, v & 255] : [v])]]);
  }

  notify() {
    for (const o of this.observers) this._sendStatus(o.r, o.req, 0, [[OPT.OBSERVE, Buffer.from([1])]], o.szx);
  }

  _on(buf, r) {
    if (this.silent) return;
    const req = decode(buf);
    this.tokenLengths = [...(this.tokenLengths || []), req.token.length];
    if (req.type === TYPE.ACK || req.type === TYPE.RST) return;
    const path = req.options.filter(([n]) => n === OPT.URI_PATH).map(([, v]) => v.toString()).join('/');
    if (path === 'sys/dev/sync') {
      this.syncs++;
      this.key = ((parseInt(this.key, 16) + 0x100) >>> 0).toString(16).toUpperCase();
      return this._reply(r, req, RESPONSE.CHANGED, this.key);
    }
    if (path === 'sys/dev/info') {
      return this._reply(r, req, RESPONSE.CONTENT, JSON.stringify({ name: 'Bedroom', modelid: this.state.modelid }));
    }
    if (path === 'sys/dev/status') {
      if (this.ignoreStatus) return undefined;
      const obs = req.options.find(([n]) => n === OPT.OBSERVE);
      // Observe=1: cancel the observation with this token
      if (obs && obs[1].length && obs[1][0] === 1) {
        this.cancels++;
        this.observers = this.observers.filter((o) => !(o.req.token.equals(req.token) && o.r.port === r.port));
        return this._sendStatus(r, req);
      }
      // Like the real purifiers: plain status requests are dropped, and too many
      // live observations make the purifier stop answering.
      const follow = req.options.some(([n, v]) => n === OPT.BLOCK2 && v.length && v.reduce((x, y) => x * 256 + y, 0) >> 4 > 0);
      if (!obs && !follow && !this.answerPlain) return undefined; // follow-up blocks are answered
      if (obs && this.maxObservers && this.observers.length >= this.maxObservers) return undefined;
      const block = req.options.find(([n]) => n === OPT.BLOCK2);
      const v = block && block[1].length ? block[1].reduce((a, x) => a * 256 + x, 0) : 0;
      // block size: the device's own choice, else the one the client asked for
      const szx = this.blockSize || (block && this.honorBlock ? v & 7 : 0);
      if (req.options.some(([n]) => n === OPT.OBSERVE)) {
        if (this.ignoreObserve) return undefined;
        this.observers.push({ r, req, szx });
      }
      return this._sendStatus(r, req, block ? v >> 4 : 0, [], szx);
    }
    if (path === 'sys/dev/control') {
      const text = req.payload.toString();
      const key = text.slice(0, 8);
      const desired = JSON.parse(EncryptionContext.decrypt(text)).state.desired;
      // A key that does not follow the synced one is refused, like the real device.
      const expected = ((parseInt(this.key, 16) + 1) >>> 0).toString(16).toUpperCase().padStart(8, '0');
      if (this.refuse > 0 || key !== expected) {
        this.refuse = Math.max(0, this.refuse - 1);
        return this._reply(r, req, RESPONSE.CHANGED, JSON.stringify({ status: 'failed' }));
      }
      this.key = key;
      this.controls.push(desired);
      const { CommandType, DeviceId, EnduserId, ...values } = desired; // eslint-disable-line no-unused-vars
      Object.assign(this.state, values);
      this._reply(r, req, RESPONSE.CHANGED, JSON.stringify({ status: 'success' }));
      setTimeout(() => this.notify(), 5);
    }
  }
}

module.exports = { FakeCoapDevice };
