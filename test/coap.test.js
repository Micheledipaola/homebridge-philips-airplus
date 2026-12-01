'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hap, fakePlatform, newAccessory } = require('./helpers');
const { PurifierAccessory } = require('../src/accessory');
const { EncryptionContext, encode, decode } = require('../src/coap');
const { coapProfile } = require('../src/coap-models');
const { FakeCoapDevice } = require('./fixtures/fake-coap-device');

const { Service, Characteristic } = hap;

/** Resolve once cond() is true (checks every few ms, fails after ms). */
async function waitFor(cond, what = 'condition', ms = 3000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function setup(state, config = {}, model = 'AC4236') {
  const device = new FakeCoapDevice(state);
  const port = await device.listen();
  const platform = fakePlatform(config);
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(platform, acc, { local: { host: '127.0.0.1', port, model } });
  dev.conn.start();
  await waitFor(() => dev.conn.connected && dev.state.pwr !== undefined, 'first status');
  return { device, dev, acc, stop: () => (dev.stop(), device.close()) };
}

test('encryption matches aioairctrl (vector computed with the Python implementation)', () => {
  const e = new EncryptionContext();
  e.setClientKey('FFFFFFFE');
  const out = e.encrypt('{"state":{"desired":{"pwr":"1"}}}');
  assert.equal(
    out,
    'FFFFFFFF584C2ABAC658AD3E2C5D9873D7398699EB264D85BA6A2B72F5E429F71949766EEB25397F792F1630E68840E8312E2A631BF7257C55EC065782B2F0C672BF8BE74F916BDBFAF8CFFFCF6374A987B8C1AF',
  );
  assert.equal(EncryptionContext.decrypt(out), '{"state":{"desired":{"pwr":"1"}}}');
  e.encrypt('x');
  assert.equal(e.clientKey, '00000000'); // 32-bit counter wraps
  assert.throws(() => EncryptionContext.decrypt(out.slice(0, -1) + '0'), /digest/);
});

test('CoAP messages are encoded like aiocoap', () => {
  const path = [['sys'], ['dev'], ['status']].map(([p]) => [11, Buffer.from(p)]);
  const get = encode({ type: 1, code: 1, mid: 0x1234, token: Buffer.from('a1b2c3d4', 'hex'), options: [...path, [6, Buffer.alloc(0)]] });
  assert.equal(get.toString('hex'), '54011234a1b2c3d460537379730364657606737461747573');
  const m = decode(get);
  assert.equal(m.mid, 0x1234);
  assert.deepEqual(m.options.map(([n]) => n), [6, 11, 11, 11]);
});

test('AC4236 profile: device values to HomeKit and back', () => {
  const p = coapProfile('AC4236/10');
  assert.equal(p.key, 'AC4236');
  const s = p.fromDevice({ pwr: '1', mode: 'M', om: '2', pm25: '12', cl: true, fltsts0: 100 });
  assert.equal(s.pwr, 1);
  assert.equal(s.vmode, 3);
  assert.equal(s.pm25, 12);
  assert.equal(s.cl, 1);
  assert.equal(s.flttotal0, 720); // default when not reported
  assert.equal(p.fromDevice({ mode: 'AS', om: 'as' }).vmode, 1); // sleep allergy shows as Sleep
  assert.equal(p.fromDevice({ mode: 'P' }).vmode, 0); // other automatic modes show as Auto
  assert.deepEqual(p.toDevice({ vmode: 4 }), { pwr: '1', mode: 'T', om: 't' });
  assert.deepEqual(p.toDevice({ pwr: 0 }), { pwr: '0' });
  assert.deepEqual(p.toDevice({ cl: 1 }), { cl: true });
  assert.equal(coapProfile('AC2729').key, 'generic');
  assert.deepEqual(coapProfile('AC2729').modes, {});
});

test('local AC4236: status reaches HomeKit, including filters, display and child lock', async (t) => {
  const { dev, acc, stop } = await setup({ pwr: '1', mode: 'M', om: '1', pm25: 40, fltsts0: 36, flttotal0: 720 }, { filterAlerts: true });
  t.after(stop);
  const p = acc.getService(Service.AirPurifier);
  assert.equal(p.getCharacteristic(Characteristic.Active).value, 1);
  assert.equal(p.getCharacteristic(Characteristic.TargetAirPurifierState).value, 0); // manual
  assert.equal(p.getCharacteristic(Characteristic.RotationSpeed).value, 50); // Sleep, Speed1, Speed2, Turbo -> Speed1
  assert.equal(acc.getService(Service.AirQualitySensor).getCharacteristic(Characteristic.PM2_5Density).value, 40);
  assert.equal(acc.getServiceById(Service.AirQualitySensor, 'allergen').getCharacteristic(Characteristic.AirQuality).value, 2);
  const pre = acc.getServiceById(Service.FilterMaintenance, 'prefilter');
  assert.equal(pre.getCharacteristic(Characteristic.FilterLifeLevel).value, 5);
  assert.equal(acc.getServiceById(Service.ContactSensor, 'prefilter-alert').getCharacteristic(Characteristic.ContactSensorState).value, 1);
  assert.equal(acc.getServiceById(Service.FilterMaintenance, 'filter').getCharacteristic(Characteristic.FilterLifeLevel).value, 83);
  assert.ok(acc.getServiceById(Service.Lightbulb, 'display'));
  assert.ok(acc.getServiceById(Service.Switch, 'sleep'));
  assert.equal(p.getCharacteristic(Characteristic.LockPhysicalControls).value, 0);
  assert.equal(dev.model.key, 'AC4236');
});

test('local AC4236: HomeKit commands become CoAP control requests', async (t) => {
  const { device, acc, stop } = await setup({ pwr: '0' });
  t.after(stop);
  const p = acc.getService(Service.AirPurifier);

  await p.getCharacteristic(Characteristic.Active).handleSetRequest(1);
  await waitFor(() => device.state.pwr === '1', 'power on');

  await p.getCharacteristic(Characteristic.RotationSpeed).handleSetRequest(100);
  await waitFor(() => device.state.mode === 'T', 'turbo');
  assert.deepEqual(device.controls.at(-1), { CommandType: 'app', DeviceId: '', EnduserId: '', pwr: '1', mode: 'T', om: 't' });
  await waitFor(() => p.getCharacteristic(Characteristic.RotationSpeed).value === 100, 'speed shown');

  await p.getCharacteristic(Characteristic.TargetAirPurifierState).handleSetRequest(1);
  await waitFor(() => device.state.mode === 'AG', 'auto');

  await acc.getServiceById(Service.Switch, 'sleep').getCharacteristic(Characteristic.On).handleSetRequest(true);
  await waitFor(() => device.state.mode === 'S' && device.state.om === 's', 'sleep');

  await p.getCharacteristic(Characteristic.LockPhysicalControls).handleSetRequest(1);
  await waitFor(() => device.state.cl === true, 'child lock');

  await acc.getServiceById(Service.Lightbulb, 'display').getCharacteristic(Characteristic.Brightness).handleSetRequest(50);
  await waitFor(() => device.state.aqil === 50, 'display brightness');

  await p.getCharacteristic(Characteristic.Active).handleSetRequest(0);
  await waitFor(() => device.state.pwr === '0', 'power off');
});

test('a refused command is retried after a new key exchange', async (t) => {
  const { device, acc, stop } = await setup({ pwr: '0' });
  t.after(stop);
  device.refuse = 1;
  const syncs = device.syncs;
  await acc.getService(Service.AirPurifier).getCharacteristic(Characteristic.Active).handleSetRequest(1);
  await waitFor(() => device.state.pwr === '1', 'power on after retry');
  assert.equal(device.syncs, syncs + 1);
});

test('a status split into Block2 blocks is reassembled', async (t) => {
  const device = new FakeCoapDevice({ pm25: 33 });
  device.blockSize = 2; // 64-byte blocks
  const port = await device.listen();
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(fakePlatform({}), acc, { local: { host: '127.0.0.1', port } });
  t.after(() => (dev.stop(), device.close()));
  dev.conn.start();
  await waitFor(() => dev.state.pm25 === 33, 'reassembled status');
});

test('an unreachable purifier is retried, not fatal', async (t) => {
  const device = new FakeCoapDevice();
  const port = await device.listen();
  device.silent = true;
  const warnings = [];
  const platform = fakePlatform({});
  platform.log = { ...platform.log, warn: (m) => warnings.push(m) };
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(platform, acc, { local: { host: '127.0.0.1', port } });
  t.after(() => (dev.stop(), device.close()));
  dev.conn.start();
  await waitFor(() => warnings.length === 1, 'offline warning', 6000); // first request times out after 4 s
  assert.match(warnings[0], /No answer from the purifier at 127\.0\.0\.1/);
  assert.equal(dev.conn.connected, false);
  assert.ok(dev.model, 'services exist before the first answer, so the accessory is registered');
});

test('sleepDisplayOff: Sleep turns the display off and leaving it restores the level', async (t) => {
  const { device, acc, stop } = await setup({ pwr: '1', mode: 'AG', aqil: 75 }, { sleepDisplayOff: true });
  t.after(stop);
  const sleep = acc.getServiceById(Service.Switch, 'sleep').getCharacteristic(Characteristic.On);
  await sleep.handleSetRequest(true);
  await waitFor(() => device.state.mode === 'S' && device.state.aqil === 0, 'sleep with display off');
  assert.equal(acc.context.lightBeforeSleep, 75);
  await sleep.handleSetRequest(false);
  await waitFor(() => device.state.mode === 'AG' && device.state.aqil === 75, 'auto with display restored');
  assert.equal(acc.context.lightBeforeSleep, undefined);
});

test('without sleepDisplayOff the display is left alone', async (t) => {
  const { device, acc, stop } = await setup({ pwr: '1', mode: 'AG', aqil: 75 });
  t.after(stop);
  await acc.getServiceById(Service.Switch, 'sleep').getCharacteristic(Characteristic.On).handleSetRequest(true);
  await waitFor(() => device.state.mode === 'S', 'sleep');
  assert.equal(device.state.aqil, 75);
  assert.ok(device.controls.every((c) => c.aqil === undefined));
});

test('a purifier that ignores observed requests is polled with plain ones', async (t) => {
  const device = new FakeCoapDevice({ pm25: 21 });
  device.ignoreObserve = true;
  const port = await device.listen();
  const infos = [];
  const platform = fakePlatform({});
  platform.log = { ...platform.log, info: (m) => infos.push(m) };
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(platform, acc, { local: { host: '127.0.0.1', port } });
  t.after(() => (dev.stop(), device.close()));
  dev.conn.start();
  await waitFor(() => dev.state.pm25 === 21, 'status through a plain request', 8000); // observed request times out after 4 s
  assert.ok(infos.some((m) => /plain status requests/.test(m)));
  await acc.getService(Service.AirPurifier).getCharacteristic(Characteristic.Active).handleSetRequest(0);
  await waitFor(() => device.state.pwr === '0' && dev.state.pwr === 0, 'power off confirmed by a poll');
});

test('responses without the request token are still matched', async (t) => {
  const device = new FakeCoapDevice({ pm25: 9 });
  device.dropToken = true;
  device.ignoreObserve = true;
  const port = await device.listen();
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(fakePlatform({}), acc, { local: { host: '127.0.0.1', port } });
  t.after(() => (dev.stop(), device.close()));
  dev.conn.start();
  await waitFor(() => dev.state.pm25 === 9, 'status', 8000);
});

test('the warning names what the purifier sent when the status gets no answer', async (t) => {
  const device = new FakeCoapDevice();
  device.ignoreObserve = true;
  device.ignoreStatus = true;
  const port = await device.listen();
  const warnings = [];
  const platform = fakePlatform({});
  platform.log = { ...platform.log, warn: (m) => warnings.push(m) };
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(platform, acc, { local: { host: '127.0.0.1', port, statusTimeoutMs: 300 } });
  t.after(() => (dev.stop(), device.close()));
  dev.conn.start();
  await waitFor(() => warnings.length === 1, 'warning');
  assert.match(warnings[0], /answered the key exchange but not the status request\. Received: 127\.0\.0\.1:\d+ NON 2\.04/);
});

test('a status lost to IP fragmentation is read in smaller Block2 blocks', async (t) => {
  const device = new FakeCoapDevice({ pm25: 14 });
  device.dropLarge = 300; // whole status (about 450 bytes) never arrives
  device.honorBlock = true;
  const port = await device.listen();
  const infos = [];
  const platform = fakePlatform({});
  platform.log = { ...platform.log, info: (m) => infos.push(m) };
  const acc = newAccessory('Bedroom', 'local-127.0.0.1');
  const dev = new PurifierAccessory(platform, acc, { local: { host: '127.0.0.1', port, statusTimeoutMs: 300 } });
  t.after(() => (dev.stop(), device.close()));
  dev.conn.start();
  // observed and plain requests time out before the block-wise one
  await waitFor(() => dev.state.pm25 === 14, 'status in blocks');
  assert.ok(infos.some((m) => /observed status requests in 1024-byte blocks/.test(m)), infos.join('\n'));
  await acc.getService(Service.AirPurifier).getCharacteristic(Characteristic.Active).handleSetRequest(0);
  await waitFor(() => dev.state.pwr === 0, 'power off pushed through the block-wise observation');
});
