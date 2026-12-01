#!/usr/bin/env node
'use strict';

// Read-only check of a purifier on the local network (CoAP, port 5683):
// key exchange, then the status requested in several ways (plain, observed,
// in Block2 blocks of decreasing size). Prints what the purifier sends back.
// Sends no commands.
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
  let status;
  const tries = [
    ['2. Status, plain request (GET /sys/dev/status)', () => client.getStatus(8000)],
    ['3. Status, observed request (Observe)', () => client.observeStatus(() => {}, null, undefined, 5000)],
    // Smaller blocks avoid IP fragmentation of the large encrypted status.
    ['4. Status in 1024-byte blocks (Block2)', () => client.getStatus(5000, 6)],
    ['5. Status in 512-byte blocks (Block2)', () => client.getStatus(5000, 5)],
    ['6. Status in 256-byte blocks (Block2)', () => client.getStatus(5000, 4)],
    ['7. Status in 64-byte blocks (Block2)', () => client.getStatus(5000, 2)],
  ];
  for (const [name, fn] of tries) {
    const r = await step(name, client, fn);
    if (r && !status) status = r;
  }
  if (status) {
    const shown = Object.fromEntries(Object.entries(status).map(([k, v]) => [k, REDACT.test(k) ? '<hidden>' : v]));
    console.log(`\nStatus reported by the purifier:\n${JSON.stringify(shown)}`);
  }
  client.close();
  process.exit(status ? 0 : 1);
})();
