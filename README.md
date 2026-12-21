# LENS

LENS is an independent place-discovery and public-review platform, starting with Rwanda. It is built with React and Vite and runs against an Express + MongoDB API by default (with optional Firebase Google Sign-In and optional Supabase backend mode).

## Run locally

```sh
bun install --frozen-lockfile   # or: npm install
cp .env.example .env
npm run build
npm start
```

The API server defaults to port **`3000`** (`PORT` takes precedence over `API_PORT`, both defaulting to `3000`). Both Vite's `server.proxy` and `preview.proxy` read `API_PORT` (falling back to `PORT`, then `3000`, or an explicit `VITE_API_PROXY_TARGET`) and forward `/api` and `/uploads` to `http://127.0.0.1:<port>`.

To run Vite separately from the API during local development:

```sh
API_PORT=3001 npm run dev:api
VITE_PORT=5173 API_PORT=3001 npx vite
```

MongoDB-backed uploads are stored in `public/uploads`. Back up this directory alongside MongoDB; pending photos remain private and are only served via short-lived HMAC-signed URLs to their uploader or authorized moderators until approved.

## Environment configuration & validation

Copy `.env.example` to `.env` and fill only the variables you need. `.env.example` is grouped into:

1. **Required production settings**: `NODE_ENV`, `APP_URL`, `VITE_PUBLIC_SITE_URL`, `LENS_ALLOWED_ORIGINS`, `MONGODB_URI`, `MONGODB_DATABASE`, `REQUIRE_MONGODB`, `LENS_JWT_SECRET` (minimum 32 random characters).
2. **Staff bootstrap settings** (used only by `npm run seed:mongo`): `LENS_ADMIN_EMAIL`, `LENS_ADMIN_PASSWORD`, `LENS_MODERATOR_EMAIL`, `LENS_MODERATOR_PASSWORD`, `LENS_ALLOW_STAFF_PASSWORD_RESET`.
3. **Optional integrations**: SMTP email delivery (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`), Google Sign-In (`VITE_GOOGLE_OAUTH_ENABLED`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, or Firebase config via `firebase-applet-config.json`), and optional Supabase mode (`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`).
4. **Runtime, port & local development settings**: `PORT`, `API_PORT`, `API_HOST`, `VITE_PORT`, `VITE_API_PROXY_TARGET`, `VITE_MONGO_API_ENABLED`, `VITE_MONGO_API_URL`, `LENS_STRICT_FRAME`, `LOCAL_AUTO_VERIFY` (ignored in production), and `LENS_TEST_MEMBER_PASSWORD` (local-only).

Validate `.env.example` and verify every environment variable read in the repo is documented (and contains no secrets or usable placeholder values):

```sh
npm run check:config
```

To also validate an active production environment (fails closed if required variables are missing, weak, loopback, or placeholder values):

```sh
node scripts/check-config.mjs --production
```

## Safe staff account bootstrap

There are **no default staff passwords** anywhere in this repository.

- In **production** (`NODE_ENV=production`):
  - The API server **never** auto-creates or resets staff accounts.
  - Set `REQUIRE_MONGODB=true` (or `LENS_STRICT_PRODUCTION=true`) to fail closed on startup if `LENS_JWT_SECRET` is missing/weak or `MONGODB_URI` is missing/unreachable. Without those flags (e.g., an initial Cloud Run preview deploy before secrets are wired), the server boots immediately on `PORT` using an ephemeral in-memory JWT secret and local store so health checks succeed while still keeping staff auto-seeding disabled.
  - `LOCAL_AUTO_VERIFY` is strictly ignored; email verification and email-address changes require SMTP delivery.
  - `npm run seed:mongo` fails closed unless `MONGODB_URI` is a remote (non-loopback) URI and `LENS_ADMIN_PASSWORD` and `LENS_MODERATOR_PASSWORD` are both provided, unique, at least 16 characters, and do not match known default or predictable passwords.
  - Re-running `npm run seed:mongo` **preserves existing staff passwords**. To deliberately rotate a staff password via the seed script, pass `LENS_ALLOW_STAFF_PASSWORD_RESET=true` explicitly for that single run and unset it immediately afterward.
- In **local development**:
  - Run `npm run seed:mongo` after setting strong, unique `LENS_ADMIN_PASSWORD` and `LENS_MODERATOR_PASSWORD` values (at least 12 characters) in `.env`.
  - `npm run seed:mongo:accounts` refuses to run in production or against any non-loopback `MONGODB_URI`, and requires explicit strong passwords from the environment. An optional `member@lens.place` test account is created only when `LENS_TEST_MEMBER_PASSWORD` is explicitly set.

## Google sign-in & transactional email

- **Firebase Google Sign-In**: When `firebase-applet-config.json` is present, the server verifies Firebase ID tokens against Google's RS256 public certificates (`POST /api/auth/firebase`), enforces `email_verified === true`, and rejects `googleSub` mismatches on existing accounts.
- **Direct Google OAuth 2.0 (optional)**: Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `APP_URL`, and register `<APP_URL>/auth/callback` in Google Cloud Console. State/nonce/PKCE cookies prevent CSRF and replay.
- **Transactional SMTP email**: Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` to enable signup verification, password recovery, one-time reauthentication codes, and contact-form forwarding. All HTML email templates escape dynamic values and reject non-HTTP(S) links.

## Validation, testing & CI

This repository commits `bun.lock`. Run the full clean-install validation pipeline locally:

```sh
npm run check:config       # Validates .env.example completeness & secret safety
npm run test:staff         # Verifies fail-closed staff bootstrap & no silent password resets
npm run test:api           # Runs API flow & security regression tests in an isolated temp store
npm run test:proxy         # Smoke-tests Vite proxy -> API server on separate ephemeral ports
npm run test:db            # Runs PGlite database migration, RLS, and moderation checks
npm run build              # Verifies production Vite build
```

`.github/workflows/ci.yml` executes clean dependency installation (`bun install --frozen-lockfile`), syntax checks, configuration validation, staff bootstrap tests, API security & flow tests, Vite proxy smoke test, database authorization checks, and the production build on every push and pull request.

## Connect Supabase (optional)

1. Install the [Supabase CLI](https://supabase.com/docs/guides/cli) and Docker, then run `supabase start` from the project directory.
2. Apply migrations locally with `supabase db reset`.
3. Set `VITE_MONGO_API_ENABLED=false`, `VITE_SUPABASE_URL`, and `VITE_SUPABASE_PUBLISHABLE_KEY` in `.env`. Never put a service-role key in `VITE_*` variables.
4. To deploy account deletion, configure `LENS_ALLOWED_ORIGINS` as a comma-separated list of exact deployed origins (fails closed when unset) and run `supabase functions deploy delete-account`. The function verifies the user JWT with Supabase Auth before trusting `auth_time`, requires the exact `DELETE MY ACCOUNT` confirmation phrase, removes uploaded files recursively (with bounded depth), records a security event, and deletes the Auth account.

## Application and security boundaries

- Strict CORS allowlisting rejects arbitrary origins with credentials. Cookie-authenticated state-changing `/api` requests enforce same-origin validation.
- Rate limiting protects the API globally, with tighter limits on authentication, password recovery, verification, reauthentication, account deletion, and contact routes.
- Public `/api/health` returns only `{ status: "ok", timestamp }`. Internal database, auth-mode, and email-provider status are never exposed there.
- New accounts always receive the ordinary `registered_user` role. Staff cannot submit public reviews or place suggestions. Reviews enforce quality validation, integer ratings (1–5), and moderation before publication.
- Public place endpoints only return `published` listings to non-staff callers. `user_roles` queries are restricted to the signed-in user's own roles or administrators.
- Mongo-backed file uploads verify magic bytes, enforce per-bucket size limits, confine paths inside the upload directory, and protect pending media behind short-lived HMAC-signed URLs.
- Account deletion detaches published reviews from the deleted identity, removes owned uploads and personal records, and records an audit event.
