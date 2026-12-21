import crypto from 'node:crypto';
import { DEFAULT_API_PORT } from './config.mjs';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;

const globalStore = globalThis;
const pendingStates = (globalStore.__lensOAuthPendingStates ??= new Map());

export const STATE_COOKIE_NAME = 'oauth_state_nonce';
export const SESSION_COOKIE_NAME = 'lens_session';

export function getAppUrl() {
  const raw = (process.env.APP_URL || process.env.VITE_PUBLIC_SITE_URL || `http://localhost:${process.env.PORT || process.env.API_PORT || DEFAULT_API_PORT}`).trim();
  return raw.replace(/\/+$/, '');
}

export function getExpectedOrigin() {
  return new URL(getAppUrl()).origin;
}

export function isAllowedRequestOrigin(originHeader, req) {
  if (!originHeader) return false;
  let parsed;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.origin === getExpectedOrigin()) return true;
  const hostHeader = req?.get?.('host');
  if (hostHeader && parsed.host === hostHeader) {
    const reqProto = (req?.protocol || 'http').toLowerCase();
    if (parsed.protocol === `${reqProto}:` || parsed.protocol === 'https:') {
      return true;
    }
  }
  return false;
}

export function getRedirectUri(callbackPath = '/auth/callback') {
  return `${getAppUrl()}${callbackPath}`;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function base64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return '/';
  }
  return value;
}

export function createOAuthState(returnTo = '/') {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    returnTo: safeRelativePath(returnTo),
    expiresAt: now + STATE_TTL_MS,
  });

  return { state, nonce, codeVerifier, codeChallenge };
}

export function consumeOAuthState(incomingState, cookieNonce) {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) return null;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }
  return entry;
}

export function isHttpsRequest(req) {
  const proto = req?.get?.('x-forwarded-proto') || req?.protocol || '';
  return proto.split(',')[0].trim() === 'https' || getAppUrl().startsWith('https://');
}

export function sessionCookieOptions(req, maxAge) {
  const https = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure: https,
    sameSite: https ? 'none' : 'lax',
    path: '/',
    ...(maxAge !== undefined ? { maxAge } : {}),
  };
}

export function stateCookieOptions(req, maxAge) {
  const https = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure: https,
    sameSite: https ? 'none' : 'lax',
    path: '/auth/callback',
    ...(maxAge !== undefined ? { maxAge } : {}),
  };
}

export function renderOAuthCallbackHtml(success, errorMessage, returnTo = '/') {
  const safeNext = safeRelativePath(returnTo);
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS', next: safeNext }
    : { type: 'OAUTH_AUTH_ERROR', error: String(errorMessage || 'Authentication failed').slice(0, 240) };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const safeReturnTo = JSON.stringify(safeNext).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const statusText = success
    ? 'Authentication successful. This window will close automatically.'
    : 'Authentication failed. You can close this window and try again.';

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>LENS Sign-In</title></head>
  <body style="font-family:sans-serif;padding:24px;color:#263746;">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = ${safeReturnTo};
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}
