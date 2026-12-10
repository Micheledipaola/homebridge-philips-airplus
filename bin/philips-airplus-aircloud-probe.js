#!/usr/bin/env node
'use strict';

// Diagnostic: lists the purifiers that live on the newer Philips "Air+ cloud"
// (not the DaConnect cloud the plugin uses) and what each one reports.
// It only reads: it sends no commands to the devices. Identifiers, serial
// numbers, MAC/IP addresses and tokens are hidden, so the output can be pasted
// into a GitHub issue.

const readline = require('node:readline/promises');
const { AirCloudLogin, AirCloudClient, loadSigningKey } = require('../src/aircloud');

// Hidden: identifiers (DeviceId, ProductId, device_id…), addresses (mac, *_ip),
// serial numbers (D01S0D on current firmware), credentials. modelid is kept.
const SECRET_KEY = /(mac|serial|ssid|^ip$|_ip$|ipaddr|token|uuid|^sn$|(?<!model)_?id$|bssid|email|user|owner|secret|key|sign|cert|url|path|^D01S0D$)/i;

function redact(obj) {
  if (Array.isArray(obj)) return obj.map(redact);
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = SECRET_KEY.test(k) ? '<hidden>' : redact(v);
  return out;
}

(async () => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const email = (process.argv[2] || (await rl.question('Philips account email: '))).trim();
    const login = new AirCloudLogin();
    await login.sendCode(email);
    const code = await rl.question(`Code sent to ${email}. Enter it: `);
    const uid = await login.verifyCode(code);
    const client = new AirCloudClient({ uid, signingKey: await loadSigningKey() });
    const devices = await client.devices();

    console.log(`\nAir+ cloud: ${devices.length} device(s)\n`);
    let n = 0;
    for (const d of devices) {
      n += 1;
      console.log(`--- Device ${n}`);
      console.log(JSON.stringify(redact(d.device_info || d), null, 2));
      try {
        const reported = await client.readShadow(d.device_id);
        console.log(`Reported state (${Object.keys(reported).length} values):`);
        console.log(JSON.stringify(redact(reported), null, 2));
      } catch (e) {
        console.log(`Reported state: not available (${e.message})`);
      }
      console.log('');
    }
    console.log('Nothing was changed on your devices. Paste everything above into the GitHub issue.');
  } catch (e) {
    console.error(`\nFailed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
})();
