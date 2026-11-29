'use strict';

// Client for the newer Philips "Air+ cloud" (www.api.air.philips.com), which
// hosts devices that are not in the DaConnect registry used by the rest of the
// plugin (e.g. PureProtect AC32xx, AC2221 and apparently some older models
// moved into the Air+ app). Port of airmatters.py from
// NikGro/philips-air-plus-homeassistant; protocol research by
// kwesolowski/node-red-contrib-philips-airplus.
//
// For now this module is used only by the philips-airplus-aircloud-probe
// diagnostic command.

const crypto = require('node:crypto');
const C = require('./constants');

const AIR_URL = 'https://www.api.air.philips.com/';
const APP_ID = '9fd505fa9c7111e9a1e3061302926720';
// The app's signing value is not embedded here: it is read once from a pinned,
// SHA-256-verified copy of the public protocol notes, as upstream does.
const SIGNING_SOURCE =
  'https://raw.githubusercontent.com/kwesolowski/node-red-contrib-philips-airplus/' +
  'acbffa3683e728512dde7da824184586d3f4f9f9/docs/api-reverse-engineered.md';
const SIGNING_SOURCE_SHA256 = '2015948594b31cae4f432e5cbd59ae3a34ceb908ad2e7634e449c32df76c384b';
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;

class AirCloudError extends Error {}

function javaUrlEncode(value) {
  let out = '';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (/[0-9A-Za-z\-._*]/.test(ch)) out += ch;
    else if (byte === 32) out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function signRequest(timestamp, username, secret) {
  const canonical = `app_id=${APP_ID}&timestamp=${timestamp}&username=${javaUrlEncode(username)}`;
  const inner = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  return crypto.createHmac('sha256', username).update(inner).digest('hex');
}

async function request(fetchImpl, url, { body, headers, form } = {}) {
  const init = { method: body === undefined ? 'GET' : 'POST', headers: { Accept: 'application/json', ...(headers || {}) }, redirect: 'manual' };
  if (body !== undefined) {
    if (form) {
      init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = new URLSearchParams(body).toString();
    } else {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15000) });
  if (res.status !== 200) throw new AirCloudError(`${new URL(url).pathname} -> HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== 'object') throw new AirCloudError(`${new URL(url).pathname}: unexpected response`);
  return data;
}

async function loadSigningKey(fetchImpl = fetch) {
  const res = await fetchImpl(SIGNING_SOURCE, { signal: AbortSignal.timeout(15000) });
  if (res.status !== 200) throw new AirCloudError(`Could not download the protocol notes (HTTP ${res.status})`);
  const content = Buffer.from(await res.arrayBuffer());
  if (content.length > 32768 || crypto.createHash('sha256').update(content).digest('hex') !== SIGNING_SOURCE_SHA256) {
    throw new AirCloudError('Protocol notes failed verification');
  }
  const m = /^\*\*Secret Key\*\*: `(a_[A-Za-z0-9]{32})`\r?$/m.exec(content.toString('utf8'));
  if (!m) throw new AirCloudError('Protocol notes have no signing value');
  return m[1];
}

/** Email + code login; returns the account UID used by the Air+ API. */
class AirCloudLogin {
  constructor({ fetchImpl = fetch } = {}) {
    this.fetch = fetchImpl;
  }

  async sendCode(email) {
    this.email = String(email).trim();
    const d = await request(this.fetch, C.GIGYA_OTP_SEND_ENDPOINT, {
      body: { email: this.email, apiKey: C.GIGYA_API_KEY, format: 'json' },
      form: true,
    });
    if (d.errorCode !== 0 || !d.vToken) throw new AirCloudError(`Sending the code failed: ${d.errorMessage || d.errorCode}`);
    this.vToken = d.vToken;
  }

  async verifyCode(code) {
    const d = await request(this.fetch, C.GIGYA_OTP_LOGIN_ENDPOINT, {
      body: { email: this.email, code: String(code).trim(), vToken: this.vToken, apiKey: C.GIGYA_API_KEY, format: 'json' },
      form: true,
    });
    if (d.errorCode !== 0 || typeof d.UID !== 'string' || !IDENTIFIER.test(d.UID)) {
      throw new AirCloudError(`Code verification failed: ${d.errorMessage || d.errorCode}`);
    }
    return d.UID;
  }
}

class AirCloudClient {
  constructor({ uid, signingKey, fetchImpl = fetch }) {
    this.uid = uid;
    this.key = signingKey;
    this.fetch = fetchImpl;
    this.token = null;
  }

  static check(data) {
    const code = data && data.meta && data.meta.code;
    if (code !== 0) throw new AirCloudError(`Air+ API error ${code}${data.meta && data.meta.message ? `: ${data.meta.message}` : ''}`);
    return data.data;
  }

  async ensureToken() {
    if (this.token) return this.token;
    let server = AirCloudClient.check(await request(this.fetch, `${AIR_URL}device/serverTime/`));
    if (typeof server === 'string') server = JSON.parse(server);
    const timestamp = String(server && server.timestamp2);
    if (!/^[0-9]{1,20}$/.test(timestamp)) throw new AirCloudError('Invalid cloud clock');
    const username = `PHILIPS:${this.uid}`;
    const data = AirCloudClient.check(
      await request(this.fetch, `${AIR_URL}enduser/v2/getToken/`, {
        body: { app_id: APP_ID, username, timestamp },
        headers: { Signature: signRequest(timestamp, username, this.key) },
      }),
    );
    if (!data || !data.token) throw new AirCloudError('Air+ token missing');
    this.token = data.token;
    return this.token;
  }

  async authed(path, body) {
    const token = await this.ensureToken();
    return AirCloudClient.check(await request(this.fetch, AIR_URL + path, { body, headers: { Authorization: `jwt ${token}` } }));
  }

  async devices() {
    const list = await this.authed('enduser/deviceList/');
    if (!Array.isArray(list)) throw new AirCloudError('Unexpected device list');
    return list;
  }

  async mqttInfo(deviceId) {
    const d = await this.authed('enduser/v2/mqttInfo/', { device_id: [deviceId] });
    const item = d && Array.isArray(d.mqttinfos) && d.mqttinfos.find((x) => x && x.device_id === deviceId);
    if (!item || !/^[a-z0-9-]+-ats\.iot\.[a-z0-9-]+\.amazonaws\.com$/.test(item.endpoint || '') || !String(item.path || '').startsWith('/mqtt?')) {
      throw new AirCloudError('MQTT connection data missing');
    }
    return { host: item.endpoint, path: item.path, clientId: item.client_id };
  }

  /** Connect once, ask for the device shadow and return its reported state. */
  async readShadow(deviceId, { mqttConnect = require('mqtt').connect, timeoutMs = 20000 } = {}) {
    const info = await this.mqttInfo(deviceId);
    const prefix = `$aws/things/${deviceId}/shadow`;
    return new Promise((resolve, reject) => {
      const client = mqttConnect(`wss://${info.host}${info.path}`, {
        clientId: info.clientId,
        protocolVersion: 4,
        reconnectPeriod: 0,
        connectTimeout: 15000,
      });
      const done = (err, value) => {
        clearTimeout(timer);
        client.end(true);
        if (err) reject(err);
        else resolve(value);
      };
      const timer = setTimeout(() => done(new AirCloudError('No answer from the device shadow')), timeoutMs);
      client.on('error', (e) => done(new AirCloudError(`MQTT: ${e.message}`)));
      client.on('connect', () => {
        client.subscribe([`${prefix}/get/accepted`, `${prefix}/get/rejected`], { qos: 1 }, (err) => {
          if (err) return done(new AirCloudError('Shadow subscription failed'));
          client.publish(`${prefix}/get`, JSON.stringify({ clientToken: crypto.randomBytes(8).toString('hex') }), { qos: 1 });
        });
      });
      client.on('message', (topic, payload) => {
        let doc;
        try {
          doc = JSON.parse(payload.toString('utf8'));
        } catch {
          return;
        }
        if (topic.endsWith('/get/rejected')) return done(new AirCloudError(`Shadow request rejected: ${doc.message || doc.code || ''}`));
        if (topic.endsWith('/get/accepted')) done(null, (doc.state && doc.state.reported) || {});
      });
    });
  }
}

module.exports = { AirCloudError, AirCloudLogin, AirCloudClient, loadSigningKey, signRequest, javaUrlEncode, APP_ID, AIR_URL };
