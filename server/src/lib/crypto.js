// AES-256-GCM encryption for BYOK provider credentials.
// The encryption key comes ONLY from the server environment
// (ENCRYPTION_KEY, 32 bytes as base64 or hex). It is never stored in the
// database, never sent to the client, and user API keys are never logged.
import crypto from 'node:crypto';

export class EncryptionConfigError extends Error {
  constructor(message) {
    super(message);
    this.code = 'ENCRYPTION_NOT_CONFIGURED';
    this.status = 500;
  }
}

export function parseEncryptionKey(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  try {
    const buf = Buffer.from(value, 'base64');
    if (buf.length === 32) return buf;
  } catch { /* fall through */ }
  return null;
}

export function getEncryptionKey() {
  const key = parseEncryptionKey(process.env.ENCRYPTION_KEY);
  if (!key) {
    throw new EncryptionConfigError(
      'ENCRYPTION_KEY is missing or invalid. Set a 32-byte base64/hex key in server/.env ' +
      '(generate one with: openssl rand -base64 32). Provider credentials cannot be stored without it.');
  }
  return key;
}

// Call at server startup: in production a missing/invalid key is fatal and
// loud, rather than failing later on the first connect attempt.
export function assertEncryptionConfigured() {
  if (process.env.NODE_ENV === 'production') getEncryptionKey();
}

// aad binds the ciphertext to its owner (organizationId:providerId) so a
// credential row copied to another org/provider cannot be decrypted there.
export function encryptSecret(plaintext, aad = '') {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
  };
}

export function decryptSecret({ ciphertext, iv, authTag }, aad = '') {
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  // Throws on tampering / wrong key / wrong AAD (GCM auth tag mismatch).
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function keyHint(apiKey) {
  const k = String(apiKey || '');
  return k.length >= 4 ? `…${k.slice(-4)}` : '…';
}
