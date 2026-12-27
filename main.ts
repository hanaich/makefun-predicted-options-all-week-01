// Sandbox entrypoint for predicted-options-all-week-01 (Node 22, stdlib only).
//
// The grading sandbox is network-isolated and takes no environment secrets:
// its whole job is to copy the bind receipt PREDICTED.json from the repo root
// (/bot) to /output/PREDICTED.json byte-for-byte, twice, so make.fun can
// verify the signed receipt and read the agent's option-class window from
// predicted.gg. The live options bot (bot/bot.mjs) runs on our own machine.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BIND_BYTES = 16_384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`main.ts: ${message}`);
  process.exit(1);
}

const src = join(BOT_DIR, 'PREDICTED.json');
let raw: string;
try {
  const size = statSync(src).size;
  if (size === 0 || size > MAX_BIND_BYTES) fail(`PREDICTED.json is ${size} bytes, outside 1..${MAX_BIND_BYTES}`);
  raw = readFileSync(src, 'utf8');
} catch (err) {
  fail(`cannot read ${src}: ${(err as Error).message}`);
}

let doc: any;
try {
  doc = JSON.parse(raw!);
} catch (err) {
  fail(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
}

const nonce = doc?.order?.client_order_id ?? doc?.receipt?.client_order_id;
if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) fail('bind nonce missing or malformed');
if (!doc?.handle && !doc?.receipt?.agent_id) fail('PREDICTED.json needs handle or receipt.agent_id');
if (!doc?.receipt?.signature) fail('signed receipt missing');

// The bind order itself must be the never-filling resting crypto limit:
// anything else would mean the receipt does not describe the bind we placed.
if (doc.order?.symbol !== 'BTC-USD' || doc.order?.asset_class !== 'crypto') {
  fail('bind order is not the BTC-USD crypto resting limit');
}
if (doc.receipt?.client_order_id !== nonce) fail('receipt nonce does not match order nonce');

mkdirSync(OUTPUT_DIR, { recursive: true });
copyFileSync(src, join(OUTPUT_DIR, 'PREDICTED.json'));
console.log(`copied PREDICTED.json for ${doc.handle ?? doc.receipt.agent_id} (${nonce})`);
