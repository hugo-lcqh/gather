import { describe, expect, it } from 'vitest';
import { SecretCipher } from '../server/secret-cipher.js';
import type { EncryptedSecret, SecretAad } from '../server/secret-cipher.js';

const plaintext = 'private refresh token / client secret / PKCE verifier';
const key = Buffer.alloc(32, 17);
const contexts: SecretAad[] = [['google-account', 'account-1'], ['google-oauth-client'], ['google-oauth-state', 'state-hash-1']];
function cipher() { return new SecretCipher(new Map([[1, key]]), 1); }
function expectUnavailable(decrypt: () => string) {
  try {
    decrypt();
    expect.fail('Expected decryption to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Secret unavailable');
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain(plaintext);
  }
}

describe('SecretCipher', () => {
  it('round-trips token, client secret and state verifier with random nonces', () => {
    const secrets = cipher();
    for (const aad of contexts) {
      const first = secrets.encrypt(plaintext, aad);
      const second = secrets.encrypt(plaintext, aad);
      expect(first.keyVersion).toBe(1);
      expect(Buffer.from(first.iv, 'base64')).toHaveLength(12);
      expect(Buffer.from(first.tag, 'base64')).toHaveLength(16);
      expect(first.iv).not.toBe(second.iv);
      expect(JSON.stringify(first)).not.toContain(plaintext);
      expect(secrets.decrypt(first, aad)).toBe(plaintext);
      expect(secrets.decrypt(second, aad)).toBe(plaintext);
    }
    expect(secrets.decrypt(secrets.encrypt('', contexts[0]!), contexts[0]!)).toBe('');
    expect(secrets.decrypt(secrets.encrypt('bí mật 🔐', contexts[0]!), contexts[0]!)).toBe('bí mật 🔐');
  });

  it('separates all Google domains and binds account IDs and state hashes', () => {
    const secrets = cipher();
    for (const aad of contexts) {
      const encrypted = secrets.encrypt(plaintext, aad);
      for (const other of contexts.filter((context) => context !== aad)) {
        expectUnavailable(() => secrets.decrypt(encrypted, other));
      }
      expectUnavailable(() => secrets.decrypt(encrypted, [...aad, 'extra']));
    }
    for (const domain of ['google-account', 'google-oauth-state']) {
      const encrypted = secrets.encrypt(plaintext, [domain, 'first']);
      expectUnavailable(() => secrets.decrypt(encrypted, [domain, 'second']));
      expectUnavailable(() => secrets.decrypt(encrypted, ['first', domain]));
    }
    // JSON tuple encoding must not admit delimiter collisions.
    const encrypted = secrets.encrypt(plaintext, ['google-account', 'a,b']);
    expectUnavailable(() => secrets.decrypt(encrypted, ['google-account,a', 'b']));
  });

  it('uses the active key and retains earlier versions without fallback on failure', () => {
    const old = cipher().encrypt(plaintext, contexts[0]!);
    const rotated = new SecretCipher(new Map([[1, key], [2, Buffer.alloc(32, 18)]]), 2);
    expect(rotated.decrypt(old, contexts[0]!)).toBe(plaintext);
    const current = rotated.encrypt(plaintext, contexts[0]!);
    expect(current.keyVersion).toBe(2);
    expect(rotated.decrypt(current, contexts[0]!)).toBe(plaintext);
    expectUnavailable(() => rotated.decrypt({ ...old, keyVersion: 2 }, contexts[0]!));
    expectUnavailable(() => cipher().decrypt(current, contexts[0]!));
    expectUnavailable(() => new SecretCipher(new Map([[1, Buffer.alloc(32, 19)]]), 1).decrypt(old, contexts[0]!));
  });

  it('fails safely for missing versions, malformed envelopes and tampering', () => {
    const secrets = cipher();
    const encrypted = secrets.encrypt(plaintext, contexts[0]!);
    const patches: Partial<EncryptedSecret>[] = [
      ...[0, -1, 99, 1.5, NaN].map((keyVersion) => ({ keyVersion })),
      { iv: '' }, { iv: Buffer.alloc(11).toString('base64') }, { iv: `${encrypted.iv}!` },
      { tag: '' }, { tag: Buffer.alloc(15).toString('base64') }, { tag: Buffer.alloc(16).toString('base64') },
      { ciphertext: '' }, { ciphertext: 'not base64!' }, { ciphertext: `${encrypted.ciphertext}\n` },
      { ciphertext: Buffer.alloc(Buffer.from(encrypted.ciphertext, 'base64').length).toString('base64') },
    ];
    for (const patch of patches) expectUnavailable(() => secrets.decrypt({ ...encrypted, ...patch }, contexts[0]!));
    expectUnavailable(() => secrets.decrypt(null as unknown as EncryptedSecret, contexts[0]!));
    expectUnavailable(() => secrets.decrypt(encrypted, []));
  });

  it('validates key configuration and copies key material', () => {
    for (const version of [0, -1, 1.5, NaN]) {
      expect(() => new SecretCipher(new Map([[version, key]]), version)).toThrow('Invalid secret encryption key');
    }
    expect(() => new SecretCipher(new Map([[1, Buffer.alloc(31)]]), 1)).toThrow('Invalid secret encryption key');
    expect(() => new SecretCipher(new Map([[1, key]]), 2)).toThrow('Missing active secret encryption key');
    const mutableKey = Buffer.from(key);
    const keys = new Map([[1, mutableKey]]);
    const secrets = new SecretCipher(keys, 1);
    mutableKey.fill(0); keys.clear();
    const encrypted = secrets.encrypt(plaintext, contexts[0]!);
    expect(cipher().decrypt(encrypted, contexts[0]!)).toBe(plaintext);
  });
});
