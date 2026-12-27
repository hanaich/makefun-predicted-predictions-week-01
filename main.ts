// Sandbox entrypoint for predicted-predictions-week-01 (Node 22, stdlib only).
// The grading sandbox is network-isolated and takes no secrets: this program
// copies the bind receipt PREDICTED.json from the repository root (/bot) to
// /output/PREDICTED.json byte for byte, after validating size and JSON shape.
// The live bot (bot/bot.mjs) runs on the entrant's own machine.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BIND_BYTES = 16384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function resolveSource(): string {
  const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const inBot: string = join(botDir, 'PREDICTED.json');
  if (existsSync(inBot)) return inBot;
  const beside: string = join(dirname(fileURLToPath(import.meta.url)), 'PREDICTED.json');
  if (existsSync(beside)) return beside;
  return inBot;
}

function main(): void {
  const source: string = resolveSource();
  const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  let raw: Buffer;
  try {
    raw = readFileSync(source);
  } catch (err) {
    console.error(`PREDICTED.json could not be read from ${source}: ${(err as Error).message}`);
    process.exit(1);
  }
  if (raw.length === 0 || raw.length > MAX_BIND_BYTES) {
    console.error(`PREDICTED.json is ${raw.length} bytes; expected 1..${MAX_BIND_BYTES}`);
    process.exit(1);
  }
  let doc: { handle?: unknown; order?: { client_order_id?: unknown }; receipt?: { signature?: unknown } };
  try {
    doc = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
    process.exit(1);
  }
  if (typeof doc.handle !== 'string' || !doc.handle) {
    console.error('PREDICTED.json missing handle');
    process.exit(1);
  }
  if (!NONCE_RE.test(String(doc.order?.client_order_id ?? ''))) {
    console.error('PREDICTED.json order.client_order_id is not an mf1: bind nonce');
    process.exit(1);
  }
  if (typeof doc.receipt?.signature !== 'string' || !doc.receipt.signature) {
    console.error('PREDICTED.json missing receipt.signature');
    process.exit(1);
  }
  // Deterministic: same input bytes -> same output bytes on every run.
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'PREDICTED.json'), raw);
  console.log(`copied PREDICTED.json (${raw.length} bytes) to ${join(outputDir, 'PREDICTED.json')}`);
}

main();
