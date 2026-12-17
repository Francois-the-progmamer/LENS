# LENS

LENS is an independent place-discovery and public-review platform, starting with Rwanda. It is built with React and Vite and supports a local MongoDB API by default or a hosted Supabase project. With no backend selected, the app uses explicitly labeled preview data and does not fake successful authentication or submissions.

## Run locally

```sh
npm install
npm run dev
```

The development command starts both Vite and the MongoDB API. MongoDB must listen on `mongodb://127.0.0.1:27017`. Copy `.env.example` to `.env` to configure the local stack; the API and seed script load it automatically.

```sh
npm run seed:mongo
```

The optional seed command creates local staff accounts and sample places. The API starts on `http://127.0.0.1:8787`; both the development server and `npm run preview` proxy `/api` and `/uploads` to it. `npm start` serves the production build and API together.
Mongo-backed uploads are stored in `public/uploads`. Back up this directory with MongoDB; pending photos remain private and are only served to their uploader or authorized moderators until approved.

Set `VITE_PUBLIC_SITE_URL` to the deployed app's public HTTPS origin before building for launch (for example, `https://reviews.example.com`). Review-share links are disabled on localhost and private-network addresses so copied links never point to a recipient-inaccessible development server.

To create or refresh only the local test accounts, without changing sample places or categories, run:

```sh
npm run seed:mongo:accounts
```

Seeded local test accounts:

- Administrator: `admin@lens.place`
- Default password: `LensAdmin!2026`
- Moderator: `moderator@lens.place`
- Default password: `LensModeration!2026`
- Member: `member@lens.place`
- Default password: `LensMember!2026`

These are local-only test credentials; the member account is never seeded in production. Change the staff passwords and set a unique `LENS_JWT_SECRET` (at least 32 characters) before exposing the app outside your computer. For local Mongo development, `LOCAL_AUTO_VERIFY=true` enables test sign-ups without email delivery; otherwise new accounts remain unverified until an email provider is configured. The Mongo API does not send verification or password-recovery email. Production startup requires an explicit MongoDB URI and strong JWT secret, and rejects automatic local email verification. Production database seeding also requires explicit `LENS_ADMIN_PASSWORD` and `LENS_MODERATOR_PASSWORD` values (at least 12 characters). Set `LENS_ALLOWED_ORIGINS` to a comma-separated list of exact frontend origins; the API binds to `0.0.0.0` in production and `127.0.0.1` locally by default.

Create a production build with `npm run build`. Run the migration and database authorization checks with `npm run test:db` (uses PGlite and does not need a Supabase project).

The LENS logo variants and optical-lens symbols are in `public/assets`. The same identity is used by the SVG/PNG/ICO favicons, Apple touch icon and `public/site.webmanifest`.

## Connect Supabase

1. Install the [Supabase CLI](https://supabase.com/docs/guides/cli) and Docker, then run `supabase start` from the project directory.
2. Apply the migration locally with `supabase db reset`.
3. Copy `.env.example` to `.env`. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` from `supabase status` (or from the hosted project's API settings). These are the public client values; never use a service-role key in Vite environment variables.
4. Restart Vite after changing environment values. Local Auth is configured to require email confirmation. For hosted use, set the Auth site URL and redirect allowlist to the deployed site's trusted origins and configure SMTP for verification and password-recovery mail.
5. To deploy account deletion, configure `LENS_ALLOWED_ORIGINS` as a comma-separated list of exact deployed origins and run `supabase functions deploy delete-account`. Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to Edge Functions; do not expose either service key to the browser. The function requires a recently authenticated session and the exact `DELETE MY ACCOUNT` confirmation.

### Google sign-in

Google is intentionally disabled by default. Configure OAuth credentials in Google Cloud and enable the Google provider in the Supabase project's Auth settings, including the Supabase callback URL. Then set `VITE_GOOGLE_OAUTH_ENABLED=true` and restart the app. The button stays disabled unless the application flag is enabled; the hosted provider must also be enabled for sign-in to complete.

### First administrator

There is no public admin signup. After creating and verifying the first staff account, use the Supabase SQL Editor (or another trusted database-owner connection) to bootstrap its role:

```sql
insert into public.user_roles (user_id, role)
select id, 'administrator'
from auth.users
where lower(email) = lower('staff@example.com')
on conflict (user_id, role) do nothing;
```

Only an administrator can subsequently grant or revoke platform roles through the server-checked `set_user_role_with_reason` function, which requires an auditable reason. The supported roles are `registered_user`, `moderator` and `administrator`; business ownership or employment is not a platform role and grants no review, rating, ranking or moderation control.

## Application and security boundaries

- The SQL migration defines relational place, profile, review, rating, media, saved-place, collection, report, moderation, notification, contribution, role and audit data with constraints, indexes, triggers and row-level security.
- New accounts receive only the ordinary registered-user role. Verified members submit reviews through an atomic RPC; reviews remain pending until authorized moderation. Visitors can read published listings and reviews.
- A member can submit a missing place and an optional first-hand review draft together. The place suggestion is deduplicated and moderated first; acceptance creates a linked pending review attributed to the contributor. That review is separately moderated, and only its publication adds its rating to public aggregates.
- Public place search matches primary and alternate names, locations, and eligible published review/comment text. Pending, rejected and hidden contributions never enter public search; name/category/location matches rank ahead of community-content matches.
- Database policies—not hidden interface controls—enforce user ownership, private account data, review visibility, moderator actions and administrator access. Moderators can change review visibility only through a reason-recording decision function and cannot rewrite review text or ratings. Content removal requires a specific policy violation; negative criticism alone is never sufficient. Account restrictions are enforced for submissions, appeals are available, and audit records are append-only.
- Public policy pages explain review rating calculations, moderation grounds, factual listing corrections and the appeals process. The administration dashboard uses database-derived totals, provides access-controlled role, category, system-setting and history tools, and does not expose reviewer identities in overview metrics.
- Account deletion runs in a server-side Edge Function, removes the account's uploaded review files, records a security event and deletes the Auth account. Published reviews are retained without their former profile identity.
- Sample place content is explicitly marked as development preview data and is not live or verified. The privacy and terms pages are drafts and require operational and jurisdiction-specific legal review before public launch.

## Configuration not included

This repository does not contain a hosted Supabase project, production credentials, SMTP provider, Google OAuth credentials, deployed Edge Function or verified real place data. Hosted registration, email verification, password recovery, Google sign-in and deletion therefore require the setup above and must be tested in the target project before launch.

Place and category images use representative photography until a verified place photo is contributed. Members can attach genuine, unaltered building or place photos to suggestions and reviews; visible people or faces are not allowed, and all photos are moderated before publication. The Mongo API validates JPG, PNG and WebP file signatures, enforces upload size limits and uses short-lived signed URLs for private moderation images.
