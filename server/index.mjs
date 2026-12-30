import 'dotenv/config';
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient, ObjectId } from 'mongodb';
import {
  isValidJwtSecret,
  isValidMongoUri,
  resolveApiPort,
  sanitizeExternalUrl,
  stripHeaderNewlines,
} from './config.mjs';
import { createMockDb } from './mock-mongo.mjs';
import { ensureAccount } from './seed-account.mjs';
import { validateStaffPassword } from './staff-security.mjs';
import {
  isEmailConfigured,
  notificationEmailTemplate,
  passwordResetEmailTemplate,
  reauthCodeEmailTemplate,
  sendMail,
  verificationEmailTemplate,
} from './mailer.mjs';
import {
  consumeOAuthState,
  createOAuthState,
  getAppUrl,
  getRedirectUri,
  isAllowedRequestOrigin,
  renderOAuthCallbackHtml,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
  sha256Hex,
  STATE_COOKIE_NAME,
  stateCookieOptions,
} from './oauth.mjs';

const app = express();
app.set('trust proxy', 1);

const port = resolveApiPort(process.env);
const isProduction = process.env.NODE_ENV === 'production';
const strictProduction = process.env.REQUIRE_MONGODB === 'true' || process.env.LENS_STRICT_PRODUCTION === 'true';
const host = process.env.API_HOST || '0.0.0.0';
const mongoUri = (process.env.MONGODB_URI || '').trim();
const databaseName = (process.env.MONGODB_DATABASE || 'lens').trim();

const configuredJwtSecret = (process.env.LENS_JWT_SECRET || '').trim();
function resolveRuntimeJwtSecret() {
  if (isValidJwtSecret(configuredJwtSecret)) {
    return configuredJwtSecret;
  }
  if (strictProduction) {
    throw new Error('Strict production startup requires LENS_JWT_SECRET to be a strong, non-placeholder secret of at least 32 characters.');
  }
  console.warn('[LENS] LENS_JWT_SECRET is unset or weak — using an ephemeral in-memory secret for this process. Set LENS_JWT_SECRET for persistent sessions across restarts.');
  return randomBytes(32).toString('hex');
}
const jwtSecret = resolveRuntimeJwtSecret();

const allowedOrigins = new Set((process.env.LENS_ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean));
const r2Client = new S3Client({
  region: 'auto',
  endpoint: process.env.LENS_R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.LENS_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.LENS_R2_SECRET_ACCESS_KEY,
  },
});

const r2Bucket = process.env.LENS_R2_BUCKET || 'lens-media';
let firebaseProjectId = '';
try {
  const rawFirebaseConfig = await readFile(path.resolve(import.meta.dirname, '../firebase-applet-config.json'), 'utf8');
  const parsedFirebaseConfig = JSON.parse(rawFirebaseConfig);
  firebaseProjectId = String(parsedFirebaseConfig?.projectId || '').trim();
} catch {
  firebaseProjectId = '';
}

function hasDirectGoogleOAuth() {
  return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

function isFirebaseGoogleConfigured() {
  return Boolean(firebaseProjectId);
}

function googleAuthMode() {
  if (hasDirectGoogleOAuth()) return 'oauth';
  if (isFirebaseGoogleConfigured()) return 'firebase';
  return 'none';
}

function isGoogleOAuthConfigured() {
  return hasDirectGoogleOAuth() || isFirebaseGoogleConfigured();
}

const googleCertCache = { certs: null, expiresAt: 0 };

async function fetchGoogleFirebaseCerts(forceRefresh = false) {
  if (!forceRefresh && googleCertCache.certs && Date.now() < googleCertCache.expiresAt) {
    return googleCertCache.certs;
  }
  const response = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!response.ok) {
    throw new Error('Could not retrieve Google token verification certificates.');
  }
  const certs = await response.json();
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600 * 1000;
  googleCertCache.certs = certs;
  googleCertCache.expiresAt = Date.now() + Math.max(60_000, maxAgeMs);
  return certs;
}

async function verifyFirebaseIdToken(idToken) {
  if (!firebaseProjectId || typeof idToken !== 'string' || !idToken.trim()) {
    throw new Error('Invalid sign-in token.');
  }
  const decoded = jwt.decode(idToken, { complete: true });
  const kid = decoded?.header?.kid;
  if (decoded?.header?.alg !== 'RS256' || typeof kid !== 'string' || !kid) {
    throw new Error('Malformed Google sign-in token.');
  }
  let certs = await fetchGoogleFirebaseCerts(false);
  if (!certs[kid]) {
    certs = await fetchGoogleFirebaseCerts(true);
  }
  const certPem = certs[kid];
  if (!certPem) {
    throw new Error('Unknown signing key on Google sign-in token.');
  }
  const payload = jwt.verify(idToken, certPem, {
    algorithms: ['RS256'],
    audience: firebaseProjectId,
    issuer: `https://securetoken.google.com/${firebaseProjectId}`,
  });
  if (!payload || typeof payload !== 'object' || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    throw new Error('Invalid subject claim on Google sign-in token.');
  }
  if (typeof payload.email !== 'string' || !payload.email.trim()) {
    throw new Error('Google did not provide an email address for your account.');
  }
  if (payload.email_verified !== true) {
    throw new Error('Verify your email with Google before signing in.');
  }
  if (Number(payload.auth_time || 0) > Math.floor(Date.now() / 1000) + 60) {
    throw new Error('Invalid authentication timestamp on Google sign-in token.');
  }
  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    name: typeof payload.name === 'string' ? payload.name.trim() : '',
  };
}

function sanitizeSafeRedirect(value, fallback = '/') {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return fallback;
  }
  return value;
}

function sanitizePlainValue(value, depth = 0) {
  if (depth > 5) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitizePlainValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key.startsWith('$') || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = sanitizePlainValue(val, depth + 1);
    }
    return out;
  }
  return null;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

app.disable('x-powered-by');
app.use(compression());

const strictFrame = process.env.LENS_STRICT_FRAME === 'true';
const frameAncestors = strictFrame
  ? ["'none'"]
  : ["'self'", 'https://aistudio.google.com', 'https://*.google.com'];

app.use(helmet({
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  crossOriginResourcePolicy: { policy: 'same-site' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  xFrameOptions: strictFrame ? { action: 'deny' } : false,
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://apis.google.com', 'https://www.gstatic.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://*.tile.openstreetmap.org', 'https://*.googleusercontent.com', 'https://images.unsplash.com'],
      connectSrc: [
        "'self'",
        'https://identitytoolkit.googleapis.com',
        'https://securetoken.googleapis.com',
        'https://www.googleapis.com',
        'https://*.firebaseio.com',
        'https://*.tile.openstreetmap.org',
      ],
      frameSrc: ["'self'", 'https://*.firebaseapp.com', 'https://accounts.google.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors,
    },
  },
}));

app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

const localDevOriginPattern = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
function isStrictAllowedOrigin(origin, req) {
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  if (isAllowedRequestOrigin(origin, req)) return true;
  if (!isProduction && localDevOriginPattern.test(origin)) return true;
  return false;
}

app.use((req, res, next) => {
  const origin = req.get('origin');
  if (!origin) return next();
  if (isStrictAllowedOrigin(origin, req)) {
    return cors({
      origin,
      credentials: true,
    })(req, res, next);
  }
  if (req.method === 'OPTIONS') {
    return res.status(403).end();
  }
  return next();
});
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use('/api', rateLimit({
  windowMs: 60 * 1000,
  limit: 160,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
}));

let db;
let mongoClient = null;
let usingMockDb = false;
const requireMongo = strictProduction;
const forceMockInTest = !isProduction && process.env.LENS_USE_MOCK_DB === 'true';
const candidateMongoUri = forceMockInTest
  ? ''
  : (mongoUri || (!requireMongo && !isProduction ? 'mongodb://127.0.0.1:27017' : ''));
if (requireMongo && !isValidMongoUri(mongoUri)) {
  throw new Error('MONGODB_URI must be configured with a valid mongodb:// or mongodb+srv:// connection string when REQUIRE_MONGODB=true or LENS_STRICT_PRODUCTION=true.');
}
if (candidateMongoUri) {
  try {
    mongoClient = new MongoClient(candidateMongoUri, {
      serverSelectionTimeoutMS: mongoUri ? 2500 : 1200,
    });
    await mongoClient.connect();
    db = mongoClient.db(databaseName);
    console.log(`[LENS] Connected to MongoDB database "${databaseName}" (${mongoUri ? 'configured URI' : 'local default'}).`);
  } catch (error) {
    try {
      await mongoClient?.close();
    } catch {
      // Ignore cleanup errors after failed connection.
    }
    mongoClient = null;
    if (requireMongo) throw error;
    const persistPath = (!isProduction && process.env.LENS_DATA_PATH)
      ? path.resolve(process.env.LENS_DATA_PATH)
      : path.resolve(import.meta.dirname, '../.lens-data.json');
    console.warn(`[LENS] MongoDB unavailable (${error.message}) — using persistent local store.`);
    db = createMockDb({ persistPath });
    usingMockDb = true;
  }
} else {
  if (requireMongo) {
    throw new Error('Refusing to start without MongoDB when REQUIRE_MONGODB=true or LENS_STRICT_PRODUCTION=true.');
  }
  const persistPath = (!isProduction && process.env.LENS_DATA_PATH)
    ? path.resolve(process.env.LENS_DATA_PATH)
    : path.resolve(import.meta.dirname, '../.lens-data.json');
  console.warn('[LENS] MONGODB_URI not configured — using local store (set MONGODB_URI and REQUIRE_MONGODB=true for persistent production storage).');
  db = createMockDb({ persistPath });
  usingMockDb = true;
}

const collections = {
  categories: db.collection('place_categories'),
  places: db.collection('places'),
  addresses: db.collection('place_addresses'),
  contacts: db.collection('place_contacts'),
  hours: db.collection('place_opening_hours'),
  media: db.collection('place_media'),
  users: db.collection('users'),
  profiles: db.collection('profiles'),
  roles: db.collection('user_roles'),
  profileLocations: db.collection('profile_locations'),
  profileFollows: db.collection('profile_follows'),
  userAchievements: db.collection('user_achievements'),
  contributionEvents: db.collection('contribution_events'),
  authTokens: db.collection('auth_tokens'),
  reviews: db.collection('reviews'),
  ratings: db.collection('review_ratings'),
  ratingCriteria: db.collection('rating_criteria'),
  reviewVotes: db.collection('review_votes'),
  reviewMedia: db.collection('review_media'),
  suggestionMedia: db.collection('place_suggestion_media'),
  uploads: db.collection('uploads'),
  comments: db.collection('comments'),
  reports: db.collection('reports'),
  moderationCases: db.collection('moderation_cases'),
  moderationActions: db.collection('moderation_actions'),
  moderationAppeals: db.collection('moderation_appeals'),
  notifications: db.collection('notifications'),
  notificationPreferences: db.collection('notification_preferences'),
  saved: db.collection('saved_places'),
  collections: db.collection('collections'),
  collectionItems: db.collection('collection_items'),
  submissions: db.collection('place_suggestions'),
  aiPlaceDrafts: db.collection('ai_place_drafts'),
  correctionRequests: db.collection('place_correction_requests'),
  platformSettings: db.collection('platform_settings'),
  audit: db.collection('audit_logs'),
  guidelines: db.collection('community_guidelines'),
  guidelineHistory: db.collection('community_guideline_history'),
  contactMessages: db.collection('contact_messages'),
};

await Promise.all([
  collections.users.createIndex({ email: 1 }, { unique: true }),
  collections.places.createIndex({ name: 'text', description: 'text', alternateNames: 'text' }),
  collections.places.createIndex({ status: 1, slug: 1 }),
  collections.reviews.createIndex({ placeId: 1, status: 1 }),
  collections.reviews.createIndex({ title: 'text', body: 'text' }),
  collections.reviewVotes.createIndex({ reviewId: 1, userId: 1 }, { unique: true }),
  collections.reviewMedia.createIndex({ objectPath: 1 }, { unique: true }),
  collections.suggestionMedia.createIndex({ objectPath: 1 }, { unique: true }),
  collections.uploads.createIndex({ userId: 1, bucket: 1 }),
  collections.comments.createIndex({ reviewId: 1, status: 1 }),
  collections.comments.createIndex({ body: 'text' }),
  collections.submissions.createIndex({ requesterId: 1, status: 1, duplicateKey: 1 }),
  collections.aiPlaceDrafts.createIndex({ status: 1, createdAt: -1 }),
  collections.aiPlaceDrafts.createIndex({ createdBy: 1, createdAt: -1 }),
  collections.authTokens.createIndex({ expiresAt: 1 }),
]);

async function syncReviewVoteCounts(reviewId) {
  const [likeCount, dislikeCount] = await Promise.all([
    collections.reviewVotes.countDocuments({ reviewId, vote: { $ne: 'dislike' } }),
    collections.reviewVotes.countDocuments({ reviewId, vote: 'dislike' }),
  ]);
  await collections.reviews.updateOne({ _id: reviewId }, {
    $set: { helpfulCount: likeCount, dislikeCount },
  });
  return { like_count: likeCount, dislike_count: dislikeCount };
}

function normalizeId(value) {
  if (!value) return null;
  if (value instanceof ObjectId) return value.toHexString();
  return String(value);
}

function authToken(req) {
  const header = req.get('authorization');
  if (header?.startsWith('Bearer ')) return header.slice(7);
  return req.cookies?.[SESSION_COOKIE_NAME] || null;
}

function hasValidOriginForCookieMutation(req) {
  const hasBearer = Boolean(req.get('authorization')?.startsWith('Bearer '));
  if (hasBearer) return true;
  if (!req.cookies?.[SESSION_COOKIE_NAME]) return true;
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return true;
  const origin = req.get('origin');
  if (origin) return isAllowedRequestOrigin(origin, req);
  const referer = req.get('referer');
  if (referer) {
    try {
      return isAllowedRequestOrigin(new URL(referer).origin, req);
    } catch {
      return false;
    }
  }
  return false;
}

function enforceCookieOrigin(req, res, next) {
  if (!hasValidOriginForCookieMutation(req)) {
    return res.status(403).json({ error: 'invalid_origin', message: 'Cross-site request origin is not allowed.' });
  }
  return next();
}

app.use('/api', enforceCookieOrigin);

function getUserFromRequest(req) {
  const token = authToken(req);
  if (!token) return null;
  try {
    return jwt.verify(token, jwtSecret);
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  const user = getUserFromRequest(req);
  if (!user) return res.status(401).json({ error: 'authentication_required', message: 'Sign in to continue.' });
  req.authUser = user;
  next();
}

async function roleForUser(userId) {
  const roles = await collections.roles.find({ userId }).toArray();
  const values = roles.map((item) => item.role);
  if (values.includes('administrator')) return 'administrator';
  if (values.includes('moderator')) return 'moderator';
  if (values.includes('staff')) return 'staff';
  if (values.includes('registered_user')) return 'registered_user';
  return null;
}

function requireRole(...allowed) {
  return async (req, res, next) => {
    const role = await roleForUser(req.authUser.id);
    if (!allowed.includes(role)) return res.status(403).json({ error: 'insufficient_permissions', message: 'You do not have permission to perform this action.' });
    req.authRole = role;
    next();
  };
}

const PREVIEW_DATA_SOURCES = new Set(['preview', 'preview_seed', 'launch_seed']);

export function isPreviewDataSource(dataSource) {
  return PREVIEW_DATA_SOURCES.has(String(dataSource || '').trim().toLowerCase());
}

const DEFAULT_NOTIFICATION_PREFS = {
  in_app_helpful_votes: true,
  in_app_replies: true,
  in_app_follows: true,
  email_review_updates: true,
  email_replies: true,
  email_place_updates: false,
  product_announcements: false,
};

async function getEffectiveNotificationPrefs(userId) {
  const stored = userId ? await collections.notificationPreferences.findOne({ userId }) : null;
  const prefs = { ...DEFAULT_NOTIFICATION_PREFS };
  if (stored) {
    for (const key of Object.keys(DEFAULT_NOTIFICATION_PREFS)) {
      if (Object.hasOwn(stored, key) && typeof stored[key] === 'boolean') {
        prefs[key] = stored[key];
      }
    }
  }
  return prefs;
}

async function createNotification({
  userId,
  actorId = null,
  kind,
  title,
  body,
  targetPath = null,
  relatedId = null,
  prefKey = null,
  emailPrefKey = null,
  emailCtaLabel = 'Open LENS',
}) {
  const targetUserId = userId ? String(userId) : '';
  if (!targetUserId) return null;
  if (actorId && String(actorId) === targetUserId) return null;

  const prefs = (prefKey || emailPrefKey)
    ? await getEffectiveNotificationPrefs(targetUserId)
    : DEFAULT_NOTIFICATION_PREFS;

  let created = null;
  const inAppAllowed = !prefKey || prefs[prefKey] !== false;
  if (inAppAllowed) {
    const cleanRelatedId = relatedId != null && String(relatedId).trim() ? String(relatedId) : null;
    if (cleanRelatedId) {
      const existing = await collections.notifications.findOne({
        userId: targetUserId,
        kind,
        relatedId: cleanRelatedId,
      });
      if (existing) return existing;
    }
    created = {
      _id: randomUUID(),
      userId: targetUserId,
      kind,
      title: String(title || '').trim().slice(0, 140),
      body: String(body || '').trim().slice(0, 1000),
      targetPath: targetPath ? sanitizeSafeRedirect(targetPath) : null,
      relatedId: cleanRelatedId,
      readAt: null,
      createdAt: new Date(),
    };
    await collections.notifications.insertOne(created);
  }

  if (emailPrefKey && prefs[emailPrefKey] === true && isEmailConfigured()) {
    try {
      const recipient = await collections.users.findOne({ _id: targetUserId });
      if (recipient?.email) {
        const targetUrl = targetPath ? `${getAppUrl()}${sanitizeSafeRedirect(targetPath)}` : getAppUrl();
        const template = notificationEmailTemplate({
          title,
          body,
          targetUrl,
          ctaLabel: emailCtaLabel,
        });
        await sendMail({ to: recipient.email, ...template });
      }
    } catch (mailError) {
      console.warn('[LENS] Optional notification email failed:', mailError?.message || mailError);
    }
  }

  return created;
}

async function publicPlace(place) {
  if (!place) return null;
  const placeId = place._id?.toHexString?.() || String(place._id);
  const dataSource = place.dataSource || 'community';
  const isPreview = isPreviewDataSource(dataSource) || Boolean(place.isPreview);
  const verificationStatus = isPreview ? 'unverified' : (place.verificationStatus || 'unverified');
  const [category, subcategory, address, contacts, openingHours, photos, reviewStats] = await Promise.all([
    place.categoryId ? collections.categories.findOne({ _id: toObjectId(place.categoryId) || place.categoryId }) : null,
    place.subcategoryId ? collections.categories.findOne({ _id: toObjectId(place.subcategoryId) || place.subcategoryId }) : null,
    collections.addresses.findOne({ placeId }),
    collections.contacts.find({ placeId, isPublic: true }).toArray(),
    collections.hours.find({ placeId }).sort({ weekday: 1 }).toArray(),
    collections.media.find({ placeId, status: 'published' }).sort({ isCover: -1, createdAt: -1 }).toArray(),
    collections.reviews.aggregate([
      { $match: { placeId, status: 'published' } },
      { $group: { _id: null, averageRating: { $avg: '$overallRating' }, reviewCount: { $sum: 1 }, lastReviewedAt: { $max: '$publishedAt' } } },
    ]).toArray(),
  ]);
  const rating = reviewStats[0] || null;
  return {
    id: placeId,
    slug: place.slug,
    name: place.name,
    alternateNames: place.alternateNames || [],
    category_id: place.categoryId,
    category: category ? [{ id: normalizeId(category._id), name: category.name, slug: category.slug }] : [],
    subcategory: subcategory ? [{ id: normalizeId(subcategory._id), name: subcategory.name, slug: subcategory.slug }] : [],
    address: address ? [address] : [],
    contacts: contacts.map((item) => ({ kind: item.kind, value: item.value, is_public: item.isPublic })),
    opening_hours: openingHours,
    opening_hours_verified_at: isPreview ? null : (place.openingHoursVerifiedAt || null),
    photos: photos.map((item) => ({
      id: item._id?.toString?.() || String(item._id),
      object_path: item.objectPath,
      alt_text: item.altText,
      source_url: item.sourceUrl,
      is_cover: item.isCover,
    })),
    description: place.description || '',
    website_url: place.websiteUrl || '',
    cover_image_url: place.coverImageUrl || '',
    status: place.status,
    price_level: place.priceLevel ?? null,
    features: place.features || [],
    operating_status: place.operatingStatus || 'unknown',
    verification_status: verificationStatus,
    data_source: dataSource,
    data_source_url: place.dataSourceUrl || '',
    is_preview: isPreview,
    created_at: place.createdAt,
    updated_at: place.updatedAt,
    averageRating: rating?.averageRating != null ? Number(rating.averageRating.toFixed(2)) : null,
    reviewCount: rating?.reviewCount || 0,
    lastReviewedAt: rating?.lastReviewedAt || null,
  };
}

function toObjectId(value) {
  if (value instanceof ObjectId) return value;
  try {
    return new ObjectId(String(value));
  } catch {
    return null;
  }
}

function profileUpdates(payload) {
  const fields = {
    handle: 'handle',
    display_name: 'displayName',
    bio: 'bio',
    avatar_path: 'avatarPath',
    is_public: 'isPublic',
    show_location: 'showLocation',
    general_location: 'generalLocation',
  };
  return Object.fromEntries(Object.entries(payload || {})
    .filter(([key]) => Object.hasOwn(fields, key))
    .map(([key, value]) => [fields[key], value]));
}

const allowedImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const reviewPolicyViolations = new Set([
  'harassment',
  'spam',
  'privacy',
  'impersonation',
  'misleading_content',
  'conflict_of_interest',
  'irrelevant',
  'other_policy_violation',
]);

function imageMimeType(buffer) {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function ownedUpload(objectPath, userId, bucket) {
  if (typeof objectPath !== 'string' || !objectPath.startsWith('/uploads/')) return null;
  return collections.uploads.findOne({ _id: objectPath, userId, bucket });
}

async function removeStoredFile(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function createAuthToken({ userId, type, email = null, ttlMs, numericCode = false }) {
  const rawToken = numericCode ? String(randomInt(100000, 1000000)) : randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(`${type}:${rawToken}`);
  await collections.authTokens.deleteMany({ userId, type });
  await collections.authTokens.insertOne({
    _id: tokenHash,
    userId,
    type,
    email,
    expiresAt: new Date(Date.now() + ttlMs),
    createdAt: new Date(),
  });
  return rawToken;
}

async function consumeAuthToken(rawToken, type) {
  if (!rawToken) return null;
  const tokenHash = sha256Hex(`${type}:${String(rawToken).trim()}`);
  const record = await collections.authTokens.findOne({ _id: tokenHash, type });
  if (!record) return null;
  await collections.authTokens.deleteOne({ _id: tokenHash });
  if (new Date(record.expiresAt).getTime() <= Date.now()) return null;
  return record;
}

async function sendSignupVerificationEmail({ userId, email, displayName, nextPath = '/' }) {
  const rawToken = await createAuthToken({
    userId,
    type: 'signup',
    email,
    ttlMs: 24 * 60 * 60 * 1000,
  });
  const verifyUrl = `${getAppUrl()}/auth/callback?type=signup&token=${encodeURIComponent(rawToken)}&next=${encodeURIComponent(sanitizeSafeRedirect(nextPath))}`;
  const template = verificationEmailTemplate({ displayName, verifyUrl });
  await sendMail({ to: email, ...template });
}

async function seedMinimumData() {
  if (await collections.guidelines.countDocuments() === 0) {
    await collections.guidelines.insertOne({
      _id: '1',
      body: 'Be honest about your experience.\n\nShare useful, specific and lawful feedback based on your own visit. Critical opinions are welcome. Harassment, threats, spam, impersonation and exposed private information are not.',
      version: 1,
      status: 'published',
      updatedAt: new Date(),
      createdAt: new Date(),
    });
  }

  if (await collections.platformSettings.countDocuments() === 0) {
    await collections.platformSettings.insertMany([
      { _id: 'allow_review_submissions', settingKey: 'allow_review_submissions', settingValue: true, updatedAt: new Date() },
      { _id: 'allow_place_suggestions', settingKey: 'allow_place_suggestions', settingValue: true, updatedAt: new Date() },
      { _id: 'allow_reports', settingKey: 'allow_reports', settingValue: true, updatedAt: new Date() },
      { _id: 'moderation_response_target_hours', settingKey: 'moderation_response_target_hours', settingValue: 48, updatedAt: new Date() },
    ]);
  }

  if (await collections.categories.countDocuments() === 0) {
    await collections.categories.insertMany([
      { slug: 'eat-drink', name: 'Eat & drink', iconKey: 'Utensils', themeKey: 'rose', sortOrder: 1, isActive: true },
      { slug: 'stay', name: 'Stay', iconKey: 'BedDouble', themeKey: 'blue', sortOrder: 2, isActive: true },
      { slug: 'health', name: 'Health', iconKey: 'HeartPulse', themeKey: 'sage', sortOrder: 3, isActive: true },
      { slug: 'learn', name: 'Learn', iconKey: 'GraduationCap', themeKey: 'amber', sortOrder: 4, isActive: true },
      { slug: 'shop', name: 'Shop', iconKey: 'ShoppingBag', themeKey: 'rose', sortOrder: 5, isActive: true },
      { slug: 'explore', name: 'Explore', iconKey: 'Compass', themeKey: 'blue', sortOrder: 6, isActive: true },
      { slug: 'get-around', name: 'Get around', iconKey: 'Bus', themeKey: 'sage', sortOrder: 7, isActive: true },
      { slug: 'more', name: 'More places', iconKey: 'Ellipsis', themeKey: 'amber', sortOrder: 8, isActive: true },
    ].map((item) => ({ ...item, createdAt: new Date() })));
  }

  if (await collections.ratingCriteria.countDocuments() === 0) {
    const eat = await collections.categories.findOne({ slug: 'eat-drink' });
    const stay = await collections.categories.findOne({ slug: 'stay' });
    await collections.ratingCriteria.insertMany([
      { _id: randomUUID(), categoryId: null, slug: 'cleanliness', label: 'Cleanliness', sortOrder: 1, isActive: true, createdAt: new Date() },
      { _id: randomUUID(), categoryId: null, slug: 'service', label: 'Service & welcome', sortOrder: 2, isActive: true, createdAt: new Date() },
      { _id: randomUUID(), categoryId: null, slug: 'value', label: 'Value for money', sortOrder: 3, isActive: true, createdAt: new Date() },
      ...(eat ? [{ _id: randomUUID(), categoryId: normalizeId(eat._id), slug: 'food-quality', label: 'Food & drink quality', sortOrder: 1, isActive: true, createdAt: new Date() }] : []),
      ...(stay ? [{ _id: randomUUID(), categoryId: normalizeId(stay._id), slug: 'comfort', label: 'Comfort & quiet', sortOrder: 1, isActive: true, createdAt: new Date() }] : []),
    ]);
  }

  if (!isProduction && usingMockDb && await collections.users.countDocuments() === 0) {
    const localAdminPassword = process.env.LENS_ADMIN_PASSWORD || '';
    const localModeratorPassword = process.env.LENS_MODERATOR_PASSWORD || '';
    if (localAdminPassword && localModeratorPassword) {
      validateStaffPassword(localAdminPassword, 'LENS_ADMIN_PASSWORD', { minLength: 12 });
      validateStaffPassword(localModeratorPassword, 'LENS_MODERATOR_PASSWORD', { minLength: 12 });
      if (localAdminPassword === localModeratorPassword) {
        throw new Error('LENS_ADMIN_PASSWORD and LENS_MODERATOR_PASSWORD must be unique.');
      }
      await ensureAccount(db, process.env.LENS_ADMIN_EMAIL || 'admin@lens.place', localAdminPassword, 'LENS Administrator', 'administrator', {
        allowPasswordReset: false,
        strictPassword: true,
        minPasswordLength: 12,
      });
      await ensureAccount(db, process.env.LENS_MODERATOR_EMAIL || 'moderator@lens.place', localModeratorPassword, 'LENS Moderator', 'moderator', {
        allowPasswordReset: false,
        strictPassword: true,
        minPasswordLength: 12,
      });
    } else {
      console.warn('[LENS] No staff accounts exist yet. Set strong, unique LENS_ADMIN_PASSWORD and LENS_MODERATOR_PASSWORD and run `npm run seed:mongo` to bootstrap staff access.');
    }
  }

  // Purge legacy test account and any test/gibberish reviews from local store or initial database
  const testUsers = await collections.users.find({
    $or: [
      { email: 'member@lens.place' },
      { email: /^lens-test-/i },
    ],
  }).toArray();
  for (const testUser of testUsers) {
    const testReviews = await collections.reviews.find({ authorId: testUser._id }).toArray();
    for (const review of testReviews) {
      await collections.ratings.deleteMany({ reviewId: review._id });
      await collections.reviewVotes.deleteMany({ reviewId: review._id });
      await collections.reviewMedia.deleteMany({ reviewId: review._id });
      await collections.comments.deleteMany({ reviewId: review._id });
      await collections.reviews.deleteOne({ _id: review._id });
    }
    await collections.roles.deleteMany({ userId: testUser._id });
    await collections.profiles.deleteMany({ _id: testUser._id });
    await collections.saved.deleteMany({ userId: testUser._id });
    await collections.users.deleteOne({ _id: testUser._id });
  }

  const dailyHours = (opensAt, closesAt, closedDays = []) => [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
    weekday,
    is_closed: closedDays.includes(weekday),
    all_day: false,
    opens_at: closedDays.includes(weekday) ? null : opensAt,
    closes_at: closedDays.includes(weekday) ? null : closesAt,
    closes_next_day: false,
  }));

  const subcategoriesByRoot = {
    'eat-drink': [['cafes', 'Cafes'], ['restaurants', 'Restaurants'], ['bakeries', 'Bakeries']],
    stay: [['guest-houses', 'Guest houses'], ['hotels', 'Hotels'], ['apartments', 'Apartments']],
    health: [['clinics', 'Clinics'], ['pharmacies', 'Pharmacies'], ['wellness', 'Wellness']],
    learn: [['schools', 'Schools'], ['universities', 'Universities'], ['training', 'Training']],
    shop: [['markets', 'Markets'], ['fashion', 'Fashion'], ['groceries', 'Groceries']],
    explore: [['parks', 'Parks'], ['galleries', 'Galleries'], ['landmarks', 'Landmarks']],
    'get-around': [['bus', 'Bus'], ['taxi', 'Taxi'], ['bike', 'Bike']],
    more: [['community-centres', 'Community centres'], ['venues', 'Venues'], ['services', 'Services']],
  };
  for (const [rootSlug, subcategoryRows] of Object.entries(subcategoriesByRoot)) {
    const root = await collections.categories.findOne({ slug: rootSlug });
    if (!root) continue;
    for (const [slug, name] of subcategoryRows) {
      await collections.categories.updateOne(
        { slug },
        { $set: { name, parentId: root._id.toHexString(), iconKey: 'Ellipsis', themeKey: root.themeKey, sortOrder: 10, isActive: true }, $setOnInsert: { createdAt: new Date() } },
        { upsert: true },
      );
    }
  }

  const allowPreviewSeed = !isProduction || process.env.LENS_ALLOW_PREVIEW_SEED === 'true';
  if (allowPreviewSeed && (usingMockDb || await collections.places.countDocuments() === 0)) {

    const launchPlaces = [
      {
        rootName: 'Eat & drink', subSlug: 'cafes', name: 'Chez Inzo',
        description: 'A relaxed Kigali garden cafe known for single-origin Rwandan pour-over coffee, light brunch plates, and calm shaded seating.',
        addressLine1: 'KG 7 Avenue', locality: 'Kacyiru', district: 'Gasabo', countryCode: 'RW',
        latitude: -1.9415, longitude: 30.0897,
        coverImageUrl: '/assets/places/chez-inzo.jpg',
        imageAlt: 'Shaded garden terrace with Rwandan pour-over coffee at Chez Inzo',
        priceLevel: 2, features: ['Outdoor seating', 'Wi-Fi', 'Specialty coffee', 'Quiet workspace'],
        operatingStatus: 'open', phone: '+250 788 300 112', websiteUrl: '',
        hours: dailyHours('07:30', '19:30'),
      },
      {
        rootName: 'Eat & drink', subSlug: 'restaurants', name: 'Heaven Restaurant Kigali',
        description: 'Contemporary farm-to-table Rwandan dining set on a landscaped Kiyovu terrace overlooking Kigali’s hillsides.',
        addressLine1: 'KN 29 Street, No. 7', locality: 'Kiyovu', district: 'Nyarugenge', countryCode: 'RW',
        latitude: -1.9547, longitude: 30.0628,
        coverImageUrl: '/assets/places/heaven-restaurant.jpg',
        imageAlt: 'Open-air garden restaurant terrace overlooking Kigali hills at Heaven Restaurant',
        priceLevel: 3, features: ['Hillside terrace', 'Reservations recommended', 'Vegetarian options', 'Cocktail bar'],
        operatingStatus: 'open', phone: '+250 788 486 581', websiteUrl: 'https://heavenrwanda.com',
        hours: dailyHours('07:00', '22:00'),
      },
      {
        rootName: 'Eat & drink', subSlug: 'bakeries', name: 'Brioche & Butter',
        description: 'Neighborhood artisan bakery and cafe serving morning croissants, sourdough loaves, and espresso.',
        addressLine1: 'KN 5 Road', locality: 'Nyarugenge', district: 'Nyarugenge', countryCode: 'RW',
        latitude: -1.9441, longitude: 30.0619,
        coverImageUrl: '/assets/places/brioche-and-butter.jpg',
        imageAlt: 'Sunlit bakery counter with fresh croissants and sourdough loaves at Brioche & Butter',
        priceLevel: 2, features: ['Fresh pastries', 'Takeaway', 'Espresso bar', 'Breakfast'],
        operatingStatus: 'open', phone: '+250 788 305 240', websiteUrl: '',
        hours: dailyHours('07:00', '18:30'),
      },
      {
        rootName: 'Stay', subSlug: 'hotels', name: 'Kigali View Hotel',
        description: 'Comfortable city hotel in central Nyarugenge with practical transport links, terrace dining, and hillside views.',
        addressLine1: 'KN 1 Road', locality: 'Nyarugenge', district: 'Nyarugenge', countryCode: 'RW',
        latitude: -1.9511, longitude: 30.0588,
        coverImageUrl: '/assets/places/kigali-view-hotel.svg',
        imageAlt: 'Illustrated facade of Kigali View Hotel at dusk',
        priceLevel: 2, features: ['Airport shuttle', 'Wi-Fi', 'Breakfast included', 'Parking'],
        operatingStatus: 'open', phone: '+250 788 310 440', websiteUrl: '',
        hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, is_closed: false, all_day: true, opens_at: null, closes_at: null, closes_next_day: false })),
      },
      {
        rootName: 'Health', subSlug: 'clinics', name: 'Kigali Family Clinic',
        description: 'Community primary-care clinic offering routine consultations, preventive screenings, and family health guidance.',
        addressLine1: 'KN 2 Street', locality: 'Nyarugenge', district: 'Nyarugenge', countryCode: 'RW',
        latitude: -1.9536, longitude: 30.0642,
        coverImageUrl: '/assets/places/kigali-family-clinic.svg',
        imageAlt: 'Illustrated courtyard pavilion of Kigali Family Clinic',
        priceLevel: 2, features: ['Walk-ins welcome', 'Wheelchair accessible', 'Primary care', 'Lab services'],
        operatingStatus: 'open', phone: '+250 788 400 218', websiteUrl: '',
        hours: dailyHours('08:00', '18:00', [0]),
      },
      {
        rootName: 'Learn', subSlug: 'training', name: 'Kigali Tech Workshop',
        description: 'Collaborative digital-skills studio offering hands-on short courses, prototyping labs, and evening meetups.',
        addressLine1: 'KN 8 Road', locality: 'Nyarugenge', district: 'Nyarugenge', countryCode: 'RW',
        latitude: -1.9475, longitude: 30.0595,
        coverImageUrl: '/assets/places/kigali-tech-workshop.svg',
        imageAlt: 'Illustrated sunlit studio workspace at Kigali Tech Workshop',
        priceLevel: 1, features: ['Coworking desks', 'High-speed Wi-Fi', 'Evening workshops', 'Beginner friendly'],
        operatingStatus: 'open', phone: '+250 788 512 904', websiteUrl: '',
        hours: dailyHours('08:30', '20:00', [0]),
      },
      {
        rootName: 'Shop', subSlug: 'markets', name: 'Kimironko Market',
        description: 'Kigali’s busiest covered market for fresh Rwandan produce, woven baskets, tailoring, kitenge fabrics, and household goods.',
        addressLine1: 'KG 11 Avenue', locality: 'Kimironko', district: 'Gasabo', countryCode: 'RW',
        latitude: -1.9479, longitude: 30.1257,
        coverImageUrl: '/assets/places/kimironko-market.jpg',
        imageAlt: 'Colorful produce baskets and kitenge fabrics inside Kimironko Market',
        priceLevel: 1, features: ['Fresh produce', 'Handcrafts & textiles', 'Tailors on site', 'Cash & mobile money'],
        operatingStatus: 'open', phone: '', websiteUrl: '',
        hours: dailyHours('06:30', '20:00'),
      },
      {
        rootName: 'Explore', subSlug: 'parks', name: 'Nyandungu Eco Park',
        description: 'Restored urban wetland sanctuary with boardwalks, cycling paths, native botanical gardens, and birdwatching.',
        addressLine1: 'KG 35 Avenue', locality: 'Nyandungu', district: 'Gasabo', countryCode: 'RW',
        latitude: -1.9589, longitude: 30.1355,
        coverImageUrl: '/assets/places/nyandungu-eco-park.jpg',
        imageAlt: 'Timber boardwalk crossing calm wetland ponds at Nyandungu Eco Park',
        priceLevel: 1, features: ['Walking trails', 'Birdwatching', 'Family friendly', 'Bike path'],
        operatingStatus: 'open', phone: '+250 788 308 776', websiteUrl: 'https://nyandungupark.rw',
        hours: dailyHours('06:00', '18:00'),
      },
      {
        rootName: 'Explore', subSlug: 'galleries', name: 'Inema Arts Center',
        description: 'Vibrant contemporary art gallery founded by Rwandan artists, hosting rotating exhibitions, workshops, and live performances.',
        addressLine1: 'KG 563 Street', locality: 'Kacyiru', district: 'Gasabo', countryCode: 'RW',
        latitude: -1.9399, longitude: 30.0884,
        coverImageUrl: '/assets/places/inema-arts-gallery.svg',
        imageAlt: 'Illustrated contemporary gallery wall at Inema Arts Center',
        priceLevel: 1, features: ['Free admission', 'Local art', 'Workshops', 'Sculpture garden'],
        operatingStatus: 'open', phone: '+250 783 086 385', websiteUrl: 'https://inemaartscenter.com',
        hours: dailyHours('08:30', '18:30'),
      },
      {
        rootName: 'Get around', subSlug: 'bus', name: 'Kigali Central Bus Terminal',
        description: 'Primary downtown transit hub connecting city Tap&Go routes with intercity buses across Rwanda.',
        addressLine1: 'KN 1 Street', locality: 'Nyabugogo', district: 'Nyarugenge', countryCode: 'RW',
        latitude: -1.9448, longitude: 30.0574,
        coverImageUrl: '/assets/places/kigali-central-bus-terminal.svg',
        imageAlt: 'Illustrated modern transit canopy at Kigali Central Bus Terminal',
        priceLevel: 1, features: ['City routes', 'Regional coaches', 'Tap&Go cards', 'Luggage assistance'],
        operatingStatus: 'open', phone: '', websiteUrl: '',
        hours: dailyHours('05:00', '22:00'),
      },
      {
        rootName: 'More places', subSlug: 'community-centres', name: 'Kigali Community Library',
        description: 'Welcoming public reading hall and community learning space with books, quiet study tables, and regular cultural events.',
        addressLine1: 'KG 10 Avenue', locality: 'Kacyiru', district: 'Gasabo', countryCode: 'RW',
        latitude: -1.9412, longitude: 30.0851,
        coverImageUrl: '/assets/places/kigali-community-library.svg',
        imageAlt: 'Illustrated sunlit arches and bookshelves at Kigali Community Library',
        priceLevel: 1, features: ['Free reading room', 'Study tables', 'Wi-Fi', 'Community events'],
        operatingStatus: 'open', phone: '+250 788 304 519', websiteUrl: '',
        hours: dailyHours('09:00', '19:00', [0]),
      },
    ];

    const seededAt = new Date();
    for (const item of launchPlaces) {
      const root = await collections.categories.findOne({ name: item.rootName });
      const sub = await collections.categories.findOne({ slug: item.subSlug });
      if (!root) continue;
      const slug = item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const legacySlug = item.name === 'Inema Arts Center' ? 'inema-arts-gallery' : '';
      let existing = await collections.places.findOne({ slug });
      if (!existing && legacySlug) {
        existing = await collections.places.findOne({ slug: legacySlug });
      }
      const placeDoc = {
        slug,
        name: item.name,
        alternateNames: legacySlug ? ['Inema Arts Gallery'] : [],
        categoryId: root._id.toHexString(),
        subcategoryId: sub?._id.toHexString() || null,
        description: item.description,
        websiteUrl: item.websiteUrl || '',
        coverImageUrl: item.coverImageUrl,
        status: 'published',
        verificationStatus: 'unverified',
        dataSource: 'launch_seed',
        features: item.features,
        priceLevel: item.priceLevel,
        operatingStatus: item.operatingStatus,
        openingHoursVerifiedAt: null,
        updatedAt: seededAt,
      };
      let placeIdStr;
      if (existing) {
        placeIdStr = existing._id.toHexString();
        await collections.places.updateOne({ _id: existing._id }, { $set: placeDoc });
      } else {
        const placeId = new ObjectId();
        placeIdStr = placeId.toHexString();
        await collections.places.insertOne({ _id: placeId, ...placeDoc, createdAt: seededAt });
      }

      await collections.addresses.updateOne(
        { placeId: placeIdStr },
        {
          $set: {
            placeId: placeIdStr,
            addressLine1: item.addressLine1,
            locality: item.locality,
            district: item.district,
            region: 'Kigali City',
            countryCode: item.countryCode,
            countryName: 'Rwanda',
            timeZone: 'Africa/Kigali',
            latitude: item.latitude,
            longitude: item.longitude,
          },
        },
        { upsert: true },
      );

      await collections.contacts.deleteMany({ placeId: placeIdStr });
      if (item.phone) {
        await collections.contacts.insertOne({
          _id: `${placeIdStr}-phone`,
          placeId: placeIdStr,
          kind: 'phone',
          value: item.phone,
          isPublic: true,
        });
      }
      if (item.websiteUrl) {
        await collections.contacts.insertOne({
          _id: `${placeIdStr}-website`,
          placeId: placeIdStr,
          kind: 'website',
          value: item.websiteUrl,
          isPublic: true,
        });
      }

      await collections.hours.deleteMany({ placeId: placeIdStr });
      for (const h of item.hours) {
        await collections.hours.insertOne({
          _id: `${placeIdStr}-h-${h.weekday}`,
          placeId: placeIdStr,
          ...h,
        });
      }

      await collections.media.deleteMany({ placeId: placeIdStr, objectPath: { $regex: '^/assets/' } });
      await collections.media.insertOne({
        _id: `${placeIdStr}-cover`,
        placeId: placeIdStr,
        objectPath: item.coverImageUrl,
        sourceUrl: item.coverImageUrl,
        altText: item.imageAlt,
        isCover: true,
        status: 'published',
        createdAt: seededAt,
      });
    }
  }
}

await seedMinimumData();

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/auth/config', (_req, res) => {
  res.json({
    googleOAuthEnabled: isGoogleOAuthConfigured(),
    googleAuthMode: googleAuthMode(),
    emailDeliveryEnabled: isEmailConfigured(),
  });
});

const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many messages sent recently. Please try again shortly.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many authentication attempts. Please wait and try again.' },
});

const strictAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many sensitive account requests. Please wait before trying again.' },
});

app.post('/api/contact', contactLimiter, async (req, res) => {
  const honeypot = String(req.body?.company || req.body?.website || '').trim();
  if (honeypot) {
    return res.status(200).json({ ok: true, id: 'accepted' });
  }
  const name = stripHeaderNewlines(String(req.body?.name || '')).slice(0, 120);
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 254);
  const topic = String(req.body?.topic || 'general').trim().toLowerCase().slice(0, 40);
  const message = String(req.body?.message || '').trim().slice(0, 4000);
  if (name.length < 2) return res.status(400).json({ message: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Please enter a valid email address.' });
  if (message.length < 15) return res.status(400).json({ message: 'Please include at least 15 characters in your message.' });

  const id = randomUUID();
  const safeTopic = ['general', 'safety', 'listing', 'partnership'].includes(topic) ? topic : 'general';
  await collections.contactMessages.insertOne({
    _id: id,
    name,
    email,
    topic: safeTopic,
    message,
    status: 'received',
    createdAt: new Date(),
  });

  let forwarded = false;
  if (isEmailConfigured()) {
    try {
      const destination = 'hellolens.place@gmail.com';
      await sendMail({
        to: destination,
        subject: stripHeaderNewlines(`[LENS Contact · ${safeTopic}] Message from ${name}`),
        text: `From: ${name} <${email}>\nTopic: ${safeTopic}\nReference: ${id}\n\n${message}`,
      });
      forwarded = true;
    } catch (mailError) {
      console.error('[LENS] Contact form email forwarding failed:', mailError);
    }
  }

  return res.status(201).json({ ok: true, id, forwarded });
});

app.get('/api/community', async (_req, res) => {
  const [profiles, publishedReviews, publicCollections] = await Promise.all([
    collections.profiles.find({ isPublic: true }).sort({ createdAt: -1 }).limit(100).toArray(),
    collections.reviews.find({ status: 'published' }).toArray(),
    collections.collections.find({ isPublic: true }).sort({ createdAt: -1 }).limit(12).toArray(),
  ]);
  const staffRoles = await collections.roles.find({ role: { $in: ['staff', 'administrator', 'moderator'] } }).toArray();
  const staffIds = new Set(staffRoles.map((row) => row.userId));
  const reviewCounts = new Map();
  for (const review of publishedReviews) {
    reviewCounts.set(review.authorId, (reviewCounts.get(review.authorId) || 0) + 1);
  }
  const contributors = profiles
    .filter((profile) => !staffIds.has(profile._id) && profile.handle)
    .map((profile) => ({
      id: profile._id,
      handle: profile.handle,
      display_name: profile.displayName || profile.handle,
      bio: profile.bio || '',
      avatar_path: profile.avatarPath || null,
      review_count: reviewCounts.get(profile._id) || 0,
      created_at: profile.createdAt || null,
    }))
    .sort((a, b) => b.review_count - a.review_count);

  const formattedCollections = publicCollections.map((collection) => ({
    id: normalizeId(collection._id),
    name: collection.name,
    description: collection.description || '',
    created_at: collection.createdAt || null,
  }));

  return res.json({ contributors, collections: formattedCollections });
});

function validateReviewQuality(title, body) {
  const cleanTitle = String(title || '').trim();
  const cleanBody = String(body || '').trim();
  if (cleanTitle.length < 5) {
    return 'Give your review a clear title (at least 5 characters).';
  }
  if (cleanBody.length < 40) {
    return 'Share at least 40 characters about your actual experience so your review helps others.';
  }
  const words = cleanBody.split(/\s+/).filter((w) => /[a-zA-Z]{2,}/.test(w));
  if (words.length < 6) {
    return 'Please write a few complete words describing your visit.';
  }
  const hasLowVowelEntropy = (text) => {
    const letters = text.toLowerCase().replace(/[^a-z]/g, '');
    if (letters.length < 10) return false;
    const vowels = (letters.match(/[aeiouy]/g) || []).length;
    return vowels / letters.length < 0.16;
  };
  if (hasLowVowelEntropy(cleanBody) || hasLowVowelEntropy(cleanTitle) || /(.)\1{5,}/.test(cleanBody)) {
    return 'Your review text appears unclear or repetitive. Please describe your real experience in plain language.';
  }
  return null;
}

async function findOrCreateGoogleAccount({ googleSub, email, name = '' }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  let user = await collections.users.findOne({ $or: [{ googleSub }, { email: normalizedEmail }] });
  const confirmedAt = user?.emailConfirmedAt || new Date();
  if (!user) {
    const id = randomUUID();
    await collections.users.insertOne({
      _id: id,
      email: normalizedEmail,
      passwordHash: null,
      googleSub,
      emailConfirmedAt: confirmedAt,
      createdAt: new Date(),
    });
    const baseHandle = (name || normalizedEmail.split('@')[0]).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'member';
    await collections.profiles.insertOne({
      _id: id,
      handle: `${baseHandle}-${randomUUID().slice(0, 6)}`,
      displayName: String(name || normalizedEmail.split('@')[0]).slice(0, 80),
      isPublic: true,
      createdAt: new Date(),
    });
    await collections.roles.insertOne({ userId: id, role: 'registered_user', createdAt: new Date() });
    user = { _id: id, email: normalizedEmail, emailConfirmedAt: confirmedAt };
  } else {
    if (user.googleSub && googleSub && user.googleSub !== googleSub) {
      throw new Error('This email is already linked to a different Google account.');
    }
    const updates = {};
    if (!user.googleSub && googleSub) updates.googleSub = googleSub;
    if (!user.emailConfirmedAt) updates.emailConfirmedAt = confirmedAt;
    if (Object.keys(updates).length) {
      await collections.users.updateOne({ _id: user._id }, { $set: updates });
    }
    if (!await collections.roles.findOne({ userId: user._id })) {
      await collections.roles.insertOne({ userId: user._id, role: 'registered_user', createdAt: new Date() });
    }
  }
  return {
    id: user._id,
    email: user.email || normalizedEmail,
    emailConfirmedAt: user.emailConfirmedAt || confirmedAt,
  };
}

app.post('/api/auth/firebase', authLimiter, async (req, res) => {
  if (!isFirebaseGoogleConfigured()) {
    return res.status(503).json({
      error: 'provider_not_enabled',
      message: 'Google sign-in is not configured on this server.',
    });
  }
  const idToken = req.body?.idToken;
  if (typeof idToken !== 'string' || !idToken.trim() || idToken.length > 8192) {
    return res.status(400).json({
      error: 'invalid_google_token',
      message: 'Provide a valid Google sign-in token.',
    });
  }
  try {
    const verified = await verifyFirebaseIdToken(idToken);
    const account = await findOrCreateGoogleAccount({
      googleSub: verified.sub,
      email: verified.email,
      name: verified.name,
    });
    const sessionToken = jwt.sign({ id: account.id, email: account.email }, jwtSecret, { expiresIn: '7d' });
    res.cookie(SESSION_COOKIE_NAME, sessionToken, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
    return res.json({
      session: {
        access_token: sessionToken,
        user: {
          id: account.id,
          email: account.email,
          email_confirmed_at: account.emailConfirmedAt,
          confirmed_at: account.emailConfirmedAt,
        },
      },
    });
  } catch (error) {
    console.warn('[LENS] Google token verification rejected:', error?.message || 'unknown error');
    return res.status(401).json({
      error: 'invalid_google_token',
      message: 'Google sign-in could not be verified. Please try again.',
    });
  }
});

app.get(['/api/auth/google/url', '/api/auth/url'], (req, res) => {
  if (!hasDirectGoogleOAuth()) {
    return res.status(503).json({
      error: 'provider_not_enabled',
      message: 'Direct Google OAuth is not configured on this server. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
    });
  }
  const returnTo = sanitizeSafeRedirect(req.query.next, '/');
  const { state, nonce, codeChallenge } = createOAuthState(returnTo);
  res.cookie(STATE_COOKIE_NAME, nonce, stateCookieOptions(req, 10 * 60 * 1000));
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID.trim(),
    redirect_uri: getRedirectUri('/auth/callback'),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    access_type: 'online',
    prompt: 'select_account',
  });
  return res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
});

app.get(['/auth/callback', '/auth/callback/'], async (req, res, next) => {
  if (req.query.code === undefined && req.query.state === undefined) {
    return next();
  }
  res.clearCookie(STATE_COOKIE_NAME, stateCookieOptions(req));

  if (req.query.error) {
    return res.status(400).send(renderOAuthCallbackHtml(false, String(req.query.error_description || req.query.error)));
  }

  const entry = consumeOAuthState(String(req.query.state || ''), req.cookies?.[STATE_COOKIE_NAME]);
  if (!entry) {
    return res.status(400).send(renderOAuthCallbackHtml(false, 'Sign-in verification expired or was invalid. Please try again.'));
  }
  if (!hasDirectGoogleOAuth()) {
    return res.status(503).send(renderOAuthCallbackHtml(false, 'Google sign-in is not configured on this server.'));
  }

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(req.query.code || ''),
        client_id: process.env.GOOGLE_CLIENT_ID.trim(),
        client_secret: process.env.GOOGLE_CLIENT_SECRET.trim(),
        redirect_uri: getRedirectUri('/auth/callback'),
        grant_type: 'authorization_code',
        code_verifier: entry.codeVerifier,
      }),
    });
    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || !tokenData.access_token) {
      return res.status(400).send(renderOAuthCallbackHtml(false, tokenData.error_description || 'Google sign-in could not be completed.'));
    }

    const userResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const googleUser = await userResponse.json();
    if (!userResponse.ok || !googleUser?.email) {
      return res.status(400).send(renderOAuthCallbackHtml(false, 'Google did not provide an email address for your account.'));
    }
    if (googleUser.email_verified === false) {
      return res.status(403).send(renderOAuthCallbackHtml(false, 'Verify your email with Google before signing in.'));
    }

    const account = await findOrCreateGoogleAccount({
      googleSub: googleUser.sub,
      email: googleUser.email,
      name: googleUser.name,
    });

    const sessionToken = jwt.sign({ id: account.id, email: account.email }, jwtSecret, { expiresIn: '7d' });
    res.cookie(SESSION_COOKIE_NAME, sessionToken, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
    return res.send(renderOAuthCallbackHtml(true, '', entry.returnTo));
  } catch (error) {
    console.error('[LENS] Google OAuth callback error:', error);
    return res.status(500).send(renderOAuthCallbackHtml(false, 'Google sign-in encountered a server error.'));
  }
});

app.post('/api/auth/signup', authLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const displayName = String(req.body.displayName || '').trim();
  const nextPath = sanitizeSafeRedirect(req.body.next || '/');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
  if (password.length < 12) return res.status(400).json({ message: 'Choose a password with at least 12 characters.' });
  if (await collections.users.findOne({ email })) return res.status(409).json({ error: 'user_already_exists', message: 'An account may already use that email.' });

  const passwordHash = await bcrypt.hash(password, 12);
  const id = randomUUID();
  const smtpReady = isEmailConfigured();
  const autoVerify = !isProduction && (
    process.env.LOCAL_AUTO_VERIFY === 'true'
    || (!smtpReady && usingMockDb && process.env.LOCAL_AUTO_VERIFY !== 'false')
  );
  const confirmedAt = autoVerify ? new Date() : null;

  await collections.users.insertOne({
    _id: id,
    email,
    passwordHash,
    emailConfirmedAt: confirmedAt,
    createdAt: new Date(),
  });
  await collections.profiles.insertOne({
    _id: id,
    handle: `member-${randomUUID().slice(0, 8)}`,
    displayName: displayName || email.split('@')[0],
    isPublic: true,
    createdAt: new Date(),
  });
  await collections.roles.insertOne({ userId: id, role: 'registered_user', createdAt: new Date() });

  if (!confirmedAt && smtpReady) {
    try {
      await sendSignupVerificationEmail({ userId: id, email, displayName, nextPath });
    } catch (mailError) {
      console.error('[LENS] Verification email send failed:', mailError);
      return res.status(503).json({
        error: 'email_delivery_failed',
        message: 'Account was created, but verification email could not be delivered. Check SMTP configuration and try resending.',
      });
    }
  }

  const session = jwt.sign({ id, email }, jwtSecret, { expiresIn: '7d' });
  res.cookie(SESSION_COOKIE_NAME, session, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
  return res.status(201).json({
    session: {
      access_token: session,
      user: {
        id,
        email,
        email_confirmed_at: confirmedAt,
        confirmed_at: confirmedAt,
      },
    },
  });
});

app.post('/api/auth/signin', authLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = await collections.users.findOne({ email });
  if (!user || !user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
    return res.status(401).json({ error: 'invalid_credentials', message: 'That email and password combination was not recognized.' });
  }
  const session = jwt.sign({ id: user._id, email }, jwtSecret, { expiresIn: '7d' });
  res.cookie(SESSION_COOKIE_NAME, session, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
  return res.json({
    session: {
      access_token: session,
      user: { id: user._id, email, email_confirmed_at: user.emailConfirmedAt, confirmed_at: user.emailConfirmedAt },
    },
  });
});

app.get('/api/auth/session', async (req, res) => {
  const authenticatedUser = getUserFromRequest(req);
  if (!authenticatedUser) return res.json({ session: null });
  const user = await collections.users.findOne(
    { _id: authenticatedUser.id },
    { projection: { email: 1, emailConfirmedAt: 1 } },
  );
  if (!user) {
    res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(req));
    return res.json({ session: null });
  }
  const confirmedAt = user.emailConfirmedAt || null;
  return res.json({
    session: {
      access_token: authToken(req),
      user: { id: authenticatedUser.id, email: user.email, email_confirmed_at: confirmedAt, confirmed_at: confirmedAt },
    },
  });
});

app.post('/api/auth/signout', (req, res) => {
  res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(req));
  res.json({ success: true });
});

app.post('/api/auth/resend-verification', strictAuthLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ message: 'Provide an email address.' });
  if (!isEmailConfigured()) {
    return res.status(503).json({
      error: 'email_not_configured',
      message: 'Email delivery is not configured yet. Configure LENS_EMAIL_WEB_APP_URL and LENS_EMAIL_SECRET.',
    });
  }
  const user = await collections.users.findOne({ email });
  if (user && !user.emailConfirmedAt) {
    const profile = await collections.profiles.findOne({ _id: user._id });
    try {
      await sendSignupVerificationEmail({
        userId: user._id,
        email,
        displayName: profile?.displayName || '',
        nextPath: sanitizeSafeRedirect(req.body.next || '/'),
      });
    } catch (mailError) {
      console.error('[LENS] Resend verification failed:', mailError);
      return res.status(503).json({ message: 'Verification email could not be delivered right now.' });
    }
  }
  return res.json({ success: true });
});

app.post('/api/auth/verify-email', strictAuthLimiter, async (req, res) => {
  const rawToken = String(req.body.token || '');
  const type = req.body.type === 'email_change' ? 'email_change' : 'signup';
  const record = await consumeAuthToken(rawToken, type);
  if (!record) {
    return res.status(400).json({ error: 'invalid_token', message: 'This verification link is invalid or has expired.' });
  }
  const user = await collections.users.findOne({ _id: record.userId });
  if (!user) return res.status(404).json({ message: 'Account not found.' });

  const now = new Date();
  const nextEmail = type === 'email_change' && record.email ? record.email : user.email;
  await collections.users.updateOne({ _id: user._id }, { $set: { email: nextEmail, emailConfirmedAt: now } });
  const session = jwt.sign({ id: user._id, email: nextEmail }, jwtSecret, { expiresIn: '7d' });
  res.cookie(SESSION_COOKIE_NAME, session, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
  return res.json({
    session: {
      access_token: session,
      user: { id: user._id, email: nextEmail, email_confirmed_at: now, confirmed_at: now },
    },
  });
});

app.post('/api/auth/password-reset', strictAuthLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
  if (!isEmailConfigured()) {
    return res.status(503).json({
      error: 'email_not_configured',
      message: 'Email delivery is not configured yet. Configure LENS_EMAIL_WEB_APP_URL and LENS_EMAIL_SECRET.',
    });
  }
  const user = await collections.users.findOne({ email });
  if (user) {
    const rawToken = await createAuthToken({
      userId: user._id,
      type: 'recovery',
      email,
      ttlMs: 30 * 60 * 1000,
    });
    const resetUrl = `${getAppUrl()}/auth/callback?type=recovery&token=${encodeURIComponent(rawToken)}&next=${encodeURIComponent('/reset-password')}`;
    try {
      await sendMail({ to: email, ...passwordResetEmailTemplate({ resetUrl }) });
    } catch (mailError) {
      console.error('[LENS] Password reset email failed:', mailError);
      return res.status(503).json({ message: 'Recovery email could not be sent. Please check your SMTP settings.' });
    }
  }
  return res.json({ success: true });
});

app.post('/api/auth/verify-recovery', strictAuthLimiter, async (req, res) => {
  const record = await consumeAuthToken(req.body.token, 'recovery');
  if (!record) {
    return res.status(400).json({ error: 'invalid_token', message: 'This password recovery link is invalid or has expired.' });
  }
  const user = await collections.users.findOne({ _id: record.userId });
  if (!user) return res.status(404).json({ message: 'Account not found.' });
  const recoveryToken = jwt.sign({ id: user._id, email: user.email, recovery: true }, jwtSecret, { expiresIn: '30m' });
  res.cookie(SESSION_COOKIE_NAME, recoveryToken, sessionCookieOptions(req, 30 * 60 * 1000));
  return res.json({
    session: {
      access_token: recoveryToken,
      user: {
        id: user._id,
        email: user.email,
        email_confirmed_at: user.emailConfirmedAt || null,
        confirmed_at: user.emailConfirmedAt || null,
      },
    },
  });
});

app.post('/api/auth/reauthenticate', strictAuthLimiter, requireAuth, async (req, res) => {
  if (!isEmailConfigured()) {
    return res.status(503).json({
      error: 'email_not_configured',
      message: 'Email delivery is required to send your one-time security code. Configure LENS_EMAIL_WEB_APP_URL and LENS_EMAIL_SECRET.',
    });
  }
  const user = await collections.users.findOne({ _id: req.authUser.id });
  if (!user) return res.status(404).json({ message: 'Account not found.' });
  const code = await createAuthToken({
    userId: user._id,
    type: 'reauth',
    email: user.email,
    ttlMs: 10 * 60 * 1000,
    numericCode: true,
  });
  try {
    await sendMail({ to: user.email, ...reauthCodeEmailTemplate({ code }) });
  } catch (mailError) {
    console.error('[LENS] Reauthentication email failed:', mailError);
    return res.status(503).json({ message: 'Security code email could not be sent.' });
  }
  return res.json({ success: true });
});

app.post('/api/auth/update-password', strictAuthLimiter, requireAuth, async (req, res) => {
  const password = String(req.body.password || '');
  if (password.length < 12) return res.status(400).json({ message: 'Choose a password with at least 12 characters.' });

  const user = await collections.users.findOne({ _id: req.authUser.id });
  if (!user) return res.status(404).json({ message: 'Account not found.' });

  if (!req.authUser.recovery) {
    const nonce = String(req.body.nonce || '').trim();
    const record = await consumeAuthToken(nonce, 'reauth');
    if (!record || record.userId !== user._id) {
      return res.status(403).json({ message: 'Enter a valid one-time security code from your email.' });
    }
  }
  if (user.passwordHash && await bcrypt.compare(password, user.passwordHash)) {
    return res.status(400).json({ message: 'Your old password cannot be reused.' });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  await collections.users.updateOne({ _id: user._id }, { $set: { passwordHash, passwordUpdatedAt: new Date() } });
  const sessionToken = jwt.sign({ id: user._id, email: user.email }, jwtSecret, { expiresIn: '7d' });
  res.cookie(SESSION_COOKIE_NAME, sessionToken, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
  return res.json({ success: true });
});

app.post('/api/auth/update-email', strictAuthLimiter, requireAuth, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
  if (await collections.users.findOne({ email, _id: { $ne: req.authUser.id } })) {
    return res.status(409).json({ message: 'An account already uses that email.' });
  }

  if (isEmailConfigured()) {
    const rawToken = await createAuthToken({
      userId: req.authUser.id,
      type: 'email_change',
      email,
      ttlMs: 24 * 60 * 60 * 1000,
    });
    const verifyUrl = `${getAppUrl()}/auth/callback?type=email_change&token=${encodeURIComponent(rawToken)}&next=${encodeURIComponent('/settings')}`;
    try {
      await sendMail({ to: email, ...verificationEmailTemplate({ displayName: '', verifyUrl }) });
    } catch (mailError) {
      console.error('[LENS] Email change verification failed:', mailError);
      return res.status(503).json({ message: 'Confirmation email could not be sent to the new address.' });
    }
    return res.json({ success: true, pendingVerification: true });
  }

  if (!isProduction && (process.env.LOCAL_AUTO_VERIFY === 'true' || usingMockDb)) {
    await collections.users.updateOne({ _id: req.authUser.id }, { $set: { email, emailConfirmedAt: new Date() } });
    const sessionToken = jwt.sign({ id: req.authUser.id, email }, jwtSecret, { expiresIn: '7d' });
    res.cookie(SESSION_COOKIE_NAME, sessionToken, sessionCookieOptions(req, 7 * 24 * 60 * 60 * 1000));
    return res.json({ success: true, pendingVerification: false });
  }

  return res.status(503).json({
    error: 'email_not_configured',
    message: 'SMTP email delivery is required before changing account email addresses.',
  });
});

app.post('/api/account/delete', strictAuthLimiter, requireAuth, async (req, res) => {
  if (req.body?.confirmation !== 'DELETE MY ACCOUNT') {
    return res.status(400).json({ message: 'Type DELETE MY ACCOUNT exactly to confirm.' });
  }
  const issuedAt = Number(req.authUser.iat || 0);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!issuedAt || issuedAt > nowSeconds + 60 || nowSeconds - issuedAt > 600) {
    return res.status(401).json({
      error: 'recent_authentication_required',
      message: 'Please sign in again before permanently deleting your account.',
    });
  }
  const userId = req.authUser.id;
  await collections.audit.insertOne({
    _id: randomUUID(),
    actorId: userId,
    action: 'account_deletion_requested',
    entityType: 'users',
    entityId: userId,
    reason: 'Authenticated self-service account deletion',
    createdAt: new Date(),
  });
  const userUploads = await collections.uploads.find({ userId }).toArray();
  for (const upload of userUploads) {
    await deleteStoredObject(upload.fileName);

    const safePath = path.resolve(uploadDir, path.basename(String(upload.fileName || '')));
    if (safePath.startsWith(uploadDir + path.sep)) {
      await removeStoredFile(safePath);
    }
  }
  await collections.uploads.deleteMany({ userId });
  await collections.reviewMedia.deleteMany({ uploadedBy: userId });
  await collections.suggestionMedia.deleteMany({ uploadedBy: userId });
  await collections.submissions.deleteMany({ requesterId: userId });
await collections.correctionRequests.deleteMany({ requesterId: userId });
await collections.places.updateMany(
  { createdBy: userId },
  { $set: { createdBy: null } },
);

await collections.moderationActions.updateMany(
  { subjectUserId: userId },
  { $set: { subjectUserId: null } },
);
  await collections.profiles.deleteOne({ _id: userId });
  await collections.profileLocations.deleteMany({ userId });
  await collections.profileFollows.deleteMany({ $or: [{ followerId: userId }, { followedId: userId }] });
  await collections.userAchievements.deleteMany({ userId });
  await collections.contributionEvents.deleteMany({ userId });
  await collections.moderationAppeals.deleteMany({ appellantId: userId });
  await collections.saved.deleteMany({ userId });
  await collections.collections.deleteMany({ userId });
  await collections.collectionItems.deleteMany({ userId });
  await collections.notificationPreferences.deleteMany({ userId });
  await collections.notifications.deleteMany({ userId });
  await collections.comments.updateMany({ authorId: userId }, { $set: { authorId: null } });
  await collections.reviews.updateMany({ authorId: userId }, { $set: { authorId: null, profileDetachedAt: new Date() } });
  await collections.reviewVotes.deleteMany({ userId });
  await collections.reports.deleteMany({ reporterId: userId });
  await collections.authTokens.deleteMany({ userId });
  await collections.roles.deleteMany({ userId });
  await collections.users.deleteOne({ _id: userId });
  res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(req));
  res.json({ success: true });
});

app.get('/api/categories', async (_req, res) => {
  const rows = await collections.categories.find({ isActive: true }).sort({ sortOrder: 1 }).toArray();
  res.json(rows.map((row) => ({
    id: row._id.toHexString(),
    parent_id: row.parentId || null,
    slug: row.slug,
    name: row.name,
    icon_key: row.iconKey,
    theme_key: row.themeKey,
  })));
});

app.get('/api/places', async (req, res) => {
  const user = getUserFromRequest(req);
  const role = user ? await roleForUser(user.id) : null;
  const canViewNonPublic = ['moderator', 'administrator'].includes(role);
  const requestedStatus = String(req.query.status || 'published');
  const status = canViewNonPublic && ['draft', 'published', 'suspended', 'archived'].includes(requestedStatus)
    ? requestedStatus
    : 'published';
  const limit = Math.min(200, Math.max(1, Number.isFinite(Number(req.query.limit)) ? Math.floor(Number(req.query.limit)) : 200));
  const rows = await collections.places.find({ status }).limit(limit).toArray();
  const normalized = await Promise.all(rows.map(publicPlace));
  res.json(normalized);
});

app.get('/api/places/:id', async (req, res) => {
  const id = toObjectId(req.params.id);
  const place = id
    ? await collections.places.findOne({ _id: id, status: 'published' })
    : await collections.places.findOne({ slug: req.params.id, status: 'published' });
  if (!place) return res.status(404).json({ message: 'Place not found.' });
  res.json(await publicPlace(place));
});

app.post('/api/search', async (req, res) => {
  const query = String(req.body.query || '').trim();
  const page = Math.max(0, Number.isFinite(Number(req.body.page)) ? Math.floor(Number(req.body.page)) : 0);
  const pageSize = Math.min(50, Math.max(1, Number.isFinite(Number(req.body.pageSize)) ? Math.floor(Number(req.body.pageSize)) : 12));
  const category = req.body.filters?.category;
  const location = req.body.filters?.location;
  const filter = { status: 'published' };
  if (category) {
    const categoryDoc = await collections.categories.findOne({ $or: [{ slug: category }, { name: category }] });
    if (categoryDoc) filter.categoryId = categoryDoc._id.toHexString();
  }
  let rows = await collections.places.find(filter).limit(500).toArray();
  if (query) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matched = [];
    for (const place of rows) {
      const placeId = place._id.toHexString();
      const [address, categoryDoc, subcategoryDoc, contacts, openingHours, reviews] = await Promise.all([
        collections.addresses.findOne({ placeId }),
        place.categoryId ? collections.categories.findOne({ _id: toObjectId(place.categoryId) || place.categoryId }) : null,
        place.subcategoryId ? collections.categories.findOne({ _id: toObjectId(place.subcategoryId) || place.subcategoryId }) : null,
        collections.contacts.find({ placeId, isPublic: true }).toArray(),
        collections.hours.find({ placeId }).toArray(),
        collections.reviews.find({ placeId, status: 'published' }).toArray(),
      ]);
      const comments = reviews.length
        ? await collections.comments.find({ status: 'published', reviewId: { $in: reviews.map((item) => item._id) } }).toArray()
        : [];
      const searchableValues = [
        JSON.stringify(place), place.name, place.description, ...(place.alternateNames || []), ...(place.features || []),
        place.operatingStatus, place.verificationStatus, place.priceLevel,
        categoryDoc?.name, categoryDoc?.slug, subcategoryDoc?.name, subcategoryDoc?.slug,
        address?.addressLine1, address?.addressLine2, address?.neighbourhood, address?.locality,
        address?.district, address?.region, address?.countryCode, address?.countryName,
        ...contacts.flatMap((item) => [item.kind, item.value]),
        ...openingHours.flatMap((item) => [item.weekday, item.opensAt, item.closesAt, item.isClosed ? 'closed' : 'open', item.allDay ? 'all day' : '']),
        ...reviews.flatMap((item) => [item.title, item.body]),
        ...comments.map((item) => item.body),
      ];
      const searchableText = searchableValues.filter((value) => value !== null && value !== undefined).join(' ').toLowerCase();
      // AND semantics: every query word must match some indexed place detail or published review text.
      if (terms.every((term) => searchableText.includes(term))) matched.push(place);
    }
    rows = matched;
  }
  if (location) {
    rows = rows.filter((place) => JSON.stringify(place).toLowerCase().includes(location.toLowerCase()));
  }
  rows.sort((a, b) => {
    if (!query) return a.name.localeCompare(b.name);
    const aName = a.name.toLowerCase() === query.toLowerCase() ? 3 :
      a.name.toLowerCase().startsWith(query.toLowerCase()) ? 2 :
        a.name.toLowerCase().includes(query.toLowerCase()) ? 1 : 0;
    const bName = b.name.toLowerCase() === query.toLowerCase() ? 3 :
      b.name.toLowerCase().startsWith(query.toLowerCase()) ? 2 :
        b.name.toLowerCase().includes(query.toLowerCase()) ? 1 : 0;
    return bName - aName || a.name.localeCompare(b.name);
  });
  const totalCount = rows.length;
  const slice = rows.slice(page * pageSize, (page + 1) * pageSize);
  res.json({ places: await Promise.all(slice.map(publicPlace)), totalCount });
});

app.get('/api/suggestions', async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (query.length < 2) return res.json([]);
  const safePattern = escapeRegex(query);
  const rows = await collections.places.find({
    status: 'published',
    $or: [
      { name: { $regex: safePattern, $options: 'i' } },
      { alternateNames: { $elemMatch: { $regex: safePattern, $options: 'i' } } },
    ],
  }).limit(6).toArray();
  res.json(await Promise.all(rows.map(publicPlace)));
});

app.post('/api/place-submissions', requireAuth, async (req, res) => {
  const role = await roleForUser(req.authUser.id);
  if (['staff', 'moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Platform staff must use the internal place-management workflow.' });
  const placeData = req.body.placeData || req.body.place_data || {};
  const reviewData = req.body.reviewData || req.body.review_data || null;
  const name = String(placeData.name || '').trim();
  if (name.length < 2) return res.status(400).json({ message: 'Enter a place name.' });
  const countryCode = String(placeData.country_code || 'RW').trim().toUpperCase();
  const locality = String(placeData.locality || '').trim();
  const categoryId = placeData.category_id || null;
  const duplicateKey = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${countryCode}:${locality.toLowerCase()}`;
  const existingPending = await collections.submissions.findOne({ duplicateKey, status: 'pending' });
  if (existingPending) return res.status(409).json({ error: 'possible_duplicate_place', message: 'This place is already waiting for moderation.' });
  const suggestion = {
    requesterId: req.authUser.id,
    candidateName: name,
    categoryId,
    subcategoryId: placeData.subcategory_id || null,
    description: String(placeData.description || '').slice(0, 5000),
    addressLine1: placeData.address_line1 || null,
    locality: locality || null,
    district: placeData.district || null,
    region: placeData.region || null,
    countryCode,
    countryName: placeData.country_name || null,
    timeZone: placeData.time_zone || (countryCode === 'RW' ? 'Africa/Kigali' : null),
    latitude: placeData.latitude ? Number(placeData.latitude) : null,
    longitude: placeData.longitude ? Number(placeData.longitude) : null,
    websiteUrl: placeData.website_url || null,
    phone: placeData.phone || null,
    email: placeData.email || null,
    evidenceUrl: placeData.evidence_url || null,
    alternateNames: placeData.alternate_names || [],
    reviewTitle: reviewData?.title || null,
    reviewBody: reviewData?.body || null,
    reviewRating: reviewData?.rating ? Number(reviewData.rating) : null,
    reviewVisitDate: reviewData?.visit_date || null,
    reviewVisitPeriod: reviewData?.visit_period || null,
    reviewCriteria: reviewData?.criteria || {},
    status: 'pending',
    duplicateKey,
    createdAt: new Date(),
  };
  const result = await collections.submissions.insertOne(suggestion);
  await collections.audit.insertOne({
    actorId: req.authUser.id,
    action: 'place_suggestion_submitted',
    entityType: 'place_suggestions',
    entityId: result.insertedId.toHexString(),
    reason: 'Community place contribution',
    createdAt: new Date(),
  });
  res.status(201).json({ id: result.insertedId.toHexString() });
});

app.post('/api/staff/places', requireAuth, requireRole('staff', 'administrator', 'moderator'), async (req, res) => {
  const payload = req.body?.place || {};
  const name = String(payload.name || '').trim().slice(0, 160);
  const description = String(payload.description || '').trim().slice(0, 5000);
  const categoryId = String(payload.category_id || '').trim();
  const locality = String(payload.locality || '').trim().slice(0, 120);
  const district = String(payload.district || '').trim().slice(0, 120);
  const region = String(payload.region || '').trim().slice(0, 120);
  const countryCode = String(payload.country_code || 'RW').trim().toUpperCase();
  const websiteUrl = sanitizeExternalUrl(payload.website_url || '');
  const phone = String(payload.phone || '').trim().slice(0, 100);
  const email = String(payload.email || '').trim().slice(0, 254);
  const priceLevel = payload.price_level === '' || payload.price_level == null ? null : Number(payload.price_level);
  const operatingStatus = ['open', 'temporarily_closed', 'permanently_closed', 'unknown'].includes(payload.operating_status) ? payload.operating_status : 'unknown';
  if (name.length < 2) return res.status(400).json({ message: 'Enter a place name with at least 2 characters.' });
  if (!locality && !district) return res.status(400).json({ message: 'Enter at least a locality or district.' });
  if (!/^[A-Z]{2}$/.test(countryCode)) return res.status(400).json({ message: 'Enter a valid two-letter country code.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Enter a valid public email address.' });
  if (priceLevel !== null && (!Number.isInteger(priceLevel) || priceLevel < 1 || priceLevel > 4)) return res.status(400).json({ message: 'Choose a valid price level.' });
  if (categoryId && !await collections.categories.findOne({ _id: toObjectId(categoryId) || categoryId, isActive: true })) {
    return res.status(400).json({ message: 'Choose an active place category.' });
  }
  const duplicate = await collections.places.findOne({
    status: 'published',
    name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' },
  });
  if (duplicate) return res.status(409).json({ message: 'A published place with this name already exists. Check the directory before adding it.' });


  let initialPhoto = null;

  if (payload.initial_photo !== undefined && payload.initial_photo !== null) {
    const objectPath = String(payload.initial_photo.object_path || '');
    const altText = String(payload.initial_photo.alt_text || '').trim().slice(0, 240);

    if (!objectPath.startsWith('/uploads/') || objectPath.includes('..')) {
      return res.status(400).json({ message: 'Invalid initial photo upload.' });
    }

    if (altText.length < 4) {
      return res.status(400).json({ message: 'Add a photo description of at least 4 characters.' });
    }

    const upload = await collections.uploads.findOne({
      _id: objectPath,
      userId: req.authUser.id,
      bucket: 'place-media',
    });

    if (!upload) {
      return res.status(400).json({ message: 'The initial photo upload could not be verified.' });
    }

    initialPhoto = { objectPath, altText, upload };
  }

  const now = new Date();
  const placeObjectId = new ObjectId();
  const placeId = placeObjectId.toHexString();
  const slugBase = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120) || 'place';
  const slug = `${slugBase}-${placeId.slice(0, 8)}`;

  const initialPhotoMediaId = initialPhoto ? randomUUID() : null;
  let session;

  try {
    session = usingMockDb ? db.startSession() : mongoClient?.startSession();

    if (!session) {
      return res.status(503).json({
        message: 'Place creation is temporarily unavailable. Please try again.',
      });
    }

    await session.withTransaction(async () => {
      await collections.places.insertOne({
        _id: placeObjectId,
        slug,
        name,
        alternateNames: Array.isArray(payload.alternate_names) ? payload.alternate_names.map((item) => String(item).trim().slice(0, 120)).filter(Boolean).slice(0, 20) : [],
        categoryId: categoryId || null,
        subcategoryId: payload.subcategory_id || null,
        description,
        websiteUrl: websiteUrl || '',
        coverImageUrl: initialPhoto?.objectPath || '',
        status: 'published',
        createdBy: req.authUser.id,
        publishedBy: req.authUser.id,
        verificationStatus: 'unverified',
        dataSource: 'staff_created',
        features: Array.isArray(payload.features) ? payload.features.map((item) => String(item).trim().slice(0, 80)).filter(Boolean).slice(0, 40) : [],
        priceLevel,
        operatingStatus,
        createdAt: now,
        updatedAt: now,
      }, { session });

      await collections.addresses.insertOne({
        placeId,
        addressLine1: String(payload.address_line1 || locality || district).trim().slice(0, 240),
        locality,
        district,
        region,
        countryCode,
        countryName: String(payload.country_name || (countryCode === 'RW' ? 'Rwanda' : '')).trim().slice(0, 100),
        timeZone: String(payload.time_zone || (countryCode === 'RW' ? 'Africa/Kigali' : '')).trim() || null,
        latitude: Number.isFinite(Number(payload.latitude)) && payload.latitude !== '' ? Number(payload.latitude) : null,
        longitude: Number.isFinite(Number(payload.longitude)) && payload.longitude !== '' ? Number(payload.longitude) : null,
      }, { session });

      if (initialPhoto) {
        await collections.media.insertOne({
          _id: initialPhotoMediaId,
          placeId,
          objectPath: initialPhoto.objectPath,
          altText: initialPhoto.altText,
          mimeType: initialPhoto.upload.mimeType,
          status: 'published',
          isCover: true,
          createdBy: req.authUser.id,
          createdAt: now,
        }, { session });
      }

      const publicContacts = [
        ...(phone ? [{ placeId, kind: 'phone', value: phone, isPublic: true }] : []),
        ...(email ? [{ placeId, kind: 'email', value: email, isPublic: true }] : []),
        ...(websiteUrl ? [{ placeId, kind: 'website', value: websiteUrl, isPublic: true }] : []),
      ];

      if (publicContacts.length) {
        await collections.contacts.insertMany(publicContacts, { session });
      }

      await collections.audit.insertOne({
        actorId: req.authUser.id,
        action: 'staff_place_created_and_published',
        entityType: 'places',
        entityId: placeId,
        reason: 'Created through staff place-management workflow',
        createdAt: now,
      }, { session });
    });

    return res.status(201).json({ id: placeId, slug, status: 'published' });
  } catch (error) {
    console.error('[LENS] Atomic staff place creation failed:', error?.message);
    return res.status(500).json({
      message: 'The place could not be created. No changes were saved. Please try again.',
    });
  } finally {
    try {
      await session?.endSession();
    } catch (endError) {
      console.error('[LENS] Could not end place-creation database session:', endError?.message);
    }
  }
});

app.delete('/api/admin/places/:id/photos/:photoId', requireAuth, requireRole('administrator'), async (req, res) => {
  const placeObjectId = toObjectId(req.params.id);
  const place = placeObjectId ? await collections.places.findOne({ _id: placeObjectId }) : null;
  if (!place) return res.status(404).json({ message: 'Place not found.' });
  const photo = await collections.media.findOne({ _id: req.params.photoId, placeId: place._id.toHexString() });
  if (!photo) return res.status(404).json({ message: 'Place photo not found.' });
  const stillReferenced = await collections.media.countDocuments({ objectPath: photo.objectPath, _id: { $ne: photo._id } });
  if (!stillReferenced && typeof photo.objectPath === 'string' && photo.objectPath.startsWith('/uploads/')) {
    const upload = await collections.uploads.findOne({ _id: photo.objectPath });
    if (upload?.fileName) {
      try {
        await deleteStoredObject(upload.fileName);
      } catch (error) {
        console.error('[LENS] Could not remove place photo from object storage:', error?.message);
        return res.status(502).json({ message: 'The photo could not be removed from storage. The listing was left unchanged.' });
      }
      await collections.uploads.deleteOne({ _id: photo.objectPath });
    }
  }
  await collections.media.deleteOne({ _id: photo._id });
  if (photo.isCover) {
    const nextPhoto = await collections.media.find({ placeId: place._id.toHexString(), status: 'published' }).sort({ createdAt: -1 }).limit(1).toArray();
    if (nextPhoto[0]) await collections.media.updateOne({ _id: nextPhoto[0]._id }, { $set: { isCover: true } });
    await collections.places.updateOne({ _id: place._id }, { $set: { coverImageUrl: nextPhoto[0]?.objectPath || '', updatedAt: new Date() } });
  }
  await collections.audit.insertOne({ actorId: req.authUser.id, action: 'admin_place_photo_removed', entityType: 'places', entityId: place._id.toHexString(), reason: 'Removed place photo through administration', createdAt: new Date() });
  res.json({ removed: true });
});

app.post('/api/staff/places/:id/photos', requireAuth, requireRole('administrator'), async (req, res) => {
  const placeObjectId = toObjectId(req.params.id);
  const place = placeObjectId ? await collections.places.findOne({ _id: placeObjectId }) : null;
  if (!place) return res.status(404).json({ message: 'Place not found.' });
  const objectPath = String(req.body?.object_path || '');
  const upload = objectPath.startsWith('/uploads/')
    ? await collections.uploads.findOne({ _id: objectPath, userId: req.authUser.id, bucket: 'place-media' })
    : null;
  if (!upload) return res.status(400).json({ message: 'Upload a place photo before attaching it.' });
  const altText = String(req.body?.alt_text || '').trim().slice(0, 240);
  if (altText.length < 4) return res.status(400).json({ message: 'Add a short, descriptive photo caption.' });
  const now = new Date();
  const isCover = req.body?.is_cover !== false;
  if (isCover) await collections.media.updateMany({ placeId: place._id.toHexString(), status: 'published' }, { $set: { isCover: false } });
  const mediaId = randomUUID();
  await collections.media.insertOne({
    _id: mediaId,
    placeId: place._id.toHexString(),
    objectPath,
    altText,
    mimeType: upload.mimeType,
    status: 'published',
    isCover,
    createdBy: req.authUser.id,
    createdAt: now,
  });
  if (isCover) await collections.places.updateOne({ _id: place._id }, { $set: { coverImageUrl: objectPath, updatedAt: now } });
  await collections.audit.insertOne({
    actorId: req.authUser.id,
    action: 'staff_place_photo_published',
    entityType: 'places',
    entityId: place._id.toHexString(),
    reason: `Published place photo${isCover ? ' as cover' : ''}`,
    createdAt: now,
  });
  res.status(201).json({ id: mediaId, object_path: objectPath, is_cover: isCover });
});

app.post('/api/reviews', requireAuth, async (req, res) => {
  const role = await roleForUser(req.authUser.id);
  if (['staff', 'moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Platform staff cannot submit public reviews.' });
  const placeId = String(req.body.placeId || req.body.target_place_id || '');
  const placeObjectId = toObjectId(placeId);
  if (!placeObjectId || !await collections.places.findOne({ _id: placeObjectId, status: 'published' })) {
    return res.status(404).json({ message: 'Published place not found.' });
  }
  const title = String(req.body.reviewTitle || req.body.review_title || '').trim().slice(0, 160);
  const body = String(req.body.reviewBody || req.body.review_body || '').trim().slice(0, 5000);
  const rating = Number(req.body.experienceRating || req.body.experience_rating);
  const qualityError = validateReviewQuality(title, body);
  if (qualityError) return res.status(400).json({ message: qualityError });
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ message: 'Select a whole-number rating from 1 to 5.' });
  }
  const existing = await collections.reviews.findOne({ placeId, authorId: req.authUser.id });
  if (existing) return res.status(409).json({ message: 'You have already submitted a review for this place.' });
  const reviewId = randomUUID();
  await collections.reviews.insertOne({
    _id: reviewId,
    placeId,
    authorId: req.authUser.id,
    title,
    body,
    overallRating: rating,
    visitDate: req.body.dateVisited || req.body.date_visited || null,
    visitPeriod: req.body.reviewVisitPeriod || req.body.review_visit_period || null,
    status: 'pending',
    helpfulCount: 0,
    dislikeCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  res.status(201).json({ id: reviewId });
});

app.post('/api/reports', requireAuth, async (req, res) => {
  const reason = String(req.body?.reason || '').trim().slice(0, 80);
  if (!reason) return res.status(400).json({ message: 'Select a report reason.' });
  const evidenceUrl = req.body?.evidenceUrl ? sanitizeExternalUrl(req.body.evidenceUrl) : null;
  if (req.body?.evidenceUrl && !evidenceUrl) {
    return res.status(400).json({ message: 'Evidence URL must use http or https.' });
  }
  const reportId = randomUUID();
  const createdAt = new Date();
  await collections.reports.insertOne({
    _id: reportId,
    reporterId: req.authUser.id,
    reviewId: req.body.reviewId ? String(req.body.reviewId) : null,
    placeId: req.body.placeId ? String(req.body.placeId) : null,
    commentId: req.body.commentId ? String(req.body.commentId) : null,
    reason,
    details: String(req.body.details || '').trim().slice(0, 2000),
    evidenceUrl,
    status: 'open',
    createdAt,
  });
  await collections.moderationCases.insertOne({
    _id: randomUUID(),
    reportId,
    status: 'open',
    resolution: null,
    createdAt,
    updatedAt: createdAt,
  });
  res.status(201).json({ id: reportId });
});

app.get('/api/admin/submissions', requireAuth, requireRole('administrator', 'moderator'), async (_req, res) => {
  const rows = await collections.submissions.find({ status: 'pending' }).sort({ createdAt: 1 }).toArray();
  res.json(rows.map((row) => ({
    id: row._id?.toHexString?.() || row._id,
    candidate_name: row.candidateName,
    description: row.description,
    address_line1: row.addressLine1,
    locality: row.locality,
    country_code: row.countryCode,
    country_name: row.countryName,
    review_title: row.reviewTitle,
    review_body: row.reviewBody,
    review_rating: row.reviewRating,
    status: row.status,
    created_at: row.createdAt,
  })));
});

app.post('/api/admin/submissions/:id/approve', requireAuth, requireRole('administrator', 'moderator'), async (req, res) => {
  const id = toObjectId(req.params.id);
  if (!id) return res.status(404).json({ message: 'Submission not found.' });
  const suggestion = await collections.submissions.findOne({ _id: id, status: 'pending' });
  if (!suggestion) return res.status(404).json({ message: 'Pending submission not found.' });
  const placeObjectId = new ObjectId();
  const placeId = placeObjectId.toHexString();
  const slug = `${suggestion.candidateName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 130) || 'place'}-${placeId.slice(0, 8)}`;
  await collections.places.insertOne({
    _id: placeObjectId,
    slug,
    name: suggestion.candidateName,
    alternateNames: suggestion.alternateNames || [],
    categoryId: suggestion.categoryId,
    subcategoryId: suggestion.subcategoryId || null,
    description: suggestion.description || '',
    websiteUrl: suggestion.websiteUrl || '',
    status: 'published',
    createdBy: suggestion.requesterId,
    publishedBy: req.authUser.id,
    verificationStatus: 'unverified',
    dataSource: 'community_suggestion',
    features: [],
    operatingStatus: 'unknown',
    createdAt: suggestion.createdAt,
    updatedAt: new Date(),
  });
  await collections.addresses.insertOne({
    placeId,
    addressLine1: suggestion.addressLine1 || suggestion.locality || suggestion.candidateName,
    locality: suggestion.locality || '',
    district: suggestion.district || '',
    region: suggestion.region || '',
    countryCode: suggestion.countryCode,
    countryName: suggestion.countryName || '',
    timeZone: suggestion.timeZone || (suggestion.countryCode === 'RW' ? 'Africa/Kigali' : null),
    latitude: suggestion.latitude ?? null,
    longitude: suggestion.longitude ?? null,
  });
  let reviewId = null;
  if (suggestion.reviewTitle) {
    reviewId = randomUUID();
    await collections.reviews.insertOne({
      _id: reviewId,
      placeId,
      authorId: suggestion.requesterId,
      title: suggestion.reviewTitle,
      body: suggestion.reviewBody,
      overallRating: suggestion.reviewRating,
      visitDate: suggestion.reviewVisitDate || null,
      visitPeriod: suggestion.reviewVisitPeriod || null,
      status: 'pending',
      helpfulCount: 0,
      dislikeCount: 0,
      originSuggestionId: suggestion._id.toHexString(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  await collections.submissions.updateOne({ _id: id }, {
    $set: {
      status: 'accepted',
      createdPlaceId: placeId,
      linkedReviewId: reviewId,
      reviewedBy: req.authUser.id,
      reviewedAt: new Date(),
    },
  });
  await collections.audit.insertOne({
    actorId: req.authUser.id,
    action: 'place_suggestion_accepted',
    entityType: 'place_suggestions',
    entityId: id.toHexString(),
    reason: 'Approved through Mongo moderation workflow',
    createdAt: new Date(),
  });
  await createNotification({
    userId: suggestion.requesterId,
    actorId: req.authUser.id,
    kind: 'place_update',
    title: 'Your place submission is published',
    body: `${suggestion.candidateName} is now live on LENS.`,
    targetPath: `/places/${slug}`,
    relatedId: id.toHexString(),
    emailPrefKey: 'email_place_updates',
    emailCtaLabel: 'View place',
  });
  res.json({ placeId, reviewId, status: 'accepted' });
});

app.post('/api/admin/submissions/:id/reject', requireAuth, requireRole('administrator', 'moderator'), async (req, res) => {
  const id = toObjectId(req.params.id);
  if (!id) return res.status(404).json({ message: 'Submission not found.' });
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 10) return res.status(400).json({ message: 'Record a moderation reason of at least 10 characters.' });
  const suggestion = await collections.submissions.findOne({ _id: id, status: 'pending' });
  if (!suggestion) return res.status(404).json({ message: 'Pending submission not found.' });
  await collections.submissions.updateOne({ _id: id, status: 'pending' }, {
    $set: { status: 'rejected', reviewedBy: req.authUser.id, reviewedAt: new Date(), reviewNote: reason },
  });
  await collections.audit.insertOne({
    actorId: req.authUser.id,
    action: 'place_suggestion_rejected',
    entityType: 'place_suggestions',
    entityId: id.toHexString(),
    reason,
    createdAt: new Date(),
  });
  await createNotification({
    userId: suggestion.requesterId,
    actorId: req.authUser.id,
    kind: 'place_update',
    title: 'Update on your place submission',
    body: reason,
    targetPath: '/contributions',
    relatedId: id.toHexString(),
    emailPrefKey: 'email_place_updates',
    emailCtaLabel: 'View contributions',
  });
  res.json({ status: 'rejected' });
});


function validateAiPlaceDraftInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Provide a valid draft object.' };
  }

  const name = String(input.name || '').trim();
  const description = String(input.description || '').trim();
  const categoryId = String(input.category_id || '').trim();
  const addressLine1 = String(input.address_line1 || '').trim();
  const locality = String(input.locality || '').trim();
  const district = String(input.district || '').trim();
  const region = String(input.region || '').trim();
  const countryCode = String(input.country_code || '').trim().toUpperCase();
  const countryName = String(input.country_name || '').trim();
  const timeZone = String(input.time_zone || '').trim();
  const rawWebsite = String(input.website_url || '').trim();
  const rawPhone = String(input.phone || '').trim();
  const rawEmail = String(input.email || '').trim();
  const websiteUrl = rawWebsite ? sanitizeExternalUrl(rawWebsite) : null;

  const priceLevel = input.price_level === '' || input.price_level == null
    ? null
    : Number(input.price_level);

  const allowedStatuses = [
    'open',
    'temporarily_closed',
    'permanently_closed',
    'unknown',
  ];

  if (input.operating_status != null && !allowedStatuses.includes(input.operating_status)) {
    return { error: 'Invalid operating status.' };
  }

  const operatingStatus = input.operating_status || 'unknown';

  if (name.length < 2 || name.length > 160) {
    return { error: 'Name must be between 2 and 160 characters.' };
  }

  if (description.length > 5000) {
    return { error: 'Description cannot exceed 5000 characters.' };
  }

  if (categoryId.length > 100) {
    return { error: 'Invalid category.' };
  }

  if (
    addressLine1.length > 200 ||
    locality.length > 120 ||
    district.length > 120 ||
    region.length > 120
  ) {
    return { error: 'Address fields exceed their allowed lengths.' };
  }

  if (!locality && !district) {
    return { error: 'Provide a locality or district.' };
  }

  if (!/^[A-Z]{2}$/.test(countryCode)) {
    return { error: 'Provide a valid two-letter country code.' };
  }

  if (countryName.length > 100 || timeZone.length > 100) {
    return { error: 'Country or time-zone field is too long.' };
  }

  if (rawWebsite && !websiteUrl) {
    return { error: 'Website must be a valid HTTP or HTTPS URL.' };
  }

  if (rawPhone.length > 100) {
    return { error: 'Phone number is too long.' };
  }

  if (rawEmail && (
    rawEmail.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
  )) {
    return { error: 'Provide a valid email address.' };
  }

  if (
    priceLevel !== null &&
    (!Number.isInteger(priceLevel) || priceLevel < 1 || priceLevel > 4)
  ) {
    return { error: 'Price level must be between 1 and 4.' };
  }

  const latitude = input.latitude == null || input.latitude === ''
    ? null
    : Number(input.latitude);

  const longitude = input.longitude == null || input.longitude === ''
    ? null
    : Number(input.longitude);

  if (
    (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) ||
    (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))
  ) {
    return { error: 'Coordinates are outside valid ranges.' };
  }

  if (input.evidence != null && !Array.isArray(input.evidence)) {
    return { error: 'Evidence must be an array.' };
  }

  const evidenceInput = input.evidence || [];

  if (evidenceInput.length > 20) {
    return { error: 'A draft can contain at most 20 evidence sources.' };
  }

  const evidence = [];

  for (const item of evidenceInput) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'Invalid evidence item.' };
    }

    const url = sanitizeExternalUrl(item.url || '');
    const title = String(item.title || '').trim();
    const note = String(item.note || '').trim();

    if (!url || title.length > 200 || note.length > 1000) {
      return {
        error: 'Each evidence item needs a valid URL and valid text lengths.',
      };
    }

    evidence.push({ url, title, note });
  }

  return {
    data: {
      name,
      description,
      category_id: categoryId || null,
      address_line1: addressLine1,
      locality,
      district,
      region,
      country_code: countryCode,
      country_name: countryName,
      time_zone: timeZone,
      website_url: websiteUrl,
      phone: rawPhone,
      email: rawEmail,
      price_level: priceLevel,
      operating_status: operatingStatus,
      latitude,
      longitude,
    },
    evidence,
  };
}

app.get('/api/admin/ai-place-drafts', requireAuth, requireRole('administrator'), async (req, res) => {
  const requestedStatus = String(req.query.status || 'pending').trim();
  if (!['pending', 'approved', 'rejected'].includes(requestedStatus)) {
    return res.status(400).json({ message: 'Invalid draft status.' });
  }

  const rawLimit = Number(req.query.limit || 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 50;

  const drafts = await collections.aiPlaceDrafts
    .find({ status: requestedStatus })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();

  res.json({
    drafts: drafts.map((draft) => ({
      id: draft._id.toString(),
      data: draft.data,
      evidence: draft.evidence,
      model: draft.model,
      status: draft.status,
      createdAt: draft.createdAt,
      createdBy: draft.createdBy,
    })),
  });
});

app.post('/api/admin/ai-place-drafts', requireAuth, requireRole('administrator'), async (req, res) => {
  const input = req.body?.draft;
  const validated = validateAiPlaceDraftInput(input);

  if (validated.error) {
    return res.status(400).json({ message: validated.error });
  }

  const { data, evidence } = validated;

  if (data.category_id && !await collections.categories.findOne({
    _id: toObjectId(data.category_id) || data.category_id,
    isActive: true,
  })) {
    return res.status(400).json({ message: 'Choose an active place category.' });
  }
  const now = new Date();
  let session;
  let draftId;

  try {
    session = usingMockDb ? db.startSession() : mongoClient?.startSession();

    if (!session) {
      return res.status(503).json({
        message: 'AI draft creation is temporarily unavailable. Please try again.',
      });
    }

    await session.withTransaction(async () => {
      const result = await collections.aiPlaceDrafts.insertOne({
        data,
        evidence,
        model: String(input.model || 'unspecified').trim().slice(0, 100),
        status: 'pending',
        createdBy: req.authUser.id,
        createdAt: now,
        updatedAt: now,
      }, { session });

      draftId = result.insertedId.toString();

      await collections.audit.insertOne({
        actorId: req.authUser.id,
        action: 'ai_place_draft_created',
        entityType: 'ai_place_drafts',
        entityId: draftId,
        createdAt: now,
      }, { session });
    });

    return res.status(201).json({
      id: draftId,
      status: 'pending',
    });
  } catch (error) {
    console.error('[LENS] Atomic AI place draft creation failed:', error?.message);
    return res.status(500).json({
      message: 'The AI draft could not be saved. No changes were saved. Please try again.',
    });
  } finally {
    try {
      await session?.endSession();
    } catch (endError) {
      console.error('[LENS] Could not end AI draft database session:', endError?.message);
    }
  }
});
app.patch('/api/admin/ai-place-drafts/:id', requireAuth, requireRole('administrator'), async (req, res) => {
  const draftObjectId = toObjectId(req.params.id);

  if (!draftObjectId) {
    return res.status(404).json({ message: 'AI draft not found.' });
  }

  const input = req.body?.draft;
  const validated = validateAiPlaceDraftInput(input);

  if (validated.error) {
    return res.status(400).json({ message: validated.error });
  }

  const { data, evidence } = validated;

  if (data.category_id && !await collections.categories.findOne({
    _id: toObjectId(data.category_id) || data.category_id,
    isActive: true,
  })) {
    return res.status(400).json({ message: 'Choose an active place category.' });
  }

  const now = new Date();
  let session;
  let updateResult;

  try {
    session = usingMockDb ? db.startSession() : mongoClient?.startSession();

    if (!session) {
      return res.status(503).json({
        message: 'AI draft editing is temporarily unavailable. Please try again.',
      });
    }

    await session.withTransaction(async () => {
      updateResult = await collections.aiPlaceDrafts.updateOne(
        {
          _id: draftObjectId,
          status: 'pending',
        },
        {
          $set: {
            data,
            evidence,
            updatedAt: now,
          },
        },
        { session }
      );

      if (updateResult.matchedCount === 1) {
        await collections.audit.insertOne({
          actorId: req.authUser.id,
          action: 'ai_place_draft_updated',
          entityType: 'ai_place_drafts',
          entityId: req.params.id,
          createdAt: now,
        }, { session });
      }
    });

    if (updateResult?.matchedCount !== 1) {
      const existingDraft = await collections.aiPlaceDrafts.findOne({
        _id: draftObjectId,
      });

      if (!existingDraft) {
        return res.status(404).json({ message: 'AI draft not found.' });
      }

      return res.status(409).json({
        message: 'Only pending AI drafts can be edited.',
      });
    }

    return res.json({
      id: req.params.id,
      status: 'pending',
      message: 'AI draft updated successfully.',
    });
  } catch (error) {
    console.error('[LENS] AI place draft update failed:', error?.message);

    return res.status(500).json({
      message: 'The AI draft could not be updated. Please try again.',
    });
  } finally {
    try {
      await session?.endSession();
    } catch (endError) {
      console.error('[LENS] Could not end AI draft update session:', endError?.message);
    }
  }
});
app.post('/api/admin/ai-place-drafts/:id/approve', requireAuth, requireRole('administrator'), async (req, res) => {
  const draftObjectId = toObjectId(req.params.id);
  if (!draftObjectId) return res.status(404).json({ message: 'AI draft not found.' });

  const now = new Date();
  let session;
  let result;

  try {
    session = usingMockDb ? db.startSession() : mongoClient?.startSession();
    if (!session) {
      return res.status(503).json({ message: 'AI draft approval is temporarily unavailable.' });
    }

    await session.withTransaction(async () => {
      const draft = await collections.aiPlaceDrafts.findOne(
        { _id: draftObjectId, status: 'pending' },
        { session }
      );

      if (!draft) {
        const error = new Error('Only pending AI drafts can be approved.');
        error.statusCode = 409;
        throw error;
      }

      const data = draft.data || {};
      if (data.category_id && !await collections.categories.findOne({
        _id: toObjectId(data.category_id) || data.category_id,
        isActive: true,
      }, { session })) {
        const error = new Error('The draft category is no longer active. Edit the draft first.');
        error.statusCode = 400;
        throw error;
      }

      const escapedName = String(data.name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const duplicate = await collections.places.findOne({
        name: { $regex: '^' + escapedName + '$', $options: 'i' },
        status: 'published',
      }, { session });

      if (duplicate) {
        const error = new Error('A published place with this name already exists. Review the draft before approval.');
        error.statusCode = 409;
        throw error;
      }

      const placeObjectId = new ObjectId();
      const placeId = placeObjectId.toString();
      const slugBase = String(data.name || 'place')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'place';
      const slug = slugBase + '-' + placeId.slice(-8);

      await collections.places.insertOne({
        _id: placeObjectId,
        slug,
        name: data.name,
        alternateNames: [],
        categoryId: data.category_id ? (toObjectId(data.category_id) || data.category_id) : null,
        subcategoryId: null,
        description: data.description || '',
        websiteUrl: data.website_url || '',
        coverImageUrl: '',
        status: 'published',
        createdBy: req.authUser.id,
        publishedBy: req.authUser.id,
        verificationStatus: 'unverified',
        dataSource: 'ai_assisted',
        features: [],
        priceLevel: data.price_level ?? null,
        operatingStatus: data.operating_status || 'unknown',
        createdAt: now,
        updatedAt: now,
      }, { session });

      await collections.addresses.insertOne({
        placeId,
        addressLine1: data.address_line1 || data.locality || data.district || '',
        locality: data.locality || '',
        district: data.district || '',
        region: data.region || '',
        countryCode: data.country_code || 'RW',
        countryName: data.country_name || '',
        timeZone: data.time_zone || '',
        latitude: data.latitude ?? null,
        longitude: data.longitude ?? null,
      }, { session });

      const contacts = [];
      if (data.phone) contacts.push({ placeId, type: 'phone', value: data.phone, isPublic: true });
      if (data.email) contacts.push({ placeId, type: 'email', value: data.email, isPublic: true });
      if (data.website_url) contacts.push({ placeId, type: 'website', value: data.website_url, isPublic: true });

      if (contacts.length) {
        await collections.contacts.insertMany(contacts, { session });
      }

      const updateResult = await collections.aiPlaceDrafts.updateOne(
        { _id: draftObjectId, status: 'pending' },
        {
          $set: {
            status: 'approved',
            placeId,
            reviewedBy: req.authUser.id,
            reviewedAt: now,
            updatedAt: now,
          },
        },
        { session }
      );

      if (updateResult.matchedCount !== 1) {
        const error = new Error('This draft has already been reviewed.');
        error.statusCode = 409;
        throw error;
      }

      await collections.audit.insertOne({
        actorId: req.authUser.id,
        action: 'ai_place_draft_approved',
        entityType: 'ai_place_drafts',
        entityId: req.params.id,
        createdAt: now,
      }, { session });

      await collections.audit.insertOne({
        actorId: req.authUser.id,
        action: 'ai_place_created_and_published',
        entityType: 'places',
        entityId: placeId,
        reason: 'Approved by administrator from an AI-assisted draft.',
        createdAt: now,
      }, { session });

      result = { id: placeId, slug, status: 'published', draftStatus: 'approved' };
    });

    return res.status(200).json(result);
  } catch (error) {
    console.error('[LENS] AI place draft approval failed:', error?.message);
    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'The AI draft could not be approved. Please try again.',
    });
  } finally {
    try {
      await session?.endSession();
    } catch (endError) {
      console.error('[LENS] Could not end AI draft approval session:', endError?.message);
    }
  }
});

app.post('/api/admin/ai-place-drafts/:id/reject', requireAuth, requireRole('administrator'), async (req, res) => {
  const draftObjectId = toObjectId(req.params.id);
  if (!draftObjectId) return res.status(404).json({ message: 'AI draft not found.' });

  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 10 || reason.length > 500) {
    return res.status(400).json({ message: 'Provide a rejection reason between 10 and 500 characters.' });
  }

  const now = new Date();
  let session;
  let updateResult;

  try {
    session = usingMockDb ? db.startSession() : mongoClient?.startSession();
    if (!session) {
      return res.status(503).json({ message: 'AI draft rejection is temporarily unavailable.' });
    }

    await session.withTransaction(async () => {
      updateResult = await collections.aiPlaceDrafts.updateOne(
        { _id: draftObjectId, status: 'pending' },
        {
          $set: {
            status: 'rejected',
            rejectionReason: reason,
            reviewedBy: req.authUser.id,
            reviewedAt: now,
            updatedAt: now,
          },
        },
        { session }
      );

      if (updateResult.matchedCount === 1) {
        await collections.audit.insertOne({
          actorId: req.authUser.id,
          action: 'ai_place_draft_rejected',
          entityType: 'ai_place_drafts',
          entityId: req.params.id,
          reason,
          createdAt: now,
        }, { session });
      }
    });

    if (updateResult?.matchedCount !== 1) {
      const existingDraft = await collections.aiPlaceDrafts.findOne({ _id: draftObjectId });
      if (!existingDraft) return res.status(404).json({ message: 'AI draft not found.' });
      return res.status(409).json({ message: 'Only pending AI drafts can be rejected.' });
    }

    return res.json({ id: req.params.id, status: 'rejected' });
  } catch (error) {
    console.error('[LENS] AI place draft rejection failed:', error?.message);
    return res.status(500).json({ message: 'The AI draft could not be rejected. Please try again.' });
  } finally {
    try {
      await session?.endSession();
    } catch (endError) {
      console.error('[LENS] Could not end AI draft rejection session:', endError?.message);
    }
  }
});
app.post('/api/admin/reviews/:id/publish', requireAuth, requireRole('administrator', 'moderator'), async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 10) return res.status(400).json({ message: 'Record a moderation reason of at least 10 characters.' });
  const review = await collections.reviews.findOne({ _id: req.params.id, status: 'pending' });
  if (!review) return res.status(404).json({ message: 'Pending review not found.' });
  await collections.reviews.updateOne({ _id: review._id }, {
    $set: { status: 'published', moderatedBy: req.authUser.id, publishedAt: new Date(), updatedAt: new Date(), moderationNote: reason },
  });
  await collections.audit.insertOne({
    actorId: req.authUser.id,
    action: 'review_published',
    entityType: 'reviews',
    entityId: review._id,
    reason,
    createdAt: new Date(),
  });
  const place = review.placeId ? await collections.places.findOne({ _id: toObjectId(review.placeId) || review.placeId }) : null;
  await createNotification({
    userId: review.authorId,
    actorId: req.authUser.id,
    kind: 'review_published',
    title: 'Your review is published',
    body: 'Your experience is now visible to the LENS community.',
    targetPath: `/places/${place?.slug || review.placeId || ''}`,
    relatedId: `review-published:${review._id}`,
    emailPrefKey: 'email_review_updates',
    emailCtaLabel: 'View your review',
  });
  res.json({ status: 'published' });
});

app.post('/api/rpc/:name', async (req, res) => {
  const name = req.params.name;
  req.authUser = getUserFromRequest(req);
  const publicRpcNames = new Set([
    'find_place_duplicates',
    'search_places',
    'search_place_review_matches',
    'suggest_places',
    'is_place_open',
    'get_contributor_stats',
    'get_public_profile_location',
  ]);
  if (!req.authUser && !publicRpcNames.has(name)) {
    return res.status(401).json({ message: 'Sign in to continue.' });
  }
  if (name === 'update_community_guidelines') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const body = String(req.body.guidelines_body ?? req.body.guideline_body ?? '').trim();
    const reason = String(req.body.action_reason ?? req.body.change_reason ?? '').trim();
    if (body.length < 20 || reason.length < 10) return res.status(400).json({ message: 'Provide guideline text and a reason of at least 10 characters.' });
    const current = await collections.guidelines.findOne({ status: 'published' }, { sort: { version: -1 } });
    const version = (current?.version || 0) + 1;
    await collections.guidelines.updateMany({ status: 'published' }, { $set: { status: 'archived' } });
    await collections.guidelines.insertOne({ _id: String(version), body, version, status: 'published', changedBy: req.authUser.id, reason, createdAt: new Date(), updatedAt: new Date() });
    await collections.guidelineHistory.insertOne({ _id: randomUUID(), version, changedBy: req.authUser.id, reason, createdAt: new Date() });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: 'community_guidelines_updated',
      entityType: 'community_guidelines',
      entityId: String(version),
      reason,
      createdAt: new Date(),
    });
    return res.json(version);
  }
  if (name === 'get_admin_dashboard_metrics') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    return res.json({
      published_places: await collections.places.countDocuments({ status: 'published' }),
      pending_place_suggestions: await collections.submissions.countDocuments({ status: 'pending' }),
      published_reviews: await collections.reviews.countDocuments({ status: 'published' }),
      pending_reviews: await collections.reviews.countDocuments({ status: 'pending' }),
      open_reports: await collections.reports.countDocuments({ status: 'open' }),
      accounts: await collections.users.countDocuments(),
      new_accounts_30d: await collections.users.countDocuments({ createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }),
      active_contributors_30d: await collections.reviews.distinct('authorId', { createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }).then((ids) => ids.length),
      reviews_submitted_30d: await collections.reviews.countDocuments({ createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }),
      reports_awaiting_review: await collections.moderationCases.countDocuments({ status: { $in: ['open', 'in_review', 'awaiting_information'] } }),
      suspicious_activity_alerts: await collections.reports.countDocuments({ reason: { $in: ['fake_or_suspicious', 'misleading_photograph', 'impersonation'] }, status: 'open' }),
      median_moderation_response_hours: null,
    });
  }
  if (name === 'set_platform_setting') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const settingKey = String(req.body.setting_key || '').trim();
    const reason = String(req.body.action_reason || '').trim();
    if (!settingKey || reason.length < 10) {
      return res.status(400).json({ message: 'Provide a setting key and reason of at least 10 characters.' });
    }
    const existing = await collections.platformSettings.findOne({ settingKey });
    if (!existing) return res.status(404).json({ message: 'Platform setting not found.' });
    const val = sanitizePlainValue(req.body.setting_value);
    await collections.platformSettings.updateOne(
      { _id: existing._id },
      { $set: { settingValue: val, updatedAt: new Date(), updatedBy: req.authUser.id } },
    );
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: 'platform_setting_updated',
      entityType: 'platform_settings',
      entityId: settingKey,
      changedFields: ['setting_value'],
      reason,
      createdAt: new Date(),
    });
    return res.json(true);
  }
  if (name === 'set_place_status') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const placeId = toObjectId(req.body.target_place_id) || req.body.target_place_id;
    const status = String(req.body.target_status || '').trim();
    const reason = String(req.body.action_reason || '').trim();
    if (!['draft', 'published', 'suspended', 'archived'].includes(status) || reason.length < 10) {
      return res.status(400).json({ message: 'Provide a valid place status and reason of at least 10 characters.' });
    }
    const result = await collections.places.updateOne({ _id: placeId }, { $set: { status, updatedAt: new Date() } });
    if (!result.matchedCount) return res.status(404).json({ message: 'Place not found.' });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: 'place_status_updated',
      entityType: 'places',
      entityId: String(req.body.target_place_id),
      changedFields: ['status'],
      reason,
      createdAt: new Date(),
    });
    return res.json(true);
  }
  if (name === 'set_user_role_with_reason') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const targetUserId = String(req.body.target_user_id || '');
    const targetRole = String(req.body.target_role || '');
    const enableRole = Boolean(req.body.enable_role);
    const reason = String(req.body.action_reason || '').trim();
    if (!['staff', 'moderator', 'administrator'].includes(targetRole) || reason.length < 10) {
      return res.status(400).json({ message: 'Choose a valid staff role and provide a reason of at least 10 characters.' });
    }
    if (targetUserId === req.authUser.id && targetRole === 'administrator' && !enableRole) {
      return res.status(400).json({ message: 'You cannot remove your own administrator role.' });
    }
    if (!await collections.users.findOne({ _id: targetUserId })) {
      return res.status(404).json({ message: 'Target account not found.' });
    }
    if (enableRole) {
      if (targetRole === 'staff') await collections.roles.deleteOne({ userId: targetUserId, role: 'moderator' });
      if (targetRole === 'moderator') await collections.roles.deleteOne({ userId: targetUserId, role: 'staff' });
      await collections.roles.updateOne(
        { userId: targetUserId, role: targetRole },
        { $setOnInsert: { userId: targetUserId, role: targetRole, createdAt: new Date() } },
        { upsert: true },
      );
    } else {
      await collections.roles.deleteOne({ userId: targetUserId, role: targetRole });
    }
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: enableRole ? 'role_granted' : 'role_removed',
      entityType: 'user_roles',
      entityId: `${targetUserId}:${targetRole}`,
      reason,
      createdAt: new Date(),
    });
    return res.json(true);
  }
  if (name === 'create_place_category') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const categoryName = String(req.body.category_name || '').trim();
    const categorySlug = String(req.body.category_slug || '').trim().toLowerCase();
    const parentId = req.body.category_parent_id ? String(req.body.category_parent_id) : null;
    const reason = String(req.body.action_reason || '').trim();
    if (categoryName.length < 2 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(categorySlug) || reason.length < 10) {
      return res.status(400).json({ message: 'Provide a valid category name, URL slug, and reason of at least 10 characters.' });
    }
    if (await collections.categories.findOne({ slug: categorySlug })) {
      return res.status(409).json({ message: 'A category with that URL key already exists.' });
    }
    const inserted = await collections.categories.insertOne({
      slug: categorySlug,
      name: categoryName,
      parentId,
      iconKey: 'Ellipsis',
      themeKey: 'blue',
      sortOrder: 50,
      isActive: true,
      createdAt: new Date(),
    });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: 'category_created',
      entityType: 'place_categories',
      entityId: normalizeId(inserted.insertedId),
      reason,
      createdAt: new Date(),
    });
    return res.json(normalizeId(inserted.insertedId));
  }
  if (name === 'set_place_category_active') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const categoryId = toObjectId(req.body.target_category_id) || req.body.target_category_id;
    const active = Boolean(req.body.active);
    const reason = String(req.body.action_reason || '').trim();
    if (reason.length < 10) return res.status(400).json({ message: 'Provide a reason of at least 10 characters.' });
    await collections.categories.updateOne({ _id: categoryId }, { $set: { isActive: active, updatedAt: new Date() } });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: active ? 'category_activated' : 'category_deactivated',
      entityType: 'place_categories',
      entityId: String(req.body.target_category_id),
      reason,
      createdAt: new Date(),
    });
    return res.json(true);
  }
  if (name === 'create_rating_criterion') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const categoryId = String(req.body.target_category_id || '').trim() || null;
    const label = String(req.body.criterion_label || '').trim();
    const slug = String(req.body.criterion_slug || '').trim().toLowerCase();
    const reason = String(req.body.action_reason || '').trim();
    if (label.length < 2 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug === 'overall' || reason.length < 10) {
      return res.status(400).json({ message: 'Provide a valid criterion label, URL slug, and reason of at least 10 characters.' });
    }
    const id = randomUUID();
    await collections.ratingCriteria.insertOne({
      _id: id,
      categoryId,
      label,
      slug,
      sortOrder: 20,
      isActive: true,
      createdAt: new Date(),
    });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: 'rating_criterion_created',
      entityType: 'rating_criteria',
      entityId: id,
      reason,
      createdAt: new Date(),
    });
    return res.json(id);
  }
  if (name === 'set_rating_criterion_active') {
    const role = await roleForUser(req.authUser.id);
    if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
    const criterionId = String(req.body.target_criterion_id || '');
    const active = Boolean(req.body.active);
    const reason = String(req.body.action_reason || '').trim();
    if (reason.length < 10) return res.status(400).json({ message: 'Provide a reason of at least 10 characters.' });
    await collections.ratingCriteria.updateOne({ _id: criterionId }, { $set: { isActive: active, updatedAt: new Date() } });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: active ? 'rating_criterion_activated' : 'rating_criterion_deactivated',
      entityType: 'rating_criteria',
      entityId: criterionId,
      reason,
      createdAt: new Date(),
    });
    return res.json(true);
  }
  if (name === 'decide_moderation_case') {
    const role = await roleForUser(req.authUser.id);
    if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
    const caseId = String(req.body.target_case_id || '');
    const decision = String(req.body.decision || '');
    const reason = String(req.body.decision_reason || '').trim();
    if (!['resolve', 'dismiss', 'request_information'].includes(decision) || reason.length < 10) {
      return res.status(400).json({ message: 'Choose a valid case decision and provide a reason of at least 10 characters.' });
    }
    const modCase = await collections.moderationCases.findOne({ _id: caseId });
    if (!modCase) return res.status(404).json({ message: 'Moderation case not found.' });
    const nextStatus = decision === 'request_information' ? 'awaiting_information' : decision === 'resolve' ? 'resolved' : 'dismissed';
    const now = new Date();
    await collections.moderationCases.updateOne({ _id: caseId }, {
      $set: { status: nextStatus, resolution: reason, decidedBy: req.authUser.id, updatedAt: now },
    });
    if (decision === 'request_information') {
      await collections.reports.updateOne({ _id: modCase.reportId }, { $set: { requestedInformation: reason, status: 'awaiting_information' } });
    } else {
      await collections.reports.updateOne({ _id: modCase.reportId }, { $set: { status: nextStatus, resolvedAt: now } });
    }
    await collections.moderationActions.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      subjectUserId: null,
      action: `case_${decision}`,
      targetType: 'moderation_case',
      targetId: caseId,
      reason,
      createdAt: now,
    });
    const report = modCase.reportId ? await collections.reports.findOne({ _id: modCase.reportId }) : null;
    if (report?.reporterId) {
      await createNotification({
        userId: report.reporterId,
        actorId: req.authUser.id,
        kind: 'security',
        title: decision === 'request_information' ? 'More information is requested' : 'Your report was reviewed',
        body: reason.slice(0, 500),
        targetPath: '/appeals',
        relatedId: `report-decision:${modCase.reportId}:${decision}`,
        emailCtaLabel: 'View report update',
      });
    }
    return res.json({ status: nextStatus });
  }
  if (name === 'issue_account_action') {
    const role = await roleForUser(req.authUser.id);
    if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
    const targetUserId = String(req.body.target_user_id || '');
    const actionType = String(req.body.action_type || '');
    const reason = String(req.body.action_reason || '').trim();
    const hours = req.body.restriction_hours == null ? null : Number(req.body.restriction_hours);
    if (!['warn_user', 'restrict_user'].includes(actionType) || reason.length < 10) {
      return res.status(400).json({ message: 'Choose a valid action and provide a reason of at least 10 characters.' });
    }
    if (hours !== null && (!Number.isFinite(hours) || hours <= 0 || hours > 8760)) {
      return res.status(400).json({ message: 'Restriction duration must be between 1 and 8760 hours.' });
    }
    if (!await collections.users.findOne({ _id: targetUserId })) {
      return res.status(404).json({ message: 'Target account not found.' });
    }
    const actionId = randomUUID();
    const now = new Date();
    await collections.moderationActions.insertOne({
      _id: actionId,
      actorId: req.authUser.id,
      subjectUserId: targetUserId,
      action: actionType,
      targetType: 'user',
      targetId: targetUserId,
      restrictionHours: hours,
      expiresAt: hours ? new Date(Date.now() + hours * 3600 * 1000) : null,
      reason,
      createdAt: now,
    });
    await createNotification({
      userId: targetUserId,
      actorId: req.authUser.id,
      kind: 'security',
      title: actionType === 'warn_user' ? 'A moderation warning was issued' : 'An account restriction was issued',
      body: reason.slice(0, 500),
      targetPath: '/appeals',
      relatedId: actionId,
      emailCtaLabel: 'Review notice',
    });
    return res.json({ id: actionId });
  }
  if (name === 'get_own_appealable_actions') {
    const actions = await collections.moderationActions.find({
      $or: [{ subjectUserId: req.authUser.id }, { targetId: req.authUser.id }],
    }).sort({ createdAt: -1 }).limit(30).toArray();
    return res.json(actions.map((item) => ({
      id: item._id,
      action: item.action,
      target_type: item.targetType,
      target_id: item.targetId,
      target_label: item.targetType === 'review' ? 'Review decision' : 'Account notice',
      reason: item.reason,
      created_at: item.createdAt,
    })));
  }
  if (name === 'get_own_report_followups') {
    const rows = await collections.reports.find({
      reporterId: req.authUser.id,
      status: 'awaiting_information',
    }).sort({ createdAt: -1 }).toArray();
    return res.json(rows.map((item) => ({
      id: item._id,
      reason: item.reason,
      details: item.details,
      requested_information: item.requestedInformation || 'Please provide additional context for this report.',
      created_at: item.createdAt,
    })));
  }
  if (name === 'submit_moderation_appeal') {
    const targetActionId = String(req.body.target_action_id || '');
    const appealReason = String(req.body.appeal_text || '').trim();
    const evidenceUrl = req.body.evidence_link ? sanitizeExternalUrl(req.body.evidence_link) : null;
    if (req.body.evidence_link && !evidenceUrl) {
      return res.status(400).json({ message: 'Evidence link must use http or https.' });
    }
    if (!targetActionId || appealReason.length < 20) {
      return res.status(400).json({ message: 'Provide an explanation of at least 20 characters.' });
    }
    const action = await collections.moderationActions.findOne({ _id: targetActionId, subjectUserId: req.authUser.id });
    if (!action) return res.status(404).json({ message: 'Eligible moderation action not found.' });
    const id = randomUUID();
    await collections.moderationAppeals.insertOne({
      _id: id,
      actionId: targetActionId,
      appellantId: req.authUser.id,
      appealReason,
      evidenceUrl,
      status: 'pending',
      decisionNote: null,
      decidedAt: null,
      createdAt: new Date(),
    });
    return res.status(201).json(id);
  }
  if (name === 'decide_moderation_appeal') {
    const role = await roleForUser(req.authUser.id);
    if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
    const appealId = String(req.body.target_appeal_id || '');
    const decision = String(req.body.decision || '');
    const reason = String(req.body.decision_reason || '').trim();
    if (!['accepted', 'rejected'].includes(decision) || reason.length < 10) {
      return res.status(400).json({ message: 'Choose accepted or rejected and provide a reason of at least 10 characters.' });
    }
    const appeal = await collections.moderationAppeals.findOne({ _id: appealId, status: 'pending' });
    if (!appeal) return res.status(404).json({ message: 'Pending appeal not found.' });
    const now = new Date();
    await collections.moderationAppeals.updateOne({ _id: appealId }, {
      $set: { status: decision, decisionNote: reason, decidedBy: req.authUser.id, decidedAt: now },
    });
    if (decision === 'accepted') {
      const action = await collections.moderationActions.findOne({ _id: appeal.actionId });
      if (action?.targetType === 'review' && action.targetId) {
        await collections.reviews.updateOne({ _id: action.targetId }, { $set: { status: 'published', publishedAt: now, updatedAt: now } });
      }
    }
    await createNotification({
      userId: appeal.appellantId,
      actorId: req.authUser.id,
      kind: 'security',
      title: decision === 'accepted' ? 'Your appeal was accepted' : 'Your appeal was reviewed',
      body: reason.slice(0, 500),
      targetPath: '/appeals',
      relatedId: appealId,
      emailCtaLabel: 'View appeal decision',
    });
    return res.json({ status: decision });
  }
  if (name === 'respond_to_report') {
    const reportId = String(req.body.target_report_id || '');
    const responseText = String(req.body.response_text || '').trim();
    if (responseText.length < 10) return res.status(400).json({ message: 'Provide at least 10 characters of additional information.' });
    const report = await collections.reports.findOne({ _id: reportId, reporterId: req.authUser.id });
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    await collections.reports.updateOne({ _id: reportId }, {
      $set: { additionalInformation: responseText, status: 'open', updatedAt: new Date() },
    });
    await collections.moderationCases.updateOne({ reportId }, { $set: { status: 'in_review', updatedAt: new Date() } });
    return res.json(true);
  }
  if (name === 'has_voted_on_review') {
    const voted = await collections.reviewVotes.findOne({
      reviewId: req.body.target_review_id,
      userId: req.authUser.id,
    });
    return res.json(Boolean(voted));
  }
  if (name === 'get_review_vote') {
    if (!req.authUser) return res.status(401).json({ message: 'Sign in to continue.' });
    const voted = await collections.reviewVotes.findOne({
      reviewId: String(req.body.target_review_id || ''),
      userId: req.authUser.id,
    });
    return res.json(voted ? (voted.vote || 'like') : null);
  }
  if (name === 'set_review_vote') {
    if (!req.authUser) return res.status(401).json({ message: 'Sign in to continue.' });
    const reviewId = String(req.body.target_review_id || '');
    const targetVote = req.body.target_vote;
    if (targetVote !== null && !['like', 'dislike'].includes(targetVote)) {
      return res.status(400).json({ message: 'Choose like, dislike, or clear your reaction.' });
    }
    const review = await collections.reviews.findOne({ _id: reviewId, status: 'published' });
    if (!review) return res.status(404).json({ message: 'Published review not found.' });
    if (review.authorId === req.authUser.id) return res.status(403).json({ message: 'You cannot react to your own review.' });
    if (targetVote === null) {
      await collections.reviewVotes.deleteOne({ reviewId, userId: req.authUser.id });
    } else {
      await collections.reviewVotes.updateOne(
        { reviewId, userId: req.authUser.id },
        {
          $set: { vote: targetVote },
          $setOnInsert: { reviewId, userId: req.authUser.id, createdAt: new Date() },
        },
        { upsert: true },
      );
      if (targetVote === 'like' && review.authorId) {
        const place = review.placeId ? await collections.places.findOne({ _id: toObjectId(review.placeId) || review.placeId }) : null;
        await createNotification({
          userId: review.authorId,
          actorId: req.authUser.id,
          kind: 'helpful_vote',
          title: 'Someone found your review helpful',
          body: 'A community member marked your experience as helpful.',
          targetPath: place?.slug ? `/places/${place.slug}` : '/profile',
          relatedId: `${reviewId}:${req.authUser.id}`,
          prefKey: 'in_app_helpful_votes',
        });
      }
    }
    const counts = await syncReviewVoteCounts(reviewId);
    return res.json({ vote_type: targetVote, ...counts });
  }
  if (name === 'decide_comment') {
    const role = await roleForUser(req.authUser.id);
    if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
    const decision = req.body.decision;
    const reason = String(req.body.decision_reason || '').trim();
    if (!['publish', 'remove'].includes(decision) || reason.length < 10) {
      return res.status(400).json({ message: 'Choose a valid comment decision and provide a reason of at least 10 characters.' });
    }
    const commentId = String(req.body.target_comment_id || '');
    const comment = await collections.comments.findOne({ _id: commentId, status: 'pending' });
    if (!comment) return res.status(404).json({ message: 'Pending comment not found.' });
    const review = await collections.reviews.findOne({ _id: comment.reviewId });
    if (decision === 'publish' && (!review || review.status !== 'published')) {
      return res.status(409).json({ message: 'Comments can only be published on a published review.' });
    }
    const parentComment = comment.parentId
      ? await collections.comments.findOne({ _id: comment.parentId, reviewId: comment.reviewId })
      : null;
    if (decision === 'publish' && comment.parentId && (!parentComment || parentComment.status !== 'published')) {
      return res.status(409).json({ message: 'Replies can only be published while their parent comment is public.' });
    }
    const reviewedAt = new Date();
    const status = decision === 'publish' ? 'published' : 'removed';
    const result = await collections.comments.updateOne({ _id: comment._id, status: 'pending' }, {
      $set: {
        status,
        moderatedBy: req.authUser.id,
        moderatedAt: reviewedAt,
        moderationNote: reason,
        updatedAt: reviewedAt,
      },
    });
    if (!result.modifiedCount) return res.status(409).json({ message: 'This comment has already been moderated.' });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: decision === 'publish' ? 'comment_published' : 'comment_removed',
      entityType: 'comments',
      entityId: comment._id,
      reason,
      createdAt: reviewedAt,
    });
    const place = review?.placeId ? await collections.places.findOne({ _id: toObjectId(review.placeId) || review.placeId }) : null;
    const targetPath = place?.slug ? `/places/${place.slug}` : '/contributions';
    await createNotification({
      userId: comment.authorId,
      actorId: req.authUser.id,
      kind: 'review_moderation',
      title: decision === 'publish' ? 'Your comment is published' : 'There is an update on your comment',
      body: decision === 'publish' ? 'Your comment is now visible to the LENS community.' : reason,
      targetPath,
      relatedId: `comment-decision:${comment._id}`,
    });
    if (decision === 'publish') {
      if (parentComment?.authorId && parentComment.authorId !== comment.authorId) {
        await createNotification({
          userId: parentComment.authorId,
          actorId: comment.authorId,
          kind: 'comment_reply',
          title: 'Someone replied to your conversation',
          body: 'A reply to your comment is now visible.',
          targetPath,
          relatedId: comment._id,
          prefKey: 'in_app_replies',
          emailPrefKey: 'email_replies',
          emailCtaLabel: 'View reply',
        });
      }
      if (review?.authorId && review.authorId !== comment.authorId && review.authorId !== parentComment?.authorId) {
        await createNotification({
          userId: review.authorId,
          actorId: comment.authorId,
          kind: 'comment_reply',
          title: 'Someone commented on your review',
          body: 'A new community comment on your review is now visible.',
          targetPath,
          relatedId: comment._id,
          prefKey: 'in_app_replies',
          emailPrefKey: 'email_replies',
          emailCtaLabel: 'View comment',
        });
      }
    }
    return res.json({ status });
  }
  if (name === 'edit_review') {
    const review = await collections.reviews.findOne({ _id: req.body.target_review_id, authorId: req.authUser.id });
    if (!review) return res.status(403).json({ message: 'You can only edit your own review.' });
    const title = String(req.body.review_title || '').trim().slice(0, 160);
    const body = String(req.body.review_body || '').trim().slice(0, 5000);
    const rating = Number(req.body.experience_rating);
    const qualityError = validateReviewQuality(title, body);
    if (qualityError) return res.status(400).json({ message: qualityError });
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: 'Select a whole-number rating from 1 to 5.' });
    }
    await collections.reviews.updateOne({ _id: review._id }, {
      $set: {
        title,
        body,
        overallRating: rating,
        visitDate: req.body.date_visited || null,
        visitPeriod: req.body.review_visit_period || null,
        status: 'pending',
        editedAt: new Date(),
        updatedAt: new Date(),
      },
    });
    if (req.body.criteria && typeof req.body.criteria === 'object') {
      await collections.ratings.deleteMany({ reviewId: review._id });
      const criteriaList = await collections.ratingCriteria.find({}).toArray();
      const bySlug = new Map(criteriaList.map((item) => [item.slug, item]));
      for (const [slug, val] of Object.entries(req.body.criteria)) {
        const crit = bySlug.get(slug);
        const numericVal = Number(val);
        if (crit && numericVal >= 1 && numericVal <= 5) {
          await collections.ratings.insertOne({
            _id: randomUUID(),
            reviewId: review._id,
            placeId: review.placeId,
            criterionId: crit._id,
            rating: numericVal,
            createdAt: new Date(),
          });
        }
      }
    }
    return res.json(true);
  }
  if (name === 'delete_own_review') {
    const review = await collections.reviews.findOne({ _id: req.body.target_review_id, authorId: req.authUser.id });
    if (!review) return res.status(403).json({ message: 'You can only delete your own review.' });
    const mediaRows = await collections.reviewMedia.find({ reviewId: review._id }).toArray();
    const paths = mediaRows.map((item) => item.objectPath);
    await collections.ratings.deleteMany({ reviewId: review._id });
    await collections.reviewVotes.deleteMany({ reviewId: review._id });
    await collections.reviews.deleteOne({ _id: review._id });
    return res.json(paths);
  }
  if (name === 'get_contributor_stats') {
    const userId = String(req.body.target_user_id || '');
    const profile = await collections.profiles.findOne({ _id: userId });
    if (!profile?.isPublic && req.authUser?.id !== userId) return res.json([]);
    const [reviews, followersCount, followingCount] = await Promise.all([
      collections.reviews.find({ authorId: userId, status: 'published' }).toArray(),
      collections.profileFollows.countDocuments({ followedId: userId }),
      collections.profileFollows.countDocuments({ followerId: userId }),
    ]);
    return res.json([{
      review_count: reviews.length,
      places_reviewed: new Set(reviews.map((review) => review.placeId)).size,
      helpful_contributions: reviews.reduce((total, review) => total + (review.helpfulCount || 0), 0),
      followers_count: followersCount,
      following_count: followingCount,
    }]);
  }
  if (name === 'get_public_profile_location') {
    const userId = String(req.body.target_user_id || '');
    const profile = await collections.profiles.findOne({ _id: userId });
    if (!profile?.isPublic && req.authUser?.id !== userId) return res.json(null);
    const loc = await collections.profileLocations.findOne({ userId });
    if (loc) return res.json(loc.shareLocation ? (loc.generalLocation || null) : null);
    if (!profile?.showLocation) return res.json(null);
    return res.json(profile.generalLocation || null);
  }
  if (name === 'update_own_profile_settings') {
    const displayName = String(req.body.target_display_name ?? req.body.display_name ?? '').trim();
    const handle = String(req.body.target_handle ?? req.body.handle ?? '').trim().toLowerCase();
    const bio = String(req.body.target_bio ?? req.body.bio ?? '').trim();
    const isPublic = Boolean(req.body.target_is_public ?? req.body.is_public);
    const generalLocation = String(req.body.target_general_location ?? req.body.general_location ?? '').trim();
    const shareLocation = Boolean(req.body.target_share_location ?? req.body.share_location);
    if (!displayName || !/^[a-z0-9_-]{3,30}$/.test(handle)) {
      return res.status(400).json({ message: 'Enter a display name and a 3–30 character handle using letters, numbers, underscores or hyphens.' });
    }
    const existingHandle = await collections.profiles.findOne({ handle, _id: { $ne: req.authUser.id } });
    if (existingHandle) {
      return res.status(409).json({ message: 'That username handle is already taken.' });
    }
    await collections.profiles.updateOne({ _id: req.authUser.id }, {
      $set: {
        displayName,
        handle,
        bio,
        isPublic,
        generalLocation,
        showLocation: shareLocation,
        updatedAt: new Date(),
      },
    });
    await collections.profileLocations.updateOne(
      { userId: req.authUser.id },
      { $set: { userId: req.authUser.id, generalLocation, shareLocation, updatedAt: new Date() } },
      { upsert: true },
    );
    return res.json(true);
  }
  if (name === 'is_place_open') {
    return res.json(false);
  }
  if (name === 'find_place_duplicates') {
    const nameText = String(req.body.candidate_name || '').trim();
    const locality = String(req.body.candidate_locality || '').trim();
    if (nameText.length < 2) return res.json([]);
    const rows = await collections.places.find({ status: 'published' }).limit(200).toArray();
    const duplicates = [];
    for (const place of rows) {
      const address = await collections.addresses.findOne({ placeId: place._id.toHexString() });
      const nameDistance = nameText.toLowerCase() === place.name.toLowerCase();
      const partial = place.name.toLowerCase().includes(nameText.toLowerCase())
        || nameText.toLowerCase().includes(place.name.toLowerCase());
      if (nameDistance || (partial && (!locality || address?.locality?.toLowerCase() === locality.toLowerCase()))) {
        const normalized = await publicPlace(place);
        duplicates.push({
          id: normalized.id,
          slug: normalized.slug,
          name: normalized.name,
          category_name: normalized.category?.[0]?.name || '',
          locality: address?.locality || '',
          region: address?.region || '',
          country_name: address?.countryName || '',
        });
      }
    }
    return res.json(duplicates.slice(0, Number(req.body.max_results || 5)));
  }
  if (name === 'search_places') {
    const query = String(req.body.search_query || '').trim();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const filters = req.body.filters || {};
    const pageSize = Math.min(50, Math.max(1, Number(req.body.page_size || 20)));
    const pageOffset = Math.max(0, Number(req.body.page_offset || 0));
    if (query.length > 200 || pageOffset > 10000) return res.status(400).json({ message: 'Search query or page offset exceeds the allowed limit.' });
    const sortBy = String(req.body.sort_by || 'relevance');
    const originLatitude = req.body.origin_latitude == null ? null : Number(req.body.origin_latitude);
    const originLongitude = req.body.origin_longitude == null ? null : Number(req.body.origin_longitude);
    const radiusKm = filters.radius_km == null || filters.radius_km === '' ? null : Number(filters.radius_km);
    const minRating = filters.min_rating == null || filters.min_rating === '' ? null : Number(filters.min_rating);
    const minReviews = filters.min_reviews == null || filters.min_reviews === '' ? null : Number(filters.min_reviews);
    const hasOrigin = Number.isFinite(originLatitude) && Number.isFinite(originLongitude)
      && originLatitude >= -90 && originLatitude <= 90 && originLongitude >= -180 && originLongitude <= 180;
    if ((originLatitude !== null || originLongitude !== null) && !hasOrigin) return res.status(400).json({ message: 'Invalid device location coordinates.' });
    if (minRating !== null && (!Number.isFinite(minRating) || minRating < 1 || minRating > 5)) return res.status(400).json({ message: 'Minimum rating must be between 1 and 5.' });
    if (minReviews !== null && (!Number.isInteger(minReviews) || minReviews < 0)) return res.status(400).json({ message: 'Minimum review count must be a non-negative whole number.' });
    if (radiusKm !== null && (!Number.isFinite(radiusKm) || radiusKm <= 0 || !hasOrigin)) {
      return res.status(400).json({ message: 'A valid device location is required for radius filtering.' });
    }
    if (!['relevance', 'highest-rated', 'most-reviewed', 'recently-reviewed', 'distance'].includes(sortBy)) {
      return res.status(400).json({ message: 'Unsupported place sort.' });
    }
    if (sortBy === 'distance' && !hasOrigin) return res.status(400).json({ message: 'Distance sorting requires a valid device location.' });
    let rows = await collections.places.find({ status: 'published' }).limit(500).toArray();
    if (isProduction && process.env.LENS_ALLOW_PREVIEW_SEED !== 'true') {
      rows = rows.filter((place) => !isPreviewDataSource(place.dataSource));
    }
    const selected = [];
    const toMinutes = (value) => {
      const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
      return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    };
    const isOpenNow = (place, address, hours) => {
      if (!place.openingHoursVerifiedAt || !address?.timeZone) return null;
      if (place.operatingStatus === 'temporarily_closed' || place.operatingStatus === 'permanently_closed') return false;
      let parts;
      try {
        parts = new Intl.DateTimeFormat('en-US', { timeZone: address.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
      } catch { return null; }
      const part = (type) => parts.find((item) => item.type === type)?.value;
      const weekdayIndex = ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[part('weekday')];
      const nowMinutes = Number(part('hour')) * 60 + Number(part('minute'));
      const today = hours.find((item) => Number(item.weekday) === weekdayIndex);
      const previous = hours.find((item) => Number(item.weekday) === (weekdayIndex + 6) % 7);
      if (previous && !previous.isClosed && previous.closesNextDay) {
        const previousClose = toMinutes(previous.closesAt);
        if (previousClose !== null && nowMinutes < previousClose) return true;
      }
      if (!today || today.isClosed) return false;
      if (today.allDay) return true;
      const opens = toMinutes(today.opensAt);
      const closes = toMinutes(today.closesAt);
      if (opens === null || closes === null) return null;
      return today.closesNextDay ? (nowMinutes >= opens || nowMinutes < closes) : (nowMinutes >= opens && nowMinutes < closes);
    };
    const distanceBetween = (lat1, lon1, lat2, lon2) => {
      const radians = (value) => value * Math.PI / 180;
      const dLat = radians(lat2 - lat1); const dLon = radians(lon2 - lon1);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
      return 6371 * 2 * Math.asin(Math.sqrt(a));
    };
    const processPlace = async (place) => {
      const normalized = await publicPlace(place);
      const address = normalized.address?.[0] || {};
      const category = normalized.category?.[0] || {};
      const subcategory = normalized.subcategory?.[0] || {};
      if (filters.category && category.slug !== filters.category && subcategory.slug !== filters.category) return null;
      if (filters.subcategory && subcategory.slug !== filters.subcategory) return null;
      const locationText = `${address.neighbourhood || ''} ${address.locality || ''} ${address.district || ''} ${address.region || ''} ${address.addressLine1 || ''} ${address.countryName || ''} ${address.countryCode || ''}`.toLowerCase();
      if (filters.location && !locationText.includes(String(filters.location).toLowerCase())) return null;
      if (filters.country && !`${address.countryCode || ''} ${address.countryName || ''}`.toLowerCase().includes(String(filters.country).toLowerCase())) return null;
      if (filters.price_level != null && filters.price_level !== '' && Number(normalized.price_level) !== Number(filters.price_level)) return null;
      const featureFilters = Array.isArray(filters.features) ? filters.features.map((value) => String(value).toLowerCase()) : [];
      const placeFeatures = (normalized.features || []).map((value) => String(value).toLowerCase());
      if (featureFilters.some((feature) => !placeFeatures.includes(feature))) return null;
      if (minRating !== null && (normalized.averageRating == null || normalized.averageRating < minRating)) return null;
      if (minReviews !== null && normalized.reviewCount < minReviews) return null;
      if (sortBy === 'highest-rated' && normalized.reviewCount < 3) return null;
      const hours = normalized.opening_hours || [];
      const openNow = filters.open_now == null || filters.open_now === '' ? null : isOpenNow(place, address, hours);
      if (filters.open_now === true && openNow !== true) return null;
      if (filters.open_now === false && !(openNow === false || ['temporarily_closed', 'permanently_closed'].includes(place.operatingStatus))) return null;
      let distanceKm = null;
      if (hasOrigin && address.latitude != null && address.longitude != null) {
        distanceKm = distanceBetween(originLatitude, originLongitude, Number(address.latitude), Number(address.longitude));
      }
      if (radiusKm !== null && (distanceKm === null || distanceKm > radiusKm)) return null;
      let reviews = [];
      let comments = [];
      if (terms.length) {
        const placeId = normalized.id;
        reviews = await collections.reviews.find({ placeId, status: 'published' }).toArray();
        if (reviews.length) comments = await collections.comments.find({ status: 'published', reviewId: { $in: reviews.map((item) => item._id) } }).toArray();
      }
      const searchText = [
        JSON.stringify(place), category.name, category.slug, subcategory.name, subcategory.slug,
        normalized.description, normalized.website_url, ...(place.alternateNames || []), ...(normalized.features || []),
        address.addressLine1, address.addressLine2, address.neighbourhood, address.locality, address.district,
        address.region, address.countryName, address.countryCode, normalized.price_level, normalized.operating_status,
        ...normalized.contacts.flatMap((item) => [item.kind, item.value]),
        ...hours.flatMap((item) => [item.weekday, item.opensAt, item.closesAt, item.isClosed ? 'closed' : 'open', item.allDay ? 'all day' : '']),
        ...reviews.flatMap((item) => [item.title, item.body]), ...comments.map((item) => item.body),
      ].filter((value) => value !== null && value !== undefined).join(' ').toLowerCase();
      if (terms.length && !terms.every((term) => searchText.includes(term))) return null;
      const exactName = query && normalized.name.toLowerCase() === query.toLowerCase();
      const nameStarts = query && normalized.name.toLowerCase().startsWith(query.toLowerCase());
      const nameContains = query && normalized.name.toLowerCase().includes(query.toLowerCase());
      const relevance = exactName ? 300 : nameStarts ? 200 : nameContains ? 100 : 0;
      return {
        id: normalized.id,
        slug: normalized.slug,
        name: normalized.name,
        description: normalized.description,
        website_url: normalized.website_url,
        category_id: normalized.category_id,
        category_slug: category.slug || '',
        category_name: category.name || '',
        subcategory_id: place.subcategoryId || null,
        subcategory_slug: subcategory.slug || '',
        subcategory_name: subcategory.name || '',
        country_code: address.countryCode || '',
        country_name: address.countryName || '',
        region: address.region || '',
        district: address.district || '',
        locality: address.locality || '',
        neighbourhood: address.neighbourhood || '',
        address_line1: address.addressLine1 || '',
        address_line2: address.addressLine2 || '',
        postal_code: address.postalCode || '',
        time_zone: address.timeZone || '',
        latitude: address.latitude ?? null,
        longitude: address.longitude ?? null,
        contacts: normalized.contacts,
        opening_hours: normalized.opening_hours,
        opening_hours_verified_at: normalized.opening_hours_verified_at,
        cover_image_url: normalized.cover_image_url,
        photos: normalized.photos,
        average_rating: normalized.averageRating,
        review_count: normalized.reviewCount,
        rating_distribution: {},
        last_reviewed_at: normalized.lastReviewedAt || null,
        price_level: normalized.price_level,
        features: normalized.features,
        operating_status: normalized.operating_status,
        verification_status: normalized.verification_status,
        data_source: normalized.data_source,
        data_source_url: normalized.data_source_url,
        is_preview: normalized.is_preview,
        created_at: normalized.created_at,
        updated_at: normalized.updated_at,
        distance_km: distanceKm,
        total_count: 0,
        search_match: null,
        _relevance: relevance,
      };
    };
    for (let offset = 0; offset < rows.length; offset += 25) {
      const batch = await Promise.all(rows.slice(offset, offset + 25).map(processPlace));
      selected.push(...batch.filter(Boolean));
    }
    selected.sort((a, b) => {
      if (sortBy === 'highest-rated') return (b.average_rating || 0) - (a.average_rating || 0) || b.review_count - a.review_count;
      if (sortBy === 'most-reviewed') return b.review_count - a.review_count || a.name.localeCompare(b.name);
      if (sortBy === 'recently-reviewed') return new Date(b.last_reviewed_at || 0) - new Date(a.last_reviewed_at || 0);
      if (sortBy === 'distance') return (a.distance_km ?? Number.POSITIVE_INFINITY) - (b.distance_km ?? Number.POSITIVE_INFINITY);
      return b._relevance - a._relevance || a.name.localeCompare(b.name);
    });
    const totalCount = selected.length;
    const slice = selected.slice(pageOffset, pageOffset + pageSize).map(({ _relevance, ...row }) => ({ ...row, total_count: totalCount }));
    return res.json(slice);
  }
  if (name === 'search_place_review_matches') {
    const placeIds = Array.isArray(req.body.target_place_ids) ? req.body.target_place_ids : [];
    const query = String(req.body.search_query || '').trim().toLowerCase();
    const terms = query.split(/\s+/).filter(Boolean);
    const matches = [];
    for (const placeId of placeIds) {
      const reviews = await collections.reviews.find({ placeId, status: 'published' }).toArray();
      for (const review of reviews) {
        if (terms.every((term) => `${review.title} ${review.body}`.toLowerCase().includes(term))) {
          matches.push({
            place_id: placeId,
            match_type: 'review',
            excerpt: `${review.body}`.replace(/\s+/g, ' ').slice(0, 180),
          });
          break;
        }
        const comments = await collections.comments.find({ reviewId: review._id, status: 'published' }).toArray();
        const comment = comments.find((item) => terms.every((term) => item.body.toLowerCase().includes(term)));
        if (comment) {
          matches.push({
            place_id: placeId,
            match_type: 'comment',
            excerpt: comment.body.replace(/\s+/g, ' ').slice(0, 180),
          });
          break;
        }
      }
    }
    return res.json(matches);
  }
  if (name === 'suggest_places') {
    const query = String(req.body.search_query || '').trim();
    if (query.length < 2) return res.json([]);
    const safePattern = escapeRegex(query);
    const rows = await collections.places.find({
      status: 'published',
      $or: [
        { name: { $regex: safePattern, $options: 'i' } },
        { alternateNames: { $elemMatch: { $regex: safePattern, $options: 'i' } } },
      ],
    }).limit(Number(req.body.max_results || 6)).toArray();
    const suggestions = [];
    for (const place of rows) {
      const address = await collections.addresses.findOne({ placeId: place._id.toHexString() });
      const category = await collections.categories.findOne({ _id: toObjectId(place.categoryId) });
      const subcategory = place.subcategoryId ? await collections.categories.findOne({ _id: toObjectId(place.subcategoryId) }) : null;
      suggestions.push({
        id: place._id.toHexString(),
        slug: place.slug,
        name: place.name,
        category_name: category?.name || '',
        subcategory_name: subcategory?.name || '',
        locality: address?.locality || '',
        district: address?.district || '',
        region: address?.region || '',
        country_name: address?.countryName || '',
      });
    }
    return res.json(suggestions);
  }
  if (name === 'submit_place_contribution') {
    req.body = {
      placeData: req.body.place_data || req.body.placeData,
      reviewData: req.body.review_data || req.body.reviewData,
    };
    const role = await roleForUser(req.authUser.id);
    if (['staff', 'moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Platform staff must use the internal place-management workflow.' });
    const placeData = req.body.placeData || {};
    const reviewData = req.body.reviewData || null;
    const nameText = String(placeData.name || '').trim();
    if (nameText.length < 2) return res.status(400).json({ message: 'Enter a place name.' });
    const countryCode = String(placeData.country_code || 'RW').trim().toUpperCase();
    const locality = String(placeData.locality || '').trim();
    const duplicateKey = `${nameText.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${countryCode}:${locality.toLowerCase()}`;
    if (await collections.submissions.findOne({ duplicateKey, status: 'pending' })) {
      return res.status(409).json({ message: 'This place is already waiting for moderation.' });
    }
    const result = await collections.submissions.insertOne({
      requesterId: req.authUser.id,
      candidateName: nameText,
      categoryId: placeData.category_id || null,
      subcategoryId: placeData.subcategory_id || null,
      description: String(placeData.description || '').slice(0, 5000),
      addressLine1: placeData.address_line1 || null,
      locality: locality || null,
      district: placeData.district || null,
      region: placeData.region || null,
      countryCode,
      countryName: placeData.country_name || null,
      latitude: placeData.latitude == null ? null : Number(placeData.latitude),
      longitude: placeData.longitude == null ? null : Number(placeData.longitude),
      websiteUrl: placeData.website_url || null,
      phone: placeData.phone || null,
      email: placeData.email || null,
      evidenceUrl: placeData.evidence_url || null,
      alternateNames: placeData.alternate_names || [],
      reviewTitle: reviewData?.title || null,
      reviewBody: reviewData?.body || null,
      reviewRating: reviewData?.rating ? Number(reviewData.rating) : null,
      reviewVisitDate: reviewData?.visit_date || null,
      reviewVisitPeriod: reviewData?.visit_period || null,
      reviewCriteria: reviewData?.criteria || {},
      status: 'pending',
      duplicateKey,
      createdAt: new Date(),
    });
    return res.status(201).json(result.insertedId.toHexString());
  }
  if (name === 'submit_review') {
    const placeId = String(req.body.target_place_id || '');
    const role = await roleForUser(req.authUser.id);
    if (['staff', 'moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Platform staff cannot submit public reviews.' });
    if (!await collections.places.findOne({ _id: toObjectId(placeId), status: 'published' })) {
      return res.status(404).json({ message: 'Published place not found.' });
    }
    const title = String(req.body.review_title || '').trim().slice(0, 160);
    const body = String(req.body.review_body || '').trim().slice(0, 5000);
    const rating = Number(req.body.experience_rating);
    const qualityError = validateReviewQuality(title, body);
    if (qualityError || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: qualityError || 'Select a whole-number rating from 1 to 5.' });
    }
    if (await collections.reviews.findOne({ placeId, authorId: req.authUser.id })) {
      return res.status(409).json({ message: 'You have already submitted a review for this place.' });
    }
    const reviewId = randomUUID();
    await collections.reviews.insertOne({
      _id: reviewId,
      placeId,
      authorId: req.authUser.id,
      title,
      body,
      overallRating: rating,
      visitDate: req.body.date_visited || null,
      visitPeriod: req.body.review_visit_period || null,
      status: 'pending',
      helpfulCount: 0,
      dislikeCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    if (req.body.criteria && typeof req.body.criteria === 'object') {
      const criteriaList = await collections.ratingCriteria.find({}).toArray();
      const bySlug = new Map(criteriaList.map((item) => [item.slug, item]));
      for (const [slug, val] of Object.entries(req.body.criteria)) {
        const crit = bySlug.get(slug);
        const numericVal = Number(val);
        if (crit && numericVal >= 1 && numericVal <= 5) {
          await collections.ratings.insertOne({
            _id: randomUUID(),
            reviewId,
            placeId,
            criterionId: crit._id,
            rating: numericVal,
            createdAt: new Date(),
          });
        }
      }
    }
    return res.status(201).json(reviewId);
  }
  if (name === 'record_review_decision') {
    const role = await roleForUser(req.authUser.id);
    if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
    const decision = req.body.decision;
    const reason = String(req.body.decision_reason || '').trim();
    const policyViolation = req.body.policy_violation;
    if (!['publish', 'remove'].includes(decision) || reason.length < 10
      || (decision === 'remove' && !reviewPolicyViolations.has(policyViolation))) {
      return res.status(400).json({ message: 'Choose a valid review decision and provide a reason of at least 10 characters.' });
    }
    const review = await collections.reviews.findOne({ _id: req.body.target_review_id });
    if (!review) return res.status(404).json({ message: 'Review not found.' });
    const status = decision === 'publish' ? 'published' : 'rejected';
    const reviewedAt = new Date();
    await collections.reviews.updateOne({ _id: review._id }, {
      $set: {
        status,
        moderatedBy: req.authUser.id,
        publishedAt: decision === 'publish' ? reviewedAt : null,
        updatedAt: reviewedAt,
        moderationNote: reason,
        policyViolation: decision === 'remove' ? policyViolation : null,
      },
    });
    await collections.reviewMedia.updateMany(
      { reviewId: review._id },
      { $set: { status: decision === 'publish' ? 'published' : 'hidden' } },
    );
    const modActionId = randomUUID();
    await collections.moderationActions.insertOne({
      _id: modActionId,
      actorId: req.authUser.id,
      subjectUserId: review.authorId,
      action: decision === 'publish' ? 'review_published' : 'review_removed',
      targetType: 'review',
      targetId: String(review._id),
      reason,
      createdAt: reviewedAt,
    });
    if (decision === 'publish' && review.authorId) {
      await collections.contributionEvents.insertOne({
        _id: randomUUID(),
        userId: review.authorId,
        placeId: review.placeId,
        eventType: 'review_published',
        createdAt: reviewedAt,
      });
    }
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: decision === 'publish' ? 'review_published' : 'review_rejected',
      entityType: 'reviews',
      entityId: String(review._id),
      reason,
      policyViolation: decision === 'remove' ? policyViolation : null,
      createdAt: reviewedAt,
    });
    const place = review.placeId ? await collections.places.findOne({ _id: toObjectId(review.placeId) || review.placeId }) : null;
    await createNotification({
      userId: review.authorId,
      actorId: req.authUser.id,
      kind: decision === 'publish' ? 'review_published' : 'review_moderation',
      title: decision === 'publish' ? 'Your review is published' : 'There is an update on your review',
      body: decision === 'publish' ? 'Your experience is now visible to the LENS community.' : reason,
      targetPath: decision === 'publish' ? `/places/${place?.slug || review.placeId || ''}` : '/profile',
      relatedId: `review-decision:${review._id}:${decision}`,
      emailPrefKey: 'email_review_updates',
      emailCtaLabel: decision === 'publish' ? 'View your review' : 'Open profile',
    });
    return res.json({ status });
  }
  if (name === 'decide_listing_submission') {
    const role = await roleForUser(req.authUser.id);
    if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
    const submissionType = req.body.submission_type;
    const decision = req.body.decision;
    const reason = String(req.body.decision_reason || '').trim();
    if (!['accepted', 'rejected'].includes(decision) || reason.length < 10) {
      return res.status(400).json({ message: 'Choose a valid listing decision and provide a reason of at least 10 characters.' });
    }

    if (submissionType === 'place_correction') {
      const corrId = String(req.body.submission_id || '');
      const correction = await collections.correctionRequests.findOne({ _id: corrId, status: 'pending' });
      if (!correction) return res.status(404).json({ message: 'Pending place correction not found.' });
      const reviewedAt = new Date();
      if (decision === 'accepted' && correction.requestedChanges) {
        const changes = correction.requestedChanges;
        const placeSet = { updatedAt: reviewedAt };
        if (changes.name) placeSet.name = String(changes.name);
        if (changes.description) placeSet.description = String(changes.description);
        if (changes.website_url) placeSet.websiteUrl = String(changes.website_url);
        if (changes.operating_status) placeSet.operatingStatus = String(changes.operating_status);
        if (Array.isArray(changes.features)) placeSet.features = changes.features;
        await collections.places.updateOne({ _id: toObjectId(correction.placeId) || correction.placeId }, { $set: placeSet });
        const addrSet = {};
        if (changes.address_line1) addrSet.addressLine1 = String(changes.address_line1);
        if (changes.neighbourhood) addrSet.neighbourhood = String(changes.neighbourhood);
        if (changes.locality) addrSet.locality = String(changes.locality);
        if (changes.district) addrSet.district = String(changes.district);
        if (changes.region) addrSet.region = String(changes.region);
        if (changes.country_name) addrSet.countryName = String(changes.country_name);
        if (changes.country_code) addrSet.countryCode = String(changes.country_code).toUpperCase();
        if (changes.latitude != null) addrSet.latitude = Number(changes.latitude);
        if (changes.longitude != null) addrSet.longitude = Number(changes.longitude);
        if (Object.keys(addrSet).length) {
          await collections.addresses.updateOne({ placeId: String(correction.placeId) }, { $set: addrSet });
        }
        if (correction.requesterId) {
          await collections.contributionEvents.insertOne({
            _id: randomUUID(),
            userId: correction.requesterId,
            placeId: String(correction.placeId),
            eventType: 'place_correction_accepted',
            createdAt: reviewedAt,
          });
        }
      }
      await collections.correctionRequests.updateOne({ _id: corrId }, {
        $set: { status: decision, reviewedBy: req.authUser.id, reviewedAt, reviewNote: reason },
      });
      await collections.audit.insertOne({
        _id: randomUUID(),
        actorId: req.authUser.id,
        action: decision === 'accepted' ? 'place_correction_accepted' : 'place_correction_rejected',
        entityType: 'place_correction_requests',
        entityId: corrId,
        reason,
        createdAt: reviewedAt,
      });
      if (correction.requesterId) {
        const place = await collections.places.findOne({ _id: toObjectId(correction.placeId) || correction.placeId });
        await createNotification({
          userId: correction.requesterId,
          actorId: req.authUser.id,
          kind: 'place_update',
          title: decision === 'accepted' ? 'Your place correction was accepted' : 'Update on your place correction',
          body: decision === 'accepted'
            ? `Thank you for keeping ${place?.name || 'this listing'} accurate. ${reason}`
            : reason,
          targetPath: place?.slug ? `/places/${place.slug}` : '/contributions',
          relatedId: `correction-decision:${corrId}`,
          emailPrefKey: 'email_place_updates',
          emailCtaLabel: decision === 'accepted' ? 'View place' : 'View contributions',
        });
      }
      return res.json({ status: decision });
    }

    if (submissionType !== 'place_suggestion') {
      return res.status(400).json({ message: 'This listing type is not supported by the Mongo moderation backend.' });
    }
    const submissionId = toObjectId(req.body.submission_id);
    const suggestion = submissionId ? await collections.submissions.findOne({ _id: submissionId, status: 'pending' }) : null;
    if (!suggestion) return res.status(404).json({ message: 'Pending place contribution not found.' });
    const reviewedAt = new Date();
    let placeId = null;
    let reviewId = null;
    if (decision === 'accepted') {
      const placeObjectId = new ObjectId();
      placeId = placeObjectId.toHexString();
      const slug = `${suggestion.candidateName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 130) || 'place'}-${placeId.slice(0, 8)}`;
      await collections.places.insertOne({
        _id: placeObjectId,
        slug,
        name: suggestion.candidateName,
        alternateNames: suggestion.alternateNames || [],
        categoryId: suggestion.categoryId,
        subcategoryId: suggestion.subcategoryId || null,
        description: suggestion.description || '',
        websiteUrl: suggestion.websiteUrl || '',
        status: 'published',
        createdBy: suggestion.requesterId,
        publishedBy: req.authUser.id,
        verificationStatus: 'unverified',
        dataSource: 'community_suggestion',
        dataSourceUrl: suggestion.evidenceUrl || suggestion.websiteUrl || '',
        features: [],
        operatingStatus: 'unknown',
        createdAt: suggestion.createdAt,
        updatedAt: reviewedAt,
      });
      await collections.addresses.insertOne({
        placeId,
        addressLine1: suggestion.addressLine1 || suggestion.locality || suggestion.candidateName,
        locality: suggestion.locality || '',
        district: suggestion.district || '',
        region: suggestion.region || '',
        countryCode: suggestion.countryCode,
        countryName: suggestion.countryName || '',
        timeZone: suggestion.timeZone || (suggestion.countryCode === 'RW' ? 'Africa/Kigali' : null),
        latitude: suggestion.latitude ?? null,
        longitude: suggestion.longitude ?? null,
      });
      const photos = await collections.suggestionMedia.find({ suggestionId: suggestion._id, status: 'pending' }).toArray();
      for (const [index, photo] of photos.entries()) {
        await collections.media.insertOne({
          _id: randomUUID(),
          placeId,
          objectPath: photo.objectPath,
          altText: photo.altText,
          mimeType: photo.mimeType,
          status: 'published',
          isCover: index === 0,
          createdBy: suggestion.requesterId,
          createdAt: photo.createdAt,
        });
      }
      await collections.suggestionMedia.updateMany(
        { suggestionId: suggestion._id, status: 'pending' },
        { $set: { status: 'published' } },
      );
      if (suggestion.reviewTitle) {
        reviewId = randomUUID();
        await collections.reviews.insertOne({
          _id: reviewId,
          placeId,
          authorId: suggestion.requesterId,
          title: suggestion.reviewTitle,
          body: suggestion.reviewBody,
          overallRating: suggestion.reviewRating,
          visitDate: suggestion.reviewVisitDate || null,
          visitPeriod: suggestion.reviewVisitPeriod || null,
          status: 'pending',
          helpfulCount: 0,
          dislikeCount: 0,
          originSuggestionId: suggestion._id.toHexString(),
          createdAt: reviewedAt,
          updatedAt: reviewedAt,
        });
      }
    } else {
      await collections.suggestionMedia.updateMany(
        { suggestionId: suggestion._id, status: 'pending' },
        { $set: { status: 'rejected' } },
      );
    }
    await collections.submissions.updateOne({ _id: suggestion._id, status: 'pending' }, {
      $set: {
        status: decision,
        createdPlaceId: placeId,
        linkedReviewId: reviewId,
        reviewedBy: req.authUser.id,
        reviewedAt,
        reviewNote: reason,
      },
    });
    await collections.audit.insertOne({
      _id: randomUUID(),
      actorId: req.authUser.id,
      action: decision === 'accepted' ? 'place_suggestion_accepted' : 'place_suggestion_rejected',
      entityType: 'place_suggestions',
      entityId: suggestion._id.toHexString(),
      reason,
      createdAt: reviewedAt,
    });
    const acceptedPlace = placeId ? await collections.places.findOne({ _id: toObjectId(placeId) || placeId }) : null;
    await createNotification({
      userId: suggestion.requesterId,
      actorId: req.authUser.id,
      kind: 'place_update',
      title: decision === 'accepted' ? 'Your place submission is published' : 'Update on your place submission',
      body: decision === 'accepted'
        ? `${suggestion.candidateName} is now live on LENS.`
        : reason,
      targetPath: decision === 'accepted' && acceptedPlace?.slug ? `/places/${acceptedPlace.slug}` : '/contributions',
      relatedId: `suggestion-decision:${suggestion._id.toHexString()}`,
      emailPrefKey: 'email_place_updates',
      emailCtaLabel: decision === 'accepted' ? 'View place' : 'View contributions',
    });
    return res.json({ status: decision, placeId, reviewId });
  }
  return res.status(404).json({ message: `RPC ${name} is not available in the Mongo backend.` });
});

app.post('/api/data/query', async (req, res) => {
  const { table, operation = 'select', order = null, range = null } = req.body || {};
  const filters = sanitizePlainValue(req.body?.filters) || {};
  const payload = sanitizePlainValue(req.body?.payload);
  const user = getUserFromRequest(req);
  try {
    if (operation === 'upsert') {
      if (!user) return res.status(401).json({ message: 'Sign in to continue.' });
      if (table === 'notification_preferences') {
        const allowedPrefKeys = [
          'in_app_helpful_votes',
          'in_app_replies',
          'in_app_follows',
          'email_review_updates',
          'email_replies',
          'email_place_updates',
          'product_announcements',
        ];
        const safePrefs = {};
        if (payload && typeof payload === 'object') {
          for (const key of allowedPrefKeys) {
            if (Object.hasOwn(payload, key)) safePrefs[key] = Boolean(payload[key]);
          }
        }
        await collections.notificationPreferences.updateOne(
          { userId: user.id },
          { $set: { ...safePrefs, userId: user.id, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
          { upsert: true },
        );
        return res.json({ data: [{ ...safePrefs, user_id: user.id }], error: null });
      }
      return res.status(400).json({ message: `Upsert for ${table} is not available in the Mongo backend.` });
    }
    if (operation === 'insert') {
      if (!user) return res.status(401).json({ message: 'Sign in to continue.' });
      if (table === 'review_media') {
        const review = await collections.reviews.findOne({ _id: String(payload.review_id), authorId: user.id });
        const upload = await ownedUpload(payload.object_path, user.id, 'review-media');
        const byteSize = Number(payload.byte_size);
        if (!review || review.status !== 'pending') return res.status(403).json({ message: 'Photos can only be attached to your pending review.' });
        if (!upload || !allowedImageTypes.has(payload.mime_type) || upload.mimeType !== payload.mime_type
          || byteSize !== upload.byteSize || byteSize < 1 || byteSize > 8 * 1024 * 1024) {
          return res.status(400).json({ message: 'Choose a valid JPG, PNG or WebP photo smaller than 8 MB.' });
        }
        if (await collections.reviewMedia.countDocuments({ reviewId: review._id }) >= 5) {
          return res.status(400).json({ message: 'A review can have no more than five photos.' });
        }
        await collections.reviewMedia.insertOne({
          _id: randomUUID(),
          reviewId: review._id,
          uploadedBy: user.id,
          objectPath: payload.object_path,
          mimeType: payload.mime_type,
          byteSize,
          status: 'pending',
          createdAt: new Date(),
        });
      } else if (table === 'place_suggestion_media') {
        const suggestionId = toObjectId(payload.suggestion_id);
        const suggestion = suggestionId ? await collections.submissions.findOne({
          _id: suggestionId,
          requesterId: user.id,
          status: 'pending',
        }) : null;
        const upload = await ownedUpload(payload.object_path, user.id, 'place-media');
        const byteSize = Number(payload.byte_size);
        const altText = String(payload.alt_text || '').trim();
        if (!suggestion) return res.status(403).json({ message: 'Photos can only be added to your pending place suggestion.' });
        if (!upload || !allowedImageTypes.has(payload.mime_type) || upload.mimeType !== payload.mime_type
          || byteSize !== upload.byteSize || byteSize < 1 || byteSize > 15 * 1024 * 1024
          || altText.length < 4 || altText.length > 240) {
          return res.status(400).json({ message: 'Choose a valid JPG, PNG or WebP photo and provide a short description.' });
        }
        if (await collections.suggestionMedia.countDocuments({ suggestionId: suggestion._id, status: 'pending' }) >= 5) {
          return res.status(400).json({ message: 'A place contribution can have no more than five photos.' });
        }
        await collections.suggestionMedia.insertOne({
          _id: randomUUID(),
          suggestionId: suggestion._id,
          uploadedBy: user.id,
          objectPath: payload.object_path,
          mimeType: payload.mime_type,
          byteSize,
          altText,
          status: 'pending',
          createdAt: new Date(),
        });
      } else if (table === 'place_correction_requests') {
        const placeId = String(payload.place_id || '');
        const changes = payload.requested_changes || {};
        if (!placeId || !Object.keys(changes).length) {
          return res.status(400).json({ message: 'Add at least one factual change for the moderation team to review.' });
        }
        const id = randomUUID();
        await collections.correctionRequests.insertOne({
          _id: id,
          placeId,
          requesterId: user.id,
          requestedChanges: changes,
          evidenceUrl: payload.evidence_url || null,
          status: 'pending',
          createdAt: new Date(),
        });
      } else if (table === 'saved_places') {
        await collections.saved.updateOne(
          { userId: user.id, placeId: payload.place_id },
          {
            $setOnInsert: { userId: user.id, placeId: payload.place_id, createdAt: new Date() },
            $set: { privateNote: payload.private_note || '' },
          },
          { upsert: true },
        );
      } else if (table === 'place_suggestions') {
        return res.status(400).json({ message: 'Use place submission API for community listings.' });
      } else if (table === 'reports') {
        const reportId = randomUUID();
        const createdAt = new Date();
        await collections.reports.insertOne({
          _id: reportId,
          reporterId: user.id,
          reviewId: payload.review_id || null,
          placeId: payload.place_id || null,
          commentId: payload.comment_id || null,
          reason: payload.reason,
          details: payload.details || '',
          evidenceUrl: payload.evidence_url || null,
          status: 'open',
          createdAt,
        });
        await collections.moderationCases.insertOne({
          _id: randomUUID(),
          reportId,
          status: 'open',
          resolution: null,
          createdAt,
          updatedAt: createdAt,
        });
      } else if (table === 'comments') {
        const reviewId = String(payload.review_id || '');
        const parentId = payload.parent_id ? String(payload.parent_id) : null;
        const body = String(payload.body || '').trim();
        if (body.length < 2 || body.length > 1000) {
          return res.status(400).json({ message: 'Comments must contain between 2 and 1000 characters.' });
        }
        const review = await collections.reviews.findOne({ _id: reviewId, status: 'published' });
        if (!review) return res.status(404).json({ message: 'Published review not found.' });
        if (parentId) {
          let parent = await collections.comments.findOne({
            _id: parentId,
            reviewId,
            status: 'published',
          });
          if (!parent) return res.status(400).json({ message: 'Replies must be attached to a published comment on this review.' });
          const visited = new Set();
          let parentDepth = 0;
          while (parent) {
            if (visited.has(parent._id)) return res.status(400).json({ message: 'This discussion thread is invalid.' });
            visited.add(parent._id);
            parentDepth += 1;
            if (!parent.parentId) break;
            parent = await collections.comments.findOne({
              _id: parent.parentId,
              reviewId,
              status: 'published',
            });
            if (!parent) return res.status(400).json({ message: 'Replies must stay inside a published discussion thread.' });
          }
          if (parentDepth >= 8) return res.status(400).json({ message: 'This discussion has reached its reply-depth limit.' });
        }
        await collections.comments.insertOne({
          _id: randomUUID(),
          reviewId,
          parentId,
          authorId: user.id,
          body,
          status: 'pending',
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      } else if (table === 'review_votes') {
        const reviewId = String(payload?.review_id || '');
        const review = await collections.reviews.findOne({ _id: reviewId, status: 'published' });
        if (!review) return res.status(404).json({ message: 'Published review not found.' });
        if (review.authorId === user.id) return res.status(403).json({ message: 'You cannot vote on your own review.' });
        const result = await collections.reviewVotes.updateOne(
          { reviewId, userId: user.id },
          { $setOnInsert: { reviewId, userId: user.id, vote: 'like', createdAt: new Date() } },
          { upsert: true },
        );
        if (result.upsertedCount) {
          await syncReviewVoteCounts(reviewId);
          if (review.authorId) {
            const place = review.placeId ? await collections.places.findOne({ _id: toObjectId(review.placeId) || review.placeId }) : null;
            await createNotification({
              userId: review.authorId,
              actorId: user.id,
              kind: 'helpful_vote',
              title: 'Someone found your review helpful',
              body: 'A community member marked your experience as helpful.',
              targetPath: place?.slug ? `/places/${place.slug}` : '/profile',
              relatedId: `${reviewId}:${user.id}`,
              prefKey: 'in_app_helpful_votes',
            });
          }
        }
      } else if (table === 'collections') {
        const now = new Date();
        const result = await collections.collections.insertOne({
          userId: user.id,
          name: payload.name,
          description: payload.description || '',
          isPublic: Boolean(payload.is_public),
          createdAt: now,
          updatedAt: now,
        });
        payload.id = normalizeId(result.insertedId);
        payload.created_at = now.toISOString();
      } else if (table === 'collection_items') {
        const collectionId = String(payload.collection_id || '');
        const placeId = String(payload.place_id || '');
        const coll = await collections.collections.findOne({ _id: toObjectId(collectionId) || collectionId, userId: user.id });
        if (!coll) return res.status(403).json({ message: 'You can only update your own collections.' });
        const existing = await collections.collectionItems.findOne({ collectionId, placeId });
        if (existing) return res.status(409).json({ code: '23505', message: 'This place is already in that collection.' });
        await collections.collectionItems.insertOne({
          _id: randomUUID(),
          collectionId,
          placeId,
          userId: user.id,
          addedAt: new Date(),
        });
      } else if (table === 'profile_follows') {
        const followedId = String(payload.followed_id || '');
        if (!followedId || followedId === user.id) return res.status(400).json({ message: 'Cannot follow this profile.' });
        const followResult = await collections.profileFollows.updateOne(
          { followerId: user.id, followedId },
          { $setOnInsert: { followerId: user.id, followedId, createdAt: new Date() } },
          { upsert: true },
        );
        if (followResult.upsertedCount) {
          const followerProfile = await collections.profiles.findOne({ _id: user.id });
          const followerName = followerProfile?.displayName || 'A LENS member';
          const followerPath = followerProfile?.handle ? `/profile/${followerProfile.handle}` : '/profile';
          await createNotification({
            userId: followedId,
            actorId: user.id,
            kind: 'new_follower',
            title: 'A contributor followed you',
            body: `${followerName} is following your public contributions.`,
            targetPath: followerPath,
            relatedId: user.id,
            prefKey: 'in_app_follows',
          });
        }
      } else if (table === 'profiles') {
        await collections.profiles.updateOne({ _id: user.id }, { $set: profileUpdates(payload) }, { upsert: false });
      } else {
        return res.status(400).json({ message: `Insert for ${table} is not available in the Mongo backend.` });
      }
      return res.json({ data: payload ? [payload] : [], error: null });
    }

    if (operation === 'delete') {
      if (!user) return res.status(401).json({ message: 'Sign in to continue.' });
      if (table === 'saved_places') {
        await collections.saved.deleteOne({ userId: user.id, placeId: filters.place_id });
      } else if (table === 'collections') {
        await collections.collections.deleteOne({ _id: toObjectId(filters.id) || filters.id, userId: user.id });
        await collections.collectionItems.deleteMany({ collectionId: String(filters.id), userId: user.id });
      } else if (table === 'collection_items') {
        await collections.collectionItems.deleteOne({ collectionId: String(filters.collection_id), placeId: String(filters.place_id), userId: user.id });
      } else if (table === 'profile_follows') {
        await collections.profileFollows.deleteOne({ followerId: user.id, followedId: String(filters.followed_id) });
      } else if (table === 'comments') {
        await collections.comments.deleteOne({ _id: filters.id, authorId: user.id });
      } else if (table === 'review_votes') {
        const result = await collections.reviewVotes.deleteOne({ reviewId: filters.review_id, userId: user.id });
        if (result.deletedCount) await syncReviewVoteCounts(String(filters.review_id));
      } else {
        return res.status(400).json({ message: `Delete for ${table} is not available in the Mongo backend.` });
      }
      return res.json({ data: [], error: null });
    }

    if (operation === 'update') {
      if (!user) return res.status(401).json({ message: 'Sign in to continue.' });
      if (table === 'profiles') {
        await collections.profiles.updateOne({ _id: user.id }, { $set: profileUpdates(payload) });
      } else if (table === 'saved_places') {
        await collections.saved.updateOne(
          { userId: user.id, placeId: String(filters.place_id || '') },
          { $set: { privateNote: String(payload?.private_note || '').slice(0, 2000) } },
        );
      } else if (table === 'collections') {
        const updates = { updatedAt: new Date() };
        if (payload.name !== undefined) updates.name = String(payload.name);
        if (payload.description !== undefined) updates.description = String(payload.description);
        if (payload.is_public !== undefined) updates.isPublic = Boolean(payload.is_public);
        await collections.collections.updateOne({ _id: toObjectId(filters.id) || filters.id, userId: user.id }, { $set: updates });
      } else if (table === 'notifications') {
        const notifFilter = { userId: user.id };
        if (filters.id) notifFilter._id = String(filters.id);
        if (filters['is:read_at'] === null) notifFilter.readAt = null;
        const parsedReadAt = payload?.read_at ? new Date(String(payload.read_at)) : new Date();
        const safeReadAt = Number.isNaN(parsedReadAt.getTime()) ? new Date() : parsedReadAt;
        await collections.notifications.updateMany(notifFilter, { $set: { readAt: safeReadAt } });
      } else {
        return res.status(400).json({ message: `Update for ${table} is not available in the Mongo backend.` });
      }
      return res.json({ data: [payload], error: null });
    }

    if (table === 'community_guidelines') {
      const guideline = await collections.guidelines.findOne({ status: 'published' }, { sort: { version: -1 } });
      return res.json({ data: guideline ? [{
        id: guideline._id,
        body: guideline.body,
        version: guideline.version,
        status: guideline.status,
        updated_at: guideline.updatedAt,
        created_at: guideline.createdAt,
      }] : [], error: null });
    }
    if (table === 'community_guideline_history') {
      const role = user ? await roleForUser(user.id) : null;
      const isAdmin = role === 'administrator';
      const rows = await collections.guidelineHistory.find({}).sort({ version: -1 }).limit(20).toArray();
      return res.json({ data: rows.map((row) => ({
        id: row._id,
        version: row.version,
        changed_by: isAdmin ? row.changedBy : null,
        reason: row.reason,
        created_at: row.createdAt,
      })), error: null });
    }
    if (table === 'platform_settings') {
      const role = user ? await roleForUser(user.id) : null;
      if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
      const rows = await collections.platformSettings.find({}).sort({ settingKey: 1 }).toArray();
      return res.json({ data: rows.map((row) => ({
        setting_key: row.settingKey,
        setting_value: row.settingValue,
        updated_at: row.updatedAt,
      })), error: null });
    }
    if (table === 'place_categories') {
      const role = user ? await roleForUser(user.id) : null;
      const isAdmin = role === 'administrator';
      const filter = {};
      if (filters.is_active !== undefined) filter.isActive = Boolean(filters.is_active);
      else if (!isAdmin) filter.isActive = true;
      if ('is:parent_id' in filters && filters['is:parent_id'] === null) filter.parentId = null;
      const rows = await collections.categories.find(filter).sort({ sortOrder: 1, name: 1 }).toArray();
      return res.json({ data: rows.map((row) => ({
        id: row._id.toHexString(),
        parent_id: row.parentId || null,
        slug: row.slug,
        name: row.name,
        icon_key: row.iconKey,
        theme_key: row.themeKey,
        sort_order: row.sortOrder ?? 10,
        is_active: row.isActive !== false,
      })), error: null, count: rows.length });
    }
    if (table === 'rating_criteria') {
      const filter = {};
      if (filters.is_active !== undefined) filter.isActive = Boolean(filters.is_active);
      if (filters['!slug']) filter.slug = { $ne: String(filters['!slug']) };
      if (filters.category_id) filter.categoryId = String(filters.category_id);
      else if ('is:category_id' in filters && filters['is:category_id'] === null) filter.categoryId = null;
      const rows = await collections.ratingCriteria.find(filter).sort({ sortOrder: 1, label: 1 }).toArray();
      return res.json({ data: rows.map((row) => ({
        id: row._id,
        category_id: row.categoryId || null,
        slug: row.slug,
        label: row.label,
        sort_order: row.sortOrder ?? 1,
        is_active: row.isActive !== false,
      })), error: null });
    }
    if (table === 'place_rating_summaries') {
      const placeId = String(filters.place_id || '');
      if (!placeId) return res.json({ data: [], error: null });
      const reviews = await collections.reviews.find({ placeId, status: 'published' }).toArray();
      if (!reviews.length) return res.json({ data: [], error: null });
      const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      let sum = 0;
      for (const r of reviews) {
        const score = Math.min(5, Math.max(1, Math.round(Number(r.overallRating) || 0)));
        counts[score] = (counts[score] || 0) + 1;
        sum += Number(r.overallRating) || 0;
      }
      return res.json({
        data: [{
          place_id: placeId,
          average_rating: Number((sum / reviews.length).toFixed(2)),
          review_count: reviews.length,
          rating_1_count: counts[1],
          rating_2_count: counts[2],
          rating_3_count: counts[3],
          rating_4_count: counts[4],
          rating_5_count: counts[5],
        }],
        error: null,
      });
    }
    if (table === 'review_criterion_summaries') {
      const placeId = String(filters.place_id || '');
      if (!placeId) return res.json({ data: [], error: null });
      const publishedReviews = await collections.reviews.find({ placeId, status: 'published' }).toArray();
      const publishedIds = new Set(publishedReviews.map((r) => r._id));
      if (!publishedIds.size) return res.json({ data: [], error: null });
      const ratingRows = await collections.ratings.find({ placeId }).toArray();
      const grouped = new Map();
      for (const row of ratingRows) {
        if (!publishedIds.has(row.reviewId)) continue;
        const entry = grouped.get(row.criterionId) || { sum: 0, count: 0 };
        entry.sum += Number(row.rating) || 0;
        entry.count += 1;
        grouped.set(row.criterionId, entry);
      }
      const criteriaRows = await collections.ratingCriteria.find({}).toArray();
      const byId = new Map(criteriaRows.map((c) => [c._id, c]));
      const summaries = [];
      for (const [criterionId, stat] of grouped.entries()) {
        const crit = byId.get(criterionId);
        if (!crit) continue;
        summaries.push({
          criterion_id: criterionId,
          slug: crit.slug,
          label: crit.label,
          average_rating: Number((stat.sum / stat.count).toFixed(2)),
          review_count: stat.count,
        });
      }
      summaries.sort((a, b) => a.label.localeCompare(b.label));
      return res.json({ data: summaries, error: null });
    }
    if (table === 'places') {
      const role = user ? await roleForUser(user.id) : null;
      const isStaff = ['staff', 'moderator', 'administrator'].includes(role);
      const canViewNonPublic = ['moderator', 'administrator'].includes(role);
      const filter = {};
      if (canViewNonPublic && filters.status && ['draft', 'published', 'suspended', 'archived'].includes(String(filters.status))) {
        filter.status = String(filters.status);
      } else {
        filter.status = 'published';
      }
      if (filters.id) filter._id = toObjectId(filters.id) || String(filters.id);
      if (filters.slug) filter.slug = String(filters.slug);
      const limit = Math.min(500, Math.max(1, Number(range?.end != null ? (range.end - (range.start || 0) + 1) : 200)));
      let rows = await collections.places.find(filter).sort({ updatedAt: -1 }).limit(limit).toArray();
      if (!isStaff && isProduction && process.env.LENS_ALLOW_PREVIEW_SEED !== 'true') {
        rows = rows.filter((place) => !isPreviewDataSource(place.dataSource));
      }
      return res.json({ data: await Promise.all(rows.map(publicPlace)), error: null, count: rows.length });
    }
    if (table === 'profiles') {
      const role = user ? await roleForUser(user.id) : null;
      if (filters.id || filters.handle) {
        const profile = filters.id
          ? await collections.profiles.findOne({ _id: String(filters.id) })
          : await collections.profiles.findOne({ handle: String(filters.handle) });
        if (!profile || (!profile.isPublic && profile._id !== user?.id && !['moderator', 'administrator'].includes(role))) {
          return res.json({ data: null, error: null });
        }
        return res.json({ data: {
          id: profile._id,
          handle: profile.handle,
          display_name: profile.displayName,
          bio: profile.bio || '',
          avatar_path: profile.avatarPath || null,
          is_public: profile.isPublic,
          created_at: profile.createdAt || null,
        }, error: null });
      }
      if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
      const rows = await collections.profiles.find({}).sort({ createdAt: -1 }).limit(200).toArray();
      const data = await Promise.all(rows.map(async (profile) => {
        const roles = await collections.roles.find({ userId: profile._id }).toArray();
        return {
          id: profile._id,
          handle: profile.handle,
          display_name: profile.displayName,
          user_roles: roles.map((r) => ({ role: r.role })),
        };
      }));
      return res.json({ data, error: null });
    }
    if (table === 'profile_locations') {
      if (!user) return res.json({ data: null, error: null });
      const loc = await collections.profileLocations.findOne({ userId: user.id });
      const profile = !loc ? await collections.profiles.findOne({ _id: user.id }) : null;
      const result = loc
        ? { general_location: loc.generalLocation || '', share_location: Boolean(loc.shareLocation) }
        : profile
          ? { general_location: profile.generalLocation || '', share_location: Boolean(profile.showLocation) }
          : null;
      return res.json({ data: result, error: null });
    }
    if (table === 'profile_follows') {
      if (!user) return res.json({ data: null, error: null });
      const row = await collections.profileFollows.findOne({
        followerId: user.id,
        followedId: String(filters.followed_id || ''),
      });
      return res.json({ data: row ? { followed_id: row.followedId } : null, error: null });
    }
    if (table === 'user_achievements') {
      const userId = String(filters.user_id || '');
      if (!userId) return res.json({ data: [], error: null });
      const rows = await collections.userAchievements.find({ userId }).sort({ awardedAt: -1 }).toArray();
      return res.json({ data: rows.map((r) => ({ awarded_at: r.awardedAt, achievement: r.achievement })), error: null });
    }
    if (table === 'contribution_events') {
      const userId = String(filters.user_id || '');
      if (!userId) return res.json({ data: [], error: null });
      const rows = await collections.contributionEvents.find({ userId }).sort({ createdAt: -1 }).limit(10).toArray();
      const data = await Promise.all(rows.map(async (r) => {
        const place = r.placeId ? await collections.places.findOne({ _id: toObjectId(r.placeId) || r.placeId }) : null;
        return {
          event_type: r.eventType,
          created_at: r.createdAt,
          place: place ? { slug: place.slug, name: place.name } : null,
        };
      }));
      return res.json({ data, error: null });
    }
    if (table === 'user_roles') {
      if (!user) return res.status(401).json({ message: 'Sign in to continue.' });
      const targetUserId = filters.user_id ? String(filters.user_id) : '';
      const role = await roleForUser(user.id);
      if (!targetUserId || (targetUserId !== user.id && role !== 'administrator')) {
        return res.status(403).json({ message: 'You can only view your own account roles.' });
      }
      const rows = await collections.roles.find({ userId: targetUserId }).toArray();
      return res.json({ data: rows.map((row) => ({ role: row.role })), error: null });
    }
    if (table === 'comments') {
      const role = user ? await roleForUser(user.id) : null;
      const canModerate = ['moderator', 'administrator'].includes(role);
      const requestedReviewIds = filters['in:review_id'];
      const hasReviewFilter = filters.review_id || (Array.isArray(requestedReviewIds) && requestedReviewIds.length > 0);
      if (!canModerate && !hasReviewFilter) {
        return res.status(400).json({ message: 'A review is required to load its public discussion.' });
      }
      if (filters.status && !['pending', 'published', 'hidden', 'removed'].includes(filters.status)) {
        return res.status(400).json({ message: 'Unsupported comment status.' });
      }
      if (!canModerate && filters.status && filters.status !== 'published') {
        return res.status(403).json({ message: 'Only moderators can view unpublished comments.' });
      }
      const filter = {
        status: canModerate ? (filters.status || 'published') : 'published',
      };
      const reviewIds = requestedReviewIds;
      if (Array.isArray(reviewIds)) filter.reviewId = { $in: reviewIds.map(String) };
      else if (filters.review_id) filter.reviewId = String(filters.review_id);
      if (filters.parent_id) filter.parentId = String(filters.parent_id);
      const start = Math.max(0, Number(range?.start) || 0);
      const limit = Math.min(500, Math.max(1, Number(range?.end) - start + 1 || 100));
      const rows = await collections.comments.find(filter)
        .sort({ createdAt: order?.ascending === false ? -1 : 1 })
        .skip(start)
        .limit(limit)
        .toArray();
      const data = await Promise.all(rows.map(async (row) => {
        const [profile, review] = await Promise.all([
          row.authorId ? collections.profiles.findOne({ _id: row.authorId }) : null,
          collections.reviews.findOne({ _id: row.reviewId }),
        ]);
        return {
          id: row._id,
          review_id: row.reviewId,
          parent_id: row.parentId || null,
          author_id: row.authorId || null,
          body: row.body,
          status: row.status,
          created_at: row.createdAt,
          author: profile ? { handle: profile.handle, display_name: profile.displayName } : null,
          review: review ? { title: review.title } : null,
        };
      }));
      return res.json({ data, error: null, count: data.length });
    }
    if (table === 'place_suggestions') {
      const role = user ? await roleForUser(user.id) : null;
      if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
      const status = filters.status || 'pending';
      const rows = await collections.submissions.find({ status }).sort({ createdAt: 1 }).limit(range?.end - range?.start + 1 || 100).toArray();
      const data = await Promise.all(rows.map(async (row) => {
        const category = row.categoryId ? await collections.categories.findOne({ _id: toObjectId(row.categoryId) }) : null;
        const subcategory = row.subcategoryId ? await collections.categories.findOne({ _id: toObjectId(row.subcategoryId) }) : null;
        const media = await collections.suggestionMedia.find({ suggestionId: row._id, status: 'pending' }).toArray();
        return {
          id: row._id.toHexString(),
          candidate_name: row.candidateName,
          description: row.description || '',
          website_url: row.websiteUrl || '',
          evidence_url: row.evidenceUrl || '',
          address_line1: row.addressLine1 || '',
          locality: row.locality || '',
          district: row.district || '',
          region: row.region || '',
          country_code: row.countryCode || '',
          country_name: row.countryName || '',
          created_at: row.createdAt,
          category: category ? { name: category.name } : null,
          subcategory: subcategory ? { name: subcategory.name } : null,
          media: media.map((item) => ({
            object_path: item.objectPath,
            alt_text: item.altText,
            mime_type: item.mimeType,
          })),
        };
      }));
      return res.json({ data, error: null, count: data.length });
    }
    if (table === 'place_correction_requests') {
      const role = user ? await roleForUser(user.id) : null;
      if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
      const status = filters.status || 'pending';
      const rows = await collections.correctionRequests.find({ status }).sort({ createdAt: 1 }).limit(100).toArray();
      const data = await Promise.all(rows.map(async (row) => {
        const place = await collections.places.findOne({ _id: toObjectId(row.placeId) || row.placeId });
        return {
          id: row._id,
          requested_changes: row.requestedChanges || {},
          evidence_url: row.evidenceUrl || '',
          created_at: row.createdAt,
          place: place ? { name: place.name, slug: place.slug } : null,
        };
      }));
      return res.json({ data, error: null, count: data.length });
    }
    if (table === 'moderation_cases') {
      const role = user ? await roleForUser(user.id) : null;
      if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Moderator access required.' });
      const filter = {};
      if (Array.isArray(filters['in:status'])) filter.status = { $in: filters['in:status'].map(String) };
      const rows = await collections.moderationCases.find(filter).sort({ createdAt: 1 }).limit(100).toArray();
      const data = await Promise.all(rows.map(async (row) => {
        const report = await collections.reports.findOne({ _id: row.reportId });
        let review = null;
        let place = null;
        let comment = null;
        if (report?.reviewId) review = await collections.reviews.findOne({ _id: report.reviewId });
        if (report?.placeId) place = await collections.places.findOne({ _id: toObjectId(report.placeId) || report.placeId });
        if (report?.commentId) comment = await collections.comments.findOne({ _id: report.commentId });
        return {
          id: row._id,
          status: row.status,
          resolution: row.resolution,
          created_at: row.createdAt,
          report: report ? {
            id: report._id,
            reason: report.reason,
            details: report.details,
            evidence_url: report.evidenceUrl || null,
            additional_information: report.additionalInformation || null,
            review_id: report.reviewId || null,
            place_id: report.placeId || null,
            comment_id: report.commentId || null,
            review: review ? {
              id: review._id,
              title: review.title,
              body: review.body,
              overall_rating: review.overallRating,
              author_id: review.authorId,
            } : null,
            place: place ? { name: place.name } : null,
            comment: comment ? { body: comment.body } : null,
          } : null,
        };
      }));
      return res.json({ data, error: null, count: data.length });
    }
    if (table === 'moderation_appeals') {
      const role = user ? await roleForUser(user.id) : null;
      const isMod = ['moderator', 'administrator'].includes(role);
      const filter = {};
      if (filters.appellant_id) {
        if (filters.appellant_id !== user?.id && !isMod) return res.status(403).json({ message: 'Forbidden.' });
        filter.appellantId = String(filters.appellant_id);
      } else if (!isMod) {
        return res.status(403).json({ message: 'Moderator access required.' });
      }
      if (filters.status) filter.status = String(filters.status);
      const rows = await collections.moderationAppeals.find(filter).sort({ createdAt: order?.ascending === false ? -1 : 1 }).limit(100).toArray();
      const data = await Promise.all(rows.map(async (row) => {
        const action = await collections.moderationActions.findOne({ _id: row.actionId });
        return {
          id: row._id,
          action_id: row.actionId,
          appellant_id: row.appellantId,
          appeal_reason: row.appealReason,
          evidence_url: row.evidenceUrl || null,
          status: row.status,
          decision_note: row.decisionNote || null,
          created_at: row.createdAt,
          decided_at: row.decidedAt || null,
          action: action ? {
            action: action.action,
            target_type: action.targetType,
            target_id: action.targetId,
            reason: action.reason,
          } : null,
        };
      }));
      return res.json({ data, error: null, count: data.length });
    }
    if (table === 'moderation_actions') {
      const role = user ? await roleForUser(user.id) : null;
      if (!['moderator', 'administrator'].includes(role)) return res.status(403).json({ message: 'Administrator or moderator access required.' });
      const rows = await collections.moderationActions.find({}).sort({ createdAt: -1 }).limit(50).toArray();
      return res.json({ data: rows.map((row) => ({
        id: row._id,
        actor_id: row.actorId,
        subject_user_id: row.subjectUserId || null,
        action: row.action,
        target_type: row.targetType,
        target_id: row.targetId,
        reason: row.reason,
        created_at: row.createdAt,
      })), error: null });
    }
    if (table === 'audit_logs') {
      const role = user ? await roleForUser(user.id) : null;
      if (role !== 'administrator') return res.status(403).json({ message: 'Administrator access required.' });
      const rows = await collections.audit.find({}).sort({ createdAt: -1 }).limit(50).toArray();
      return res.json({ data: rows.map((row) => ({
        id: row._id?.toHexString?.() || row._id,
        actor_id: row.actorId || null,
        action: row.action,
        entity_type: row.entityType,
        entity_id: row.entityId || null,
        changed_fields: row.changedFields || [],
        reason: row.reason || '',
        created_at: row.createdAt,
      })), error: null });
    }
    if (table === 'saved_places') {
      if (!user) return res.json({ data: [], error: null });
      if (filters.user_id && filters.user_id !== user.id) return res.json({ data: [], error: null });
      const rows = await collections.saved.find({ userId: user.id }).toArray();
      return res.json({ data: rows.map((row) => ({ place_id: row.placeId, private_note: row.privateNote || '' })), error: null });
    }
    if (table === 'reviews') {
      const filter = {};
      if (filters.place_id) filter.placeId = filters.place_id;
      if (filters.author_id) filter.authorId = filters.author_id;
      if (filters.id) filter._id = filters.id;
      if (filters.overall_rating != null) filter.overallRating = Number(filters.overall_rating);
      if (filters.status) filter.status = filters.status;
      const role = user ? await roleForUser(user.id) : null;
      const canViewPendingMedia = ['moderator', 'administrator'].includes(role);
      if (!canViewPendingMedia && (!user || filters.author_id !== user.id)) filter.status = 'published';

      const sortSpec = {};
      if (order?.column === 'helpful_count') sortSpec.helpfulCount = order.ascending ? 1 : -1;
      else if (order?.column === 'overall_rating') sortSpec.overallRating = order.ascending ? 1 : -1;
      else if (order?.column === 'created_at') sortSpec.createdAt = order.ascending ? 1 : -1;
      else {
        sortSpec.publishedAt = -1;
        sortSpec.createdAt = -1;
      }

      const start = Math.max(0, Number(range?.start) || 0);
      const limit = Math.min(200, Math.max(1, (range?.end != null ? Number(range.end) - start + 1 : 50)));
      const [totalCount, rows] = await Promise.all([
        collections.reviews.countDocuments(filter),
        collections.reviews.find(filter).sort(sortSpec).skip(start).limit(limit).toArray(),
      ]);
      const criteriaList = await collections.ratingCriteria.find({}).toArray();
      const criteriaById = new Map(criteriaList.map((c) => [c._id, c]));

      const data = await Promise.all(rows.map(async (row) => {
        const [profile, place, ratingRows, mediaRows] = await Promise.all([
          row.authorId ? collections.profiles.findOne({ _id: row.authorId }) : null,
          row.placeId ? collections.places.findOne({ _id: toObjectId(row.placeId) || row.placeId }) : null,
          collections.ratings.find({ reviewId: row._id }).toArray(),
          collections.reviewMedia.find({
            reviewId: row._id,
            ...(row.status === 'published'
              ? { status: 'published' }
              : (user?.id === row.authorId && !canViewPendingMedia ? { status: 'pending' } : {})),
          }).toArray(),
        ]);
        return {
          id: row._id,
          place_id: row.placeId,
          author_id: row.authorId,
          title: row.title,
          body: row.body,
          overall_rating: row.overallRating,
          visit_date: row.visitDate,
          visit_period: row.visitPeriod,
          edited_at: row.editedAt || null,
          status: row.status,
          helpful_count: row.helpfulCount || 0,
          dislike_count: row.dislikeCount || 0,
          published_at: row.publishedAt || null,
          created_at: row.createdAt,
          author: profile ? [{ handle: profile.handle, display_name: profile.displayName }] : [],
          place: place ? { slug: place.slug, name: place.name } : null,
          ratings: ratingRows.map((r) => {
            const crit = criteriaById.get(r.criterionId);
            return {
              rating: r.rating,
              criterion: crit ? { slug: crit.slug, label: crit.label } : null,
            };
          }),
          media: mediaRows.map((item) => ({
            id: item._id,
            object_path: item.objectPath,
            mime_type: item.mimeType,
            status: item.status,
          })),
        };
      }));
      return res.json({ data, error: null, count: totalCount });
    }
    if (table === 'collections') {
      const filter = {};
      if (filters.id) {
        filter._id = toObjectId(filters.id) || filters.id;
      } else if (filters.user_id) {
        if (filters.user_id !== user?.id) filter.isPublic = true;
        filter.userId = String(filters.user_id);
      } else {
        filter.isPublic = true;
      }
      const rows = await collections.collections.find(filter).sort({ createdAt: -1 }).limit(50).toArray();
      const visible = rows.filter((row) => row.isPublic || row.userId === user?.id);
      return res.json({ data: visible.map((row) => ({
        id: row._id?.toHexString?.() || String(row._id),
        name: row.name,
        description: row.description,
        is_public: row.isPublic,
        created_at: row.createdAt,
      })), error: null });
    }
    if (table === 'collection_items') {
      const filter = {};
      if (Array.isArray(filters['in:collection_id'])) {
        filter.collectionId = { $in: filters['in:collection_id'].map(String) };
      } else if (filters.collection_id) {
        filter.collectionId = String(filters.collection_id);
      }
      const rows = await collections.collectionItems.find(filter).sort({ addedAt: -1 }).toArray();
      const data = await Promise.all(rows.map(async (row) => {
        const coll = await collections.collections.findOne({ _id: toObjectId(row.collectionId) || row.collectionId });
        if (!coll || (!coll.isPublic && coll.userId !== user?.id)) return null;
        const place = await collections.places.findOne({ _id: toObjectId(row.placeId) || row.placeId, status: 'published' });
        return {
          collection_id: row.collectionId,
          place_id: row.placeId,
          added_at: row.addedAt,
          place: place ? {
            id: normalizeId(place._id),
            slug: place.slug,
            name: place.name,
            description: place.description || '',
            cover_image_url: place.coverImageUrl || '',
          } : null,
        };
      }));
      return res.json({ data: data.filter(Boolean), error: null });
    }
    if (table === 'notification_preferences') {
      if (!user) return res.json({ data: null, error: null });
      const preference = await collections.notificationPreferences.findOne({ userId: user.id });
      return res.json({ data: preference ? {
        user_id: preference.userId,
        in_app_helpful_votes: preference.in_app_helpful_votes !== false,
        in_app_replies: preference.in_app_replies !== false,
        in_app_follows: preference.in_app_follows !== false,
        email_review_updates: preference.email_review_updates !== false,
        email_replies: preference.email_replies !== false,
        email_place_updates: preference.email_place_updates === true,
        product_announcements: preference.product_announcements === true,
      } : null, error: null });
    }
    if (table === 'notifications') {
      if (!user) return res.json({ data: [], error: null });
      const rows = await collections.notifications.find({ userId: user.id }).sort({ createdAt: -1 }).limit(50).toArray();
      return res.json({ data: rows.map((row) => ({
        id: row._id,
        kind: row.kind,
        title: row.title,
        body: row.body,
        target_path: row.targetPath || null,
        read_at: row.readAt || null,
        created_at: row.createdAt,
      })), error: null });
    }
    return res.json({ data: [], error: null, count: 0 });
  } catch (error) {
    console.error('[LENS] Data query failed:', { table, operation, error: error?.message });
    res.status(500).json({ message: 'Database request failed.' });
  }
});

app.get('/api/user/notifications/unread-count', requireAuth, async (req, res) => {
  const count = await collections.notifications.countDocuments({ userId: req.authUser.id, readAt: null });
  res.json({ count });
});

app.use('/api/data', requireAuth, async (req, res) => {
  res.status(404).json({ message: 'Use the Mongo data query endpoint.' });
});

const uploadDir = path.resolve(process.env.LENS_UPLOAD_DIR || path.join(os.tmpdir(), 'lens-uploads'));
const useLocalTestObjectStorage = process.env.NODE_ENV === 'test'
  && process.env.LENS_USE_MOCK_DB === 'true'
  && !strictProduction;
const localTestObjectDir = path.join(uploadDir, '.test-object-storage');

async function putStoredObject({ Key, Body, ContentType }) {
  if (useLocalTestObjectStorage) {
    await mkdir(localTestObjectDir, { recursive: true });
    await writeFile(path.join(localTestObjectDir, path.basename(Key)), Body, { flag: 'w' });
    return {};
  }
  return r2Client.send(new PutObjectCommand({ Bucket: r2Bucket, Key, Body, ContentType }));
}

async function deleteStoredObject(Key) {
  if (useLocalTestObjectStorage) {
    try { await unlink(path.join(localTestObjectDir, path.basename(Key))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return {};
  }
  return r2Client.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key }));
}

async function getStoredObject(Key) {
  if (useLocalTestObjectStorage) {
    const filePath = path.join(localTestObjectDir, path.basename(Key));
    try { await readFile(filePath); }
    catch (error) { if (error.code === 'ENOENT') return { Body: null }; throw error; }
    return { Body: createReadStream(filePath) };
  }
  return r2Client.send(new GetObjectCommand({ Bucket: r2Bucket, Key }));
}

const storage = multer({
  dest: uploadDir,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, allowedImageTypes.has(file.mimetype)),
});

app.post('/api/uploads/:bucket/remove', requireAuth, async (req, res) => {
  const { bucket } = req.params;
  if (!['place-media', 'review-media', 'profile-photos'].includes(bucket)) {
    return res.status(400).json({ message: 'Unsupported image collection.' });
  }
  if (!Array.isArray(req.body.paths) || req.body.paths.length > 20) {
    return res.status(400).json({ message: 'Provide up to 20 image paths to remove.' });
  }
  const removed = [];
  for (const rawPath of req.body.paths) {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/uploads/') || rawPath.includes('..')) continue;
    const objectPath = rawPath;
    const upload = await collections.uploads.findOne({ _id: objectPath, userId: req.authUser.id, bucket });
    if (!upload) continue;
    const [placeMedia, suggestionMedia, reviewMedia] = await Promise.all([
      collections.media.findOne({ objectPath }),
      collections.suggestionMedia.findOne({ objectPath }),
      collections.reviewMedia.findOne({ objectPath }),
    ]);
    if (placeMedia?.status === 'published' || (suggestionMedia && suggestionMedia.status !== 'pending')
      || (reviewMedia && reviewMedia.status !== 'pending')) {
      return res.status(409).json({ message: 'Published photos cannot be removed through this upload request.' });
    }
    const targetPath = path.resolve(uploadDir, path.basename(String(upload.fileName || '')));
    if (!targetPath.startsWith(uploadDir + path.sep)) {
      return res.status(403).json({ message: 'Invalid upload file reference.' });
    }
    await deleteStoredObject(upload.fileName);

await removeStoredFile(targetPath);
    await Promise.all([
      collections.suggestionMedia.deleteOne({ objectPath, uploadedBy: req.authUser.id, status: 'pending' }),
      collections.reviewMedia.deleteOne({ objectPath, uploadedBy: req.authUser.id, status: 'pending' }),
      collections.uploads.deleteOne({ _id: objectPath, userId: req.authUser.id, bucket }),
    ]);
    removed.push({ path: objectPath });
  }
  return res.json({ data: removed });
});

app.post('/api/uploads/:bucket', requireAuth, (req, res, next) => {
  storage.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ message: 'Uploaded image exceeds the maximum allowed file size (15 MB).' });
    }
    return res.status(400).json({ message: 'Upload a valid JPG, PNG or WebP image.' });
  });
}, async (req, res) => {
  if (!['place-media', 'review-media', 'profile-photos'].includes(req.params.bucket)) {
    if (req.file) await removeStoredFile(req.file.path);
    return res.status(400).json({ message: 'Unsupported image collection.' });
  }
  if (!req.file) return res.status(400).json({ message: 'Upload a JPG, PNG or WebP image.' });
  if (req.params.bucket === 'review-media' && req.file.size > 8 * 1024 * 1024) {
    await removeStoredFile(req.file.path);
    return res.status(400).json({ message: 'Review photos must be smaller than 8 MB.' });
  }
  if (req.params.bucket === 'profile-photos' && req.file.size > 5 * 1024 * 1024) {
    await removeStoredFile(req.file.path);
    return res.status(400).json({ message: 'Profile photos must be smaller than 5 MB.' });
  }
  const contents = await readFile(req.file.path);
  if (imageMimeType(contents) !== req.file.mimetype) {
    await removeStoredFile(req.file.path);
    return res.status(400).json({ message: 'The uploaded file does not match its image type.' });
  }
  const extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[req.file.mimetype];
  const fileName = `${randomUUID()}${extension}`;
  const objectPath = `/uploads/${fileName}`;
  try {
    await putStoredObject({ Key: fileName, Body: contents, ContentType: req.file.mimetype });
  } catch (error) {
    await removeStoredFile(req.file.path);
    throw error;
  }
  try {
    await unlink(req.file.path);
    await collections.uploads.insertOne({
      _id: objectPath,
      fileName,
      userId: req.authUser.id,
      bucket: req.params.bucket,
      mimeType: req.file.mimetype,
      byteSize: req.file.size,
      createdAt: new Date(),
    });
  } catch (error) {
    await removeStoredFile(req.file.path);
    try {
      await deleteStoredObject(fileName);
    } catch (cleanupError) {
      console.error('[LENS] Failed to clean up R2 upload:', cleanupError);
    }
    throw error;
  }
  res.status(201).json({ path: objectPath, url: objectPath });
});

app.post('/api/uploads/:bucket/signed-url', async (req, res) => {
  const { bucket } = req.params;
  const objectPath = req.body?.path;
  if (!['place-media', 'review-media', 'profile-photos'].includes(bucket)) {
    return res.status(400).json({ message: 'Unsupported image collection.' });
  }
  if (typeof objectPath !== 'string' || !objectPath.startsWith('/uploads/') || objectPath.includes('..') || objectPath.includes('\\')) {
    return res.status(400).json({ message: 'Invalid image path.' });
  }
  const storedUpload = await collections.uploads.findOne({ _id: objectPath, bucket });
  if (!storedUpload) return res.status(404).json({ message: 'Uploaded image not found.' });
  const user = getUserFromRequest(req);
  const isPublic = bucket === 'place-media'
    ? Boolean(await collections.media.findOne({ objectPath, status: 'published' }))
    : bucket === 'review-media'
      ? Boolean(await collections.reviewMedia.findOne({ objectPath, status: 'published' }))
      : Boolean(await collections.profiles.findOne({ avatarPath: objectPath, isPublic: true }));
  const role = user ? await roleForUser(user.id) : null;
  const isOwner = user?.id === storedUpload.userId;
  const isModerator = ['moderator', 'administrator'].includes(role);
  if (!isPublic && !isOwner && !isModerator) return res.status(403).json({ message: 'You cannot view this image.' });
  const expires = Math.floor(Date.now() / 1000) + 30 * 60;
  const subject = isPublic ? 'public' : user.id;
  const signature = createHmac('sha256', jwtSecret)
    .update(`${bucket}:${objectPath}:${expires}:${subject}`)
    .digest('hex');
  const url = `/uploads/${encodeURIComponent(storedUpload.fileName)}?expires=${expires}&subject=${encodeURIComponent(subject)}&signature=${signature}`;
  return res.json({ signedUrl: url });
});

app.get('/uploads/:fileName', async (req, res) => {
  const rawName = String(req.params.fileName || '');
  if (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\') || path.basename(rawName) !== rawName) {
    return res.status(400).end();
  }
  const objectPath = `/uploads/${rawName}`;
  const upload = await collections.uploads.findOne({ _id: objectPath });
  if (!upload) return res.status(404).end();
  const isPublic = upload.bucket === 'place-media'
    ? Boolean(await collections.media.findOne({ objectPath, status: 'published' }))
    : upload.bucket === 'review-media'
      ? Boolean(await collections.reviewMedia.findOne({ objectPath, status: 'published' }))
      : upload.bucket === 'profile-photos'
        ? Boolean(await collections.profiles.findOne({ avatarPath: objectPath, isPublic: true }))
        : false;
  if (!isPublic) {
    const expires = Number(req.query.expires);
    const subject = String(req.query.subject || '');
    const suppliedSignature = Buffer.from(String(req.query.signature || ''), 'hex');
    const expectedSignature = Buffer.from(createHmac('sha256', jwtSecret)
      .update(`${upload.bucket}:${objectPath}:${expires}:${subject}`)
      .digest('hex'), 'hex');
    const signatureIsValid = suppliedSignature.length === expectedSignature.length
      && timingSafeEqual(suppliedSignature, expectedSignature);
    const signedAccessIsValid = Number.isSafeInteger(expires) && expires > Date.now() / 1000
      && subject !== 'public' && signatureIsValid;
    const role = signedAccessIsValid ? await roleForUser(subject) : null;
    if (!signedAccessIsValid || (upload.userId !== subject && !['moderator', 'administrator'].includes(role))) {
      return res.status(403).end();
    }
  }
  try {
    const result = await getStoredObject(upload.fileName);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    res.type(upload.mimeType);

    if (!result.Body) return res.status(404).end();

    return result.Body.pipe(res);
  } catch (error) {
    console.error('[LENS] R2 image retrieval failed:', error);
    return res.status(502).json({ message: 'Unable to retrieve image.' });
  }
});

app.get('/api/user/profile', requireAuth, async (req, res) => {
  const profile = await collections.profiles.findOne({ _id: req.authUser.id });
  res.json(profile ? {
    id: profile._id,
    handle: profile.handle,
    display_name: profile.displayName,
    bio: profile.bio || '',
    avatar_path: profile.avatarPath || null,
    is_public: profile.isPublic,
  } : null);
});

app.get('/api/user/saved', requireAuth, async (req, res) => {
  const rows = await collections.saved.find({ userId: req.authUser.id }).toArray();
  res.json(rows.map((row) => ({ place_id: row.placeId })));
});

app.post('/api/user/saved/:placeId', requireAuth, async (req, res) => {
  await collections.saved.updateOne(
    { userId: req.authUser.id, placeId: req.params.placeId },
    { $setOnInsert: { userId: req.authUser.id, placeId: req.params.placeId, createdAt: new Date() } },
    { upsert: true },
  );
  res.status(201).json({ success: true });
});

app.delete('/api/user/saved/:placeId', requireAuth, async (req, res) => {
  await collections.saved.deleteOne({ userId: req.authUser.id, placeId: req.params.placeId });
  res.json({ success: true });
});

app.use('/api', (_req, res) => res.status(404).json({ message: 'API endpoint not found.' }));

const distDir = path.resolve(import.meta.dirname, '../dist');
const publicAssetsDir = path.resolve(import.meta.dirname, '../public/assets');

app.get('/favicon.ico', (_req, res) => {
  res.sendFile(path.join(publicAssetsDir, 'favicon.ico'));
});

app.get('/robots.txt', (_req, res) => {
  const baseUrl = getAppUrl();
  res.type('text/plain').send(
    [
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/',
      'Disallow: /admin',
      'Disallow: /moderation',
      'Disallow: /settings',
      'Disallow: /account',
      'Disallow: /notifications',
      'Disallow: /contributions',
      'Disallow: /appeals',
      'Disallow: /saved',
      'Disallow: /write-review',
      'Disallow: /suggest-place',
      'Disallow: /auth/',
      `Sitemap: ${baseUrl}/sitemap.xml`,
    ].join('\n'),
  );
});

app.get('/sitemap.xml', async (_req, res) => {
  const baseUrl = getAppUrl();
  const staticPaths = [
    '/',
    '/explore',
    '/community',
    '/about',
    '/help',
    '/privacy',
    '/terms',
    '/guidelines',
    '/review-policy',
    '/moderation-policy',
    '/listing-corrections',
    '/appeals-policy',
  ];
  const places = await collections.places.find({ status: 'published' }, { projection: { slug: 1, updatedAt: 1 } }).toArray();
  const xmlEscape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    ...staticPaths.map((p) => `<url><loc>${xmlEscape(`${baseUrl}${p}`)}</loc><lastmod>${today}</lastmod><changefreq>${p === '/' || p === '/explore' ? 'daily' : 'monthly'}</changefreq></url>`),
    ...places.filter((p) => p.slug).map((p) => {
      const lastmod = p.updatedAt ? new Date(p.updatedAt).toISOString().slice(0, 10) : today;
      return `<url><loc>${xmlEscape(`${baseUrl}/places/${p.slug}`)}</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq></url>`;
    }),
  ];
  res.type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`,
  );
});

app.use('/assets', express.static(path.join(distDir, 'assets'), {
  immutable: true,
  maxAge: '1y',
}));

app.use(express.static(distDir, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/\.(svg|png|jpe?g|webp|ico|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  },
}));

const knownSpaExactPaths = new Set([
  '/',
  '/explore',
  '/community',
  '/saved',
  '/about',
  '/help',
  '/suggest-place',
  '/write-review',
  '/profile',
  '/settings',
  '/account',
  '/notifications',
  '/contributions',
  '/moderation',
  '/admin',
  '/appeals',
  '/sign-in',
  '/sign-up',
  '/forgot-password',
  '/reset-password',
  '/auth/callback',
  '/privacy',
  '/terms',
  '/guidelines',
  '/review-policy',
  '/moderation-policy',
  '/listing-corrections',
  '/appeals-policy',
]);

function isKnownSpaRoute(pathname) {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (knownSpaExactPaths.has(normalized.toLowerCase())) return true;
  if (/^\/places\/[^/]+(\/correct)?$/i.test(normalized)) return true;
  if (/^\/collections\/[^/]+$/i.test(normalized)) return true;
  if (/^\/profile\/[^/]+$/i.test(normalized)) return true;
  return false;
}

app.use(async (req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next();
  const indexPath = path.join(distDir, 'index.html');
  if (!isKnownSpaRoute(req.path)) {
    try {
      const html = await readFile(indexPath, 'utf8');
      const noIndexHtml = html.replace(
        '<meta name="robots" content="index,follow" />',
        '<meta name="robots" content="noindex,nofollow" />',
      );
      return res.status(404).setHeader('Cache-Control', 'no-cache').type('html').send(noIndexHtml);
    } catch {
      return res.status(404).sendFile(indexPath);
    }
  }
  return res.setHeader('Cache-Control', 'no-cache').sendFile(indexPath);
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('LENS request failed', { path: req.path, error });
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  return res.status(status).json({
    message: status === 500
      ? 'The LENS API encountered an internal error. Please try again; if it persists, contact LENS support.'
      : error.message,
  });
});

app.listen(port, host, () => {
  console.log(`LENS API listening on http://${host}:${port}`);
});
