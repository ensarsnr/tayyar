// Verifies a Tayyar webhook delivery (docs/integrations/WEBHOOKS.md).
//   TAYYAR_WEBHOOK_SECRET=… node verify.mjs <X-Tayyar-Timestamp> <X-Tayyar-Signature-256> <body file>
// Exit 0: genuine and recent. In a real receiver, use the raw request body as received.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function verifyTayyar(secret, timestamp, signature, body, now = Date.now() / 1000) {
  const t = Number(timestamp);
  if (!Number.isInteger(t) || Math.abs(now - t) > 300) return false; // older than 5 minutes: a replay
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex')}`);
  const given = Buffer.from(String(signature));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [timestamp, signature, file] = process.argv.slice(2);
  process.exit(verifyTayyar(process.env.TAYYAR_WEBHOOK_SECRET ?? '', timestamp, signature, readFileSync(file)) ? 0 : 1);
}
