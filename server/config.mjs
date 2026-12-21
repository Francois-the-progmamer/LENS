export const DEFAULT_API_PORT = 3000;

const PLACEHOLDER_SECRET_PATTERNS = [
  /^replace[-_]?with/i,
  /^change[-_]?me/i,
  /^your[-_]/i,
  /^example/i,
  /^my[-_]/i,
  /^placeholder/i,
  /^secret$/i,
  /^dev[-_]?secret/i,
  /^test[-_]?secret/i,
  /^jwt[-_]?secret/i,
];

export function resolveApiPort(env = process.env) {
  const raw = String(env.PORT || env.API_PORT || DEFAULT_API_PORT).trim();
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port configuration "${raw}". Set PORT or API_PORT to an integer between 1 and 65535.`);
  }
  return parsed;
}

export function isPlaceholderValue(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return true;
  return PLACEHOLDER_SECRET_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isLoopbackMongoUri(uri) {
  return /(?:^mongodb(?:\+srv)?:\/\/[^/]*(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/,?]|$))/i.test(String(uri || '').trim());
}

export function isValidMongoUri(uri) {
  return /^mongodb(?:\+srv)?:\/\/.+/i.test(String(uri || '').trim());
}

export function isValidJwtSecret(secret) {
  const trimmed = String(secret || '').trim();
  if (trimmed.length < 32) return false;
  if (isPlaceholderValue(trimmed)) return false;
  if (new Set(trimmed).size < 8) return false;
  return true;
}

export function isValidHttpUrl(value) {
  if (!value) return true;
  try {
    const parsed = new URL(String(value).trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function sanitizeExternalUrl(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function stripHeaderNewlines(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}
