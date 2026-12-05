#!/usr/bin/env node
'use strict';

// Read-only check of a purifier on the local network (CoAP, port 5683):
// key exchange, device info, the observed status (whole, then in blocks; each
// observation cancelled) and an empty command that changes nothing. Prints
// what the purifier sends back.
//
//   npx philips-airplus-coap-probe 192.168.1.50

const { CoapClient } = require('../src/coap');

const REDACT = /^(ip|.*(device_?id|product_?id|user_?id|mac|ssid|serial|key|token))$/i;

async function step(name, client, fn) {
  process.stdout.write(`${name}: `);
  try {
    const r = await fn();
    console.log('OK');
    return r;
  } catch (e) {
    console.log(`FAILED (${e.message})`);
    return undefined;
  } finally {
    console.log(`  received: ${client.traceSummary()}`);
    client.trace = [];
  }
}

(async () => {
  const host = process.argv[2];
  if (!host) {
    console.log('Usage: philips-airplus-coap-probe <purifier IP address>');
    process.exit(2);
  }
  const verbose = process.argv.includes('--debug');
  const log = { debug: (m) => verbose && console.log(`  [debug] ${m}`) };
  const client = new CoapClient({ host, log });

  const key = await step('1. Key exchange (POST /sys/dev/sync)', client, () => client.sync());
  if (!key) {
    console.log('\nNo answer: check the IP address, that the purifier is on, and that this machine is on the same network.');
    client.close();
    process.exit(1);
  }
  const info = await step('2. Device info (GET /sys/dev/info)', client, () => client.getInfo(5000));
  if (info && typeof info === 'object') {
    console.log(`  info: ${JSON.stringify(Object.fromEntries(Object.entries(info).map(([k, v]) => [k, REDACT.test(k) ? '<hidden>' : v])))}`);
  }
  // One observation only, cancelled at the end: purifiers stop answering
  // status requests when observations pile up.
  let status;
  const tries = [
    ['3. Status (GET /sys/dev/status, Observe)', undefined],
    // Smaller blocks: the encrypted status can be larger than one network packet.
    ['4. Status in 512-byte blocks (Observe + Block2)', 5],
    ['5. Status in 64-byte blocks (Observe + Block2)', 2],
  ];
  for (const [name, szx] of tries) {
    const r = await step(name, client, () => client.observeStatus(() => {}, null, szx, 8000));
    await client.cancelObserve();
    if (r) {
      status = r;
      break;
    }
  }
  // An empty command changes nothing on the purifier; it checks that commands
  // (encrypted with the exchanged key) are accepted.
  await step('6. Empty command, changes nothing (POST /sys/dev/control)', client, async () => {
    if (!(await client.control({}))) throw new Error('not accepted');
  });
  if (!status) {
    console.log('\nThe purifier answers the key exchange but not the status. Unplug it for 10 seconds, plug it back in, wait until it is on Wi-Fi, stop anything else that talks to it locally (Homebridge, Home Assistant), and run this check again.');
  }
  if (status) {
    const shown = Object.fromEntries(Object.entries(status).map(([k, v]) => [k, REDACT.test(k) ? '<hidden>' : v]));
    console.log(`\nStatus reported by the purifier:\n${JSON.stringify(shown)}`);
  }
  client.close();
  process.exit(status ? 0 : 1);
})();
