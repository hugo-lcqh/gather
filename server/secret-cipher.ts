import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}

/** JSON tuple AAD: use distinct domains, e.g. ['google-account', id],
 * ['google-oauth-client'] and ['google-oauth-state', stateHash].
 * The upload adapter deliberately retains its pre-existing tuple without a domain prefix.
 */
export type SecretAad = readonly (string | null)[];

function encodeAad(aad: SecretAad): Buffer {
  if (!Array.isArray(aad) || aad.length === 0 || !aad.every((part) => part === null || typeof part === 'string')) throw new Error();
  return Buffer.from(JSON.stringify(aad));
}

function decodeBase64(value: string): Buffer {
  if (typeof value !== 'string') throw new Error();
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw new Error();
  return decoded;
}

/** Shared AES-256-GCM primitive; callers supply trusted, domain-separated context, never client input. */
export class SecretCipher {
  private readonly keys: Map<number, Buffer>;
  constructor(keys: ReadonlyMap<number, Buffer>, readonly activeVersion: number) {
    this.keys = new Map([...keys].map(([version, key]) => {
      if (!Number.isSafeInteger(version) || version <= 0 || !Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('Invalid secret encryption key');
      return [version, Buffer.from(key)];
    }));
    if (!this.keys.has(activeVersion)) throw new TypeError('Missing active secret encryption key');
  }
  encrypt(plaintext: string, aad: SecretAad): EncryptedSecret {
    try {
      if (typeof plaintext !== 'string') throw new Error();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.activeVersion)!, iv);
      cipher.setAAD(encodeAad(aad));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'), keyVersion: this.activeVersion };
    } catch { throw new Error('Secret encryption failed'); }
  }
  decrypt(secret: EncryptedSecret, aad: SecretAad): string {
    try {
      const key = this.keys.get(secret.keyVersion);
      if (!key) throw new Error();
      const iv = decodeBase64(secret.iv);
      const tag = decodeBase64(secret.tag);
      if (iv.length !== 12 || tag.length !== 16) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(encodeAad(aad));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(decodeBase64(secret.ciphertext)), decipher.final()]).toString('utf8');
    } catch { throw new Error('Secret unavailable'); }
  }
}
