import { createHash } from 'node:crypto';
import { isLoopbackMongoUri, isPlaceholderValue, isValidMongoUri } from './config.mjs';

// SHA-256 digests of historically documented default passwords so plaintext
// defaults never ship in code while still being rejected everywhere.
const BLOCKED_PASSWORD_HASHES = new Set([
  createHash('sha256').update('LensAdmin!2026', 'utf8').digest('hex'),
  createHash('sha256').update('LensModeration!2026', 'utf8').digest('hex'),
  createHash('sha256').update('LensMember!2026', 'utf8').digest('hex'),
]);

const WEAK_PASSWORD_PATTERNS = [
  /^password/i,
  /^admin/i,
  /^moderator/i,
  /^lens(?:admin|mod|moderation|member)/i,
  /^qwerty/i,
  /^123456/,
  /^letmein/i,
  /^welcome/i,
];

export function isKnownDefaultPassword(password) {
  const hash = createHash('sha256').update(String(password || ''), 'utf8').digest('hex');
  return BLOCKED_PASSWORD_HASHES.has(hash);
}

export function validateStaffPassword(password, envName = 'staff password', { minLength = 12 } = {}) {
  if (typeof password !== 'string' || !password.trim()) {
    throw new Error(`${envName} is required and cannot be empty.`);
  }
  if (isKnownDefaultPassword(password)) {
    throw new Error(`${envName} cannot reuse a known default repository password.`);
  }
  if (isPlaceholderValue(password)) {
    throw new Error(`${envName} cannot be a placeholder value.`);
  }
  if (password.length < minLength) {
    throw new Error(`${envName} must be at least ${minLength} characters long.`);
  }
  if (WEAK_PASSWORD_PATTERNS.some((pattern) => pattern.test(password))) {
    throw new Error(`${envName} is too predictable. Choose a strong, unique passphrase.`);
  }
  if (new Set(password).size < 6) {
    throw new Error(`${envName} has insufficient character variety.`);
  }
  return password;
}

export function assertSafeProductionStaffConfig({
  mongoUri,
  adminPassword,
  moderatorPassword,
  adminEmail = 'admin@lens.place',
  moderatorEmail = 'moderator@lens.place',
}) {
  if (!isValidMongoUri(mongoUri)) {
    throw new Error('Production seeding requires a valid MONGODB_URI (mongodb:// or mongodb+srv://).');
  }
  if (isLoopbackMongoUri(mongoUri)) {
    throw new Error('Production seeding requires a remote MongoDB URI, not a loopback address.');
  }
  validateStaffPassword(adminPassword, 'LENS_ADMIN_PASSWORD', { minLength: 16 });
  validateStaffPassword(moderatorPassword, 'LENS_MODERATOR_PASSWORD', { minLength: 16 });
  if (adminPassword === moderatorPassword) {
    throw new Error('LENS_ADMIN_PASSWORD and LENS_MODERATOR_PASSWORD must be unique and cannot match.');
  }
  if (String(adminEmail).trim().toLowerCase() === String(moderatorEmail).trim().toLowerCase()) {
    throw new Error('Administrator and moderator accounts must use distinct email addresses.');
  }
}

export function assertLocalSeedTarget(mongoUri) {
  const uri = String(mongoUri || '').trim();
  if (!isValidMongoUri(uri)) {
    throw new Error('Local account seeding requires a valid MONGODB_URI.');
  }
  if (!isLoopbackMongoUri(uri)) {
    throw new Error('Refusing to seed local test accounts against a non-loopback MongoDB URI.');
  }
}
