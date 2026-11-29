'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AirCloudLogin, AirCloudClient, signRequest, javaUrlEncode } = require('../src/aircloud');

const res = (status, body) => new Response(JSON.stringify(body), { status });

test('signature matches the reference implementation (Python, upstream)', () => {
  assert.equal(javaUrlEncode('PHILIPS:ab c/é'), 'PHILIPS%3Aab+c%2F%C3%A9');
  // value computed with upstream airmatters.sign_request
  assert.equal(
    signRequest('1732900000000', 'PHILIPS:abc_123', `a_${'x'.repeat(32)}`),
    'b4660ce742ce47a690e61af9f01510a2b4dc3969c0345a12b463efd0738691a9',
  );
});

test('login, token, device list and shadow read', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = new URL(url);
    if (u.pathname.endsWith('otp.email.sendCode')) return res(200, { errorCode: 0, vToken: 'VT' });
    if (u.pathname.endsWith('otp.email.login')) return res(200, { errorCode: 0, UID: 'abc_123' });
    if (u.pathname === '/device/serverTime/') return res(200, { meta: { code: 0 }, data: JSON.stringify({ timestamp2: '1732900000000' }) });
    if (u.pathname === '/enduser/v2/getToken/') return res(200, { meta: { code: 0 }, data: { token: 'JWT' } });
    if (u.pathname === '/enduser/deviceList/') {
      return res(200, { meta: { code: 0 }, data: [{ device_id: 'dev1', device_info: { model: 'AC4236', name: 'Living', mac: 'aa:bb' } }] });
    }
    if (u.pathname === '/enduser/v2/mqttInfo/') {
      return res(200, { meta: { code: 0 }, data: { mqttinfos: [{ device_id: 'dev1', endpoint: 'abc-ats.iot.eu-west-1.amazonaws.com', path: '/mqtt?X-Amz=1', client_id: 'cid' }] } });
    }
    return res(404, {});
  };
  const login = new AirCloudLogin({ fetchImpl });
  await login.sendCode('me@example.com');
  assert.equal(await login.verifyCode('123456'), 'abc_123');

  const client = new AirCloudClient({ uid: 'abc_123', signingKey: `a_${'x'.repeat(32)}`, fetchImpl });
  const devices = await client.devices();
  assert.equal(devices[0].device_info.model, 'AC4236');
  const tokenCall = calls.find((c) => c.url.endsWith('/enduser/v2/getToken/'));
  assert.equal(tokenCall.init.headers.Signature, signRequest('1732900000000', 'PHILIPS:abc_123', `a_${'x'.repeat(32)}`));
  assert.deepEqual(JSON.parse(tokenCall.init.body), { app_id: '9fd505fa9c7111e9a1e3061302926720', username: 'PHILIPS:abc_123', timestamp: '1732900000000' });
  assert.equal(calls.find((c) => c.url.endsWith('/enduser/deviceList/')).init.headers.Authorization, 'jwt JWT');

  let connectedTo;
  const fakeMqtt = (url, opts) => {
    connectedTo = { url, opts };
    const c = new EventEmitter();
    c.subscribe = (topics, o, cb) => cb(null);
    c.publish = (topic) => {
      assert.equal(topic, '$aws/things/dev1/shadow/get');
      setImmediate(() => c.emit('message', '$aws/things/dev1/shadow/get/accepted', Buffer.from(JSON.stringify({ state: { reported: { pwr: '1', mode: 'A', pm25: 7 } } }))));
    };
    c.end = () => {};
    setImmediate(() => c.emit('connect'));
    return c;
  };
  const reported = await client.readShadow('dev1', { mqttConnect: fakeMqtt });
  assert.deepEqual(reported, { pwr: '1', mode: 'A', pm25: 7 });
  assert.equal(connectedTo.url, 'wss://abc-ats.iot.eu-west-1.amazonaws.com/mqtt?X-Amz=1');
  assert.equal(connectedTo.opts.clientId, 'cid');
});

test('API errors are reported with their code', async () => {
  const client = new AirCloudClient({
    uid: 'u',
    signingKey: `a_${'x'.repeat(32)}`,
    fetchImpl: async () => res(200, { meta: { code: 10001, message: 'bad' } }),
  });
  await assert.rejects(client.devices(), /Air\+ API error 10001: bad/);
});
