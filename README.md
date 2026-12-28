# LENS — Place Discovery & Community Reviews

LENS is a full-stack place-discovery and community-review application built with React, Vite, Express, MongoDB, and optional Supabase support.

## Quick Overview

LENS supports two deployment modes:

1. **Local MongoDB Development** — runs the Express API (`server/index.mjs`) + built React frontend backed by MongoDB (or the local development store when `MONGODB_URI` is unset).
2. **Supabase-Backed Deployment** — serves the Vite SPA directly against Supabase Auth, PostgreSQL migrations (`supabase/migrations/`), Storage, and the `delete-account` Edge Function.

## Additional Documentation

- [Data Import & Verification Format](docs/DATA_IMPORT_AND_VERIFICATION.md)
- [Backup, Restore & Upload Operations](docs/BACKUP_AND_RESTORE.md)
- [Environment Template](.env.example)

## Available `package.json` Scripts

| Command | Purpose |
|---------|---------|
| `npm run dev` | Build frontend (`vite build`) and start Express API + static server (`server/index.mjs`) |
| `npm run dev:api` | Start Express API server only (`node server/index.mjs`) |
| `npm run dev:all` | Alias for `npm run dev` |
| `npm run start` | Start production server (`node server/index.mjs`) |
| `npm run build` | Production Vite build (`dist/`) |
| `npm run preview` | Build and serve via `server/index.mjs` |
| `npm run seed:mongo` | Seed MongoDB categories, staff accounts (requires strong unique passwords), and preview places outside prod |
| `npm run seed:mongo:accounts` | Local-only helper to seed test member accounts (refuses to run in production) |
| `npm run check:config` | Validate `.env.example` covers all env reads without secrets/placeholders |
| `npm run test:staff` | Verify staff bootstrap fail-closed protections |
| `npm run test:api` | Verify Express auth, CORS, validation, rate-limit, and upload security |
| `npm run test:proxy` | Smoke-test Vite proxy forwarding to the configured API port |
| `npm run test:data` | Verify preview data labeling and production data-source safeguards |
| `npm run test:backup` | Verify backup, SHA-256 verification, tamper detection, restore ordering, and orphan detection |
| `npm run test:notifications` | Verify all intended user notifications, preferences, deduplication, and no self-notifications |
| `npm run test:db` | Run database schema/RLS checks via PGlite |
| `npm run test:all` | Run all checks and automated test suites above |

---

## Guide 1: Local MongoDB Development

### Prerequisites

- **Node.js** 20+ (tested on Node 22)
- **npm** 10+ (or **Bun** 1.3+ for lockfile installs via `bun.lock`)
- **MongoDB** 6+ running locally (`mongodb://127.0.0.1:27017`) — optional for quick local UI testing, required when `REQUIRE_MONGODB=true`

### Exact Setup Steps

1. **Install dependencies**
   ```bash
   bun install --frozen-lockfile
   # or: npm install
   ```

2. **Create your `.env` from the validated template**
   ```bash
   cp .env.example .env
   npm run check:config
   ```

3. **Configure required local environment values in `.env`**
   ```env
   NODE_ENV=development
   APP_URL=http://127.0.0.1:3000
   VITE_PUBLIC_SITE_URL=http://127.0.0.1:3000
   LENS_ALLOWED_ORIGINS=http://127.0.0.1:3000,http://localhost:3000
   MONGODB_URI=mongodb://127.0.0.1:27017
   MONGODB_DATABASE=lens
   REQUIRE_MONGODB=false
   LENS_JWT_SECRET=<output of: openssl rand -hex 32>
   PORT=3000
   API_PORT=3000
   LOCAL_AUTO_VERIFY=true
   ```
   Optional integrations:
   - **Google Apps Script email delivery**: `LENS_EMAIL_WEB_APP_URL`, `LENS_EMAIL_SECRET` (the shared secret must remain private and be configured in the deployment host's secret settings)
   - **Direct Google OAuth**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `VITE_GOOGLE_OAUTH_ENABLED=true`
   - **Staff seeding** (`npm run seed:mongo`): `LENS_ADMIN_EMAIL`, `LENS_ADMIN_PASSWORD`, `LENS_MODERATOR_EMAIL`, `LENS_MODERATOR_PASSWORD` (unique, >= 12 chars locally, >= 16 chars in production; no default passwords exist)

4. **Seed MongoDB (when running against a real local MongoDB)**
   ```bash
   npm run seed:mongo
   ```
   Note: In production (`NODE_ENV=production`), sample `launch_seed` places are skipped unless `LENS_ALLOW_PREVIEW_SEED=true` is explicitly set.

5. **Build and start the application**
   ```bash
   npm run dev
   ```
   To run the Express API and Vite dev server separately with hot proxy forwarding:
   ```bash
   # Terminal 1
   API_PORT=3001 npm run dev:api
   # Terminal 2
   API_PORT=3001 VITE_PORT=5173 npx vite
   ```

### Common Local Failures

- **`EADDRINUSE` on port 3000**: Another process is bound to `3000`. Set `PORT=3001` (or stop the existing process).
- **Missing or weak `LENS_JWT_SECRET`**: Generate a unique 32+ character secret with `openssl rand -hex 32`.
- **`Missing staff bootstrap credentials`**: `npm run seed:mongo` refuses default or empty passwords. Set unique `LENS_ADMIN_PASSWORD` and `LENS_MODERATOR_PASSWORD` values.
- **Google sign-in or password reset disabled**: Expected until OAuth/SMTP environment variables are configured.
- **Sample listings flagged “Unverified sample listing”**: Intentional! Seeded/preview listings always report `is_preview: true` and `verification_status: "unverified"`.

### Local Smoke-Test Checklist

- [ ] `GET http://127.0.0.1:3000/api/health` returns `200` with `{"status":"ok",...}` (no internal config leaked).
- [ ] Run `npm run test:all` and confirm all suites pass.
- [ ] Open `/explore`, verify places render and preview records show the **Unverified sample listing** label.
- [ ] Register a new account at `/sign-up`, sign in at `/sign-in`, and sign out cleanly.
- [ ] Open `/notifications`, mark a notification read, and confirm the header Inbox badge updates.
- [ ] Restart the server and confirm data persists in MongoDB (or `.lens-data.json` when using the local store).

---

## Guide 2: Supabase-Backed Deployment

### Prerequisites

- A **Supabase** project (PostgreSQL + Auth + Storage + Edge Functions)
- **Node.js** 20+ and **Supabase CLI** (`supabase`)
- **Static hosting** (or Node host) serving the built `dist/` bundle with SPA fallback routing to `index.html`

### Exact Setup Steps

1. **Install dependencies and validate config**
   ```bash
   bun install --frozen-lockfile
   npm run check:config
   npm run test:db
   ```

2. **Link your Supabase project and push all migrations**
   ```bash
   supabase link --project-ref <your-project-ref>
   supabase db push
   ```
   Migrations in `supabase/migrations/` apply the full relational schema, Row-Level Security (RLS) policies, notification triggers, review lifecycle, community social graph, and administration RPCs.

3. **Deploy the account-deletion Edge Function**
   ```bash
   supabase functions deploy delete-account
   ```
   `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are supplied automatically by the Supabase Edge runtime. Never expose the service-role key to the browser or any `VITE_*` variable.

4. **Configure production frontend environment variables**
   Set these at build time in your host or CI environment (never commit real values):
   ```env
   NODE_ENV=production
   VITE_MONGO_API_ENABLED=false
   VITE_SUPABASE_URL=https://<your-project-ref>.supabase.co
   VITE_SUPABASE_PUBLISHABLE_KEY=<your-supabase-anon-or-publishable-key>
   VITE_PUBLIC_SITE_URL=https://<your-production-domain>
   ```

5. **Configure Auth & Storage in Supabase Dashboard**
   - **Authentication → URL Configuration**: Set Site URL to `https://<your-production-domain>` and add `https://<your-production-domain>/auth/callback` to Redirect URLs.
   - **Authentication → Email Templates / SMTP**: Configure a production transactional SMTP provider (SPF/DKIM/DMARC verified) for signup verification and password recovery.
   - **Authentication → Providers (optional)**: Enable Google OAuth and add your authorized redirect URI.
   - **Storage**: Verify `place-media`, `review-media`, and `profile-photos` buckets and policies exist from migrations.

6. **Build and deploy the SPA**
   ```bash
   npm run build
   ```
   Deploy `dist/` with fallback rewrites so routes like `/explore`, `/places/:slug`, `/sign-in`, `/auth/callback`, and `/notifications` resolve to `index.html`.

### Common Supabase Deployment Failures

- **App still calls `/api/...` instead of Supabase**: Ensure `VITE_MONGO_API_ENABLED=false` and both `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` were set *before* running `npm run build`.
- **Auth callback redirects fail or show expired link**: Add exact `https://<your-production-domain>/auth/callback` to Supabase Auth Redirect URLs.
- **Account deletion returns non-2xx**: Confirm `supabase functions deploy delete-account` succeeded and the user session is fresh.
- **Empty `/explore` page in production**: Production builds intentionally never fall back to static `src/data.js` sample listings. Import verified real records per [docs/DATA_IMPORT_AND_VERIFICATION.md](docs/DATA_IMPORT_AND_VERIFICATION.md).

### Place-management staff permissions

- Administrators can grant or revoke the separate `staff` role from **Admin → User management**.
- Staff accounts use `/staff` to create and immediately publish place listings, and to add or replace cover photos on published listings.
- Published-place data refreshes immediately after in-app listing actions and automatically revalidates every 60 seconds while a page is visible, so other open sessions pick up changes without a manual reload.
- Only administrators can remove an existing published place photo.
- The `staff` role does not grant moderation access. Staff cannot submit public place suggestions, create reviews, or publish reviews. Review moderation remains restricted to moderators and administrators.
- Apply the `20261228110000_lens_staff_place_manager_role.sql` migration before granting the role. The comprehensive search migration is `20261228120000_lens_comprehensive_place_search.sql`.
- Rwanda place-entry forms include all five provinces (including Kigali City) and the 30 districts; non-Rwanda submissions retain free-text regional fields.

### Supabase Smoke-Test Checklist

- [ ] `npm run test:db` and `npm run build` succeed cleanly.
- [ ] Sign up at `/sign-up`, receive verification email, confirm via `/auth/callback`, and sign in.
- [ ] Confirm `/forgot-password` and `/reset-password` send and accept recovery links.
- [ ] Submit a review and place suggestion; verify RLS blocks unauthorized edits and staff moderation queues work.
- [ ] Trigger a reply/helpful-vote/follow and confirm notifications appear in `/notifications` with unread badge updates.
- [ ] Verify account deletion removes personal data and detaches published reviews safely.

---

## Security & Production Safeguards

- **Staff accounts fail closed**: No default administrator or moderator passwords exist. `server/seed.mjs` and `server/seed-accounts.mjs` enforce strong unique secrets and never silently reset existing staff passwords.
- **CORS allowlist**: Credentialed requests require exact origins listed in `LENS_ALLOWED_ORIGINS` (no arbitrary origin reflection).
- **Preview data isolation**: `is_preview` and `verification_status: "unverified"` are enforced server-side and client-side for all sample/seed records. Production skips sample seeding unless `LENS_ALLOW_PREVIEW_SEED=true`.
- **Minimal `/api/health`**: Returns only `{ status, timestamp }`.
- **Escaped email templates**: Verification, recovery, reauth codes, and notification emails HTML-escape dynamic inputs and validate URL schemes.
