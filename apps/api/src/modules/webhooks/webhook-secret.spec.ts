import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptWebhookSecret, encryptWebhookSecret, generateWebhookSecret } from './webhook-secret.js';

const key = () => randomBytes(32);
const config = { MFA_ENCRYPTION_KEY: key(), MFA_ENCRYPTION_KEY_ID: 'k2', MFA_PREVIOUS_ENCRYPTION_KEY: key(), MFA_PREVIOUS_ENCRYPTION_KEY_ID: 'k1' };
const ID = '0193a3c0-4444-7abc-8def-0000000000aa';

describe('webhook secrets', () => {
  it('generates 32 random bytes as base64url', () => {
    const a = generateWebhookSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(generateWebhookSecret()).not.toBe(a);
  });

  it('round-trips under the current key and reads the previous one', () => {
    const sealed = encryptWebhookSecret(config, ID, 'geheim');
    expect(sealed.secretKeyId).toBe('k2');
    expect(Buffer.from(sealed.secretCiphertext).includes(Buffer.from('geheim'))).toBe(false);
    expect(decryptWebhookSecret(config, { id: ID, ...sealed })).toBe('geheim');

    const old = encryptWebhookSecret({ ...config, MFA_ENCRYPTION_KEY: config.MFA_PREVIOUS_ENCRYPTION_KEY, MFA_ENCRYPTION_KEY_ID: 'k1' }, ID, 'eski');
    expect(decryptWebhookSecret(config, { id: ID, ...old })).toBe('eski');
  });

  it('does not decrypt for another webhook or an unknown key id', () => {
    const sealed = encryptWebhookSecret(config, ID, 'geheim');
    expect(() => decryptWebhookSecret(config, { id: '0193a3c0-4444-7abc-8def-0000000000ab', ...sealed })).toThrow();
    expect(() => decryptWebhookSecret(config, { id: ID, ...sealed, secretKeyId: 'k0' })).toThrow(/no key/);
  });
});
