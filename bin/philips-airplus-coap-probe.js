#!/usr/bin/env node
'use strict';

// Read-only check of a purifier on the local network (CoAP, port 5683):
// key exchange, plain status request, observed status request. Prints what the
// purifier sends back. Sends no commands.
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
  const plain = await step('2. Status, plain request (GET /sys/dev/status)', client, () => client.getStatus(8000));
  const observed = await step('3. Status, observed request (GET /sys/dev/status, Observe)', client, () => client.observeStatus(() => {}));
  const status = plain || observed;
  if (status) {
    const shown = Object.fromEntries(Object.entries(status).map(([k, v]) => [k, REDACT.test(k) ? '<hidden>' : v]));
    console.log(`\nStatus reported by the purifier:\n${JSON.stringify(shown)}`);
  }
  client.close();
  process.exit(status ? 0 : 1);
})();
