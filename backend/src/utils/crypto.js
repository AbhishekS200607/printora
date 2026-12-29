import crypto from 'node:crypto';

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  const expected = Buffer.from(hexHash, 'hex');
  const derived = crypto.scryptSync(String(password), salt, 64);
  if (expected.length !== derived.length) return false;
  return crypto.timingSafeEqual(expected, derived);
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateOrderCode() {
  const num = crypto.randomInt(100000, 999999);
  const alpha = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `SP-${alpha}-${num}`;
}

export function generateReceiptNumber() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `RCP-${datePart}-${rand}`;
}

export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * AES-256-GCM encryption for stored OAuth tokens (never stored in plaintext).
 */
export function encryptSecret(plaintext, secretSeed) {
  if (!plaintext) return '';
  const key = crypto.createHash('sha256').update(String(secretSeed)).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(ciphertext, secretSeed) {
  if (!ciphertext) return '';
  if (!String(ciphertext).startsWith('enc:v1:')) return String(ciphertext);
  const parts = String(ciphertext).split(':');
  if (parts.length !== 5) return '';
  const key = crypto.createHash('sha256').update(String(secretSeed)).digest();
  const iv = Buffer.from(parts[2], 'hex');
  const tag = Buffer.from(parts[3], 'hex');
  const data = Buffer.from(parts[4], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/**
 * Redacts sensitive keys before writing to logs or audit trails.
 */
export function redactSensitive(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const sensitiveKeys = new Set([
    'password', 'token', 'token_hash', 'cookie', 'authorization',
    'service_role_key', 'secret', 'agent_token', 'agent_token_hash',
    'pdf_buffer', 'file_content', 'csrf_token'
  ]);
  const copy = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (sensitiveKeys.has(k.toLowerCase())) {
      copy[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      copy[k] = redactSensitive(v);
    } else {
      copy[k] = v;
    }
  }
  return copy;
}
