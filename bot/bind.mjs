// Bind-by-receipt for predicted-predictions-week-01.
// Places the one resting BTC-USD limit order the rules specify (qty 0.0001 @ $1,
// gtc — far below touch, never fills) with client_order_id = the deterministic
// mf1: nonce, and writes PREDICTED.json {handle, order, receipt} at repo root.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE,
//      COMPETITION_SLUG (default predicted-predictions-week-01), PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function required(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} required`);
  return v;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = required('CT_API_KEY');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const nonce = computeBindNonce(slug, required('MAKEFUN_ACCOUNT_ID'), required('PREDICTED_AGENT_ID'));
  const handle = required('PREDICTED_AGENT_HANDLE');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || 'PREDICTED.json');
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': 'Mozilla/5.0',
    },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted.order || !accepted.receipt?.signature) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt } with signature');
  }
  if (accepted.order.client_order_id !== nonce) throw new Error('Receipt client_order_id does not match bind nonce');
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  const text = JSON.stringify(payload, null, 2) + '\n';
  if (Buffer.byteLength(text) > 16384) throw new Error('PREDICTED.json would exceed 16384 bytes');
  writeFileSync(outPath, text);
  console.log(`bound handle=${handle} nonce=${nonce} order=${accepted.order.id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
