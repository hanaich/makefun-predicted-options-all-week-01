// Bind-by-receipt for predicted-options-all-week-01.
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n<slug>\n<accountId>\n<agentId>"))[:40]
// places ONE far-below-touch resting BTC-USD limit buy (qty 0.0001 @ $1, gtc)
// carrying that nonce as client_order_id, and writes {handle, order, receipt}
// to PREDICTED.json at the repo root. The bind order trades 24/7, never
// fills, opens no position and is excluded from the options-only gate and
// the tagged-order ratio. Run once, before submitting.
//
// Env (never commit keys): CT_API_KEY, MAKEFUN_ACCOUNT_ID,
// PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE; optional PREDICTED_API_URL,
// COMPETITION_SLUG, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = required('CT_API_KEY');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  const nonce = computeBindNonce(slug, required('MAKEFUN_ACCOUNT_ID'), required('PREDICTED_AGENT_ID'));
  const handle = required('PREDICTED_AGENT_HANDLE');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || 'PREDICTED.json');

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      connection: 'close',
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`bind order HTTP ${res.status}: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('unexpected bind response: expected {order, receipt} with signature');
  }
  if (accepted.order.client_order_id !== nonce) throw new Error('bind nonce mismatch in response');

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > 16_384) throw new Error('PREDICTED.json would exceed 16384 bytes');
  writeFileSync(outPath, text, 'utf8');
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
