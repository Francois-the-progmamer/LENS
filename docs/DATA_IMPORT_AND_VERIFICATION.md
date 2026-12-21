# Data Import and Verification Format

This document defines the schema, provenance rules, and verification lifecycle for loading place listings into LENS. Use real, independently sourced records for production imports; all examples below use abstract placeholder tokens rather than real-world place details.

## 1. Preview vs. Live Data Rules

- Allowed preview/development `data_source` values:
  - `preview`
  - `preview_seed`
  - `launch_seed`
- Any record whose `data_source` matches one of those values is **always**:
  - Exposed with `is_preview: true` by the API and frontend contexts.
  - Forced to `verification_status: "unverified"` (it can never be presented as `verified` or `community_listed`).
  - Returned with `opening_hours_verified_at: null`.
  - Labeled **“Unverified sample listing”** in the UI (`Home`, `Explore`, and place detail pages).
- In production (`NODE_ENV=production`):
  - `server/index.mjs` and `server/seed.mjs` skip seeding sample `launch_seed` places unless `LENS_ALLOW_PREVIEW_SEED=true` is explicitly set (for staging previews only).
  - Production frontend builds do not fall back to static `src/data.js` sample places when no backend is configured.

## 2. Allowed Enumerations

### `status`
- `draft` — internal staging record, not publicly visible.
- `published` — visible in search and detail routes.
- `suspended` — temporarily removed by moderation.
- `archived` — retired listing kept for historical audit.

### `verification_status`
- `unverified` — default for all new imports, community suggestions, and preview/seed records.
- `community_listed` — submitted or corroborated by community members without staff source verification.
- `verified` — independently confirmed by authorized LENS staff against a primary source (`data_source_url` required).
- `disputed` — flagged for factual review via correction requests or reports.

### `operating_status`
- `open`
- `temporarily_closed`
- `permanently_closed`
- `unknown`

### `data_source`
- Non-preview live sources: `community_suggestion`, `official_registry`, `partner_feed`, `licensed_dataset`, `manual_verified`.
- Preview/development-only sources (never use for verified live listings): `preview`, `preview_seed`, `launch_seed`.

## 3. Collection / Import Schema

Each listing consists of a primary `places` document plus linked child records sharing `placeId` (MongoDB string hex ID) or `place_id` (Supabase UUID).

### `places`
```json
{
  "slug": "<kebab-case-unique-slug>",
  "name": "<place-name>",
  "alternateNames": ["<optional-alternate-name>"],
  "categoryId": "<root-category-id>",
  "subcategoryId": "<optional-subcategory-id-or-null>",
  "description": "<concise-factual-description>",
  "websiteUrl": "https://<optional-official-domain>",
  "coverImageUrl": "<optional-approved-https-or-assets-path>",
  "status": "draft",
  "verificationStatus": "unverified",
  "dataSource": "<non-preview-source-key>",
  "dataSourceUrl": "https://<primary-source-url>",
  "features": ["<amenity-key>"],
  "priceLevel": 2,
  "operatingStatus": "unknown",
  "openingHoursVerifiedAt": null,
  "createdAt": "<iso-8601-timestamp>",
  "updatedAt": "<iso-8601-timestamp>"
}
```

### `place_addresses`
```json
{
  "placeId": "<place-id>",
  "addressLine1": "<street-address>",
  "addressLine2": "<optional-suite-or-floor>",
  "neighbourhood": "<optional-neighbourhood>",
  "locality": "<city-or-town>",
  "district": "<optional-district>",
  "region": "<optional-state-or-province>",
  "postalCode": "<optional-postal-code>",
  "countryCode": "<iso-3166-1-alpha-2>",
  "countryName": "<country-name>",
  "timeZone": "<iana-timezone>",
  "latitude": null,
  "longitude": null
}
```

### `place_contacts`
```json
{
  "placeId": "<place-id>",
  "kind": "phone",
  "value": "<public-contact-value>",
  "isPublic": true
}
```
Supported `kind` values: `phone`, `email`, `website`.

### `place_opening_hours`
```json
{
  "placeId": "<place-id>",
  "weekday": 1,
  "is_closed": false,
  "all_day": false,
  "opens_at": "09:00",
  "closes_at": "17:00",
  "closes_next_day": false
}
```
`weekday` uses `0` (Sunday) through `6` (Saturday). Do **not** set `openingHoursVerifiedAt` until hours are confirmed against a current source.

### `place_media`
```json
{
  "placeId": "<place-id>",
  "objectPath": "/uploads/<verified-file-name>",
  "sourceUrl": "<optional-licensed-image-url>",
  "altText": "<descriptive-alt-text>",
  "mimeType": "image/jpeg",
  "status": "pending",
  "isCover": true,
  "createdAt": "<iso-8601-timestamp>"
}
```
Accepted image MIME types: `image/jpeg`, `image/png`, `image/webp`.

## 4. Import & Verification Workflow

1. **Stage as `draft` / `unverified`**: Never import bulk external records directly as `verified`.
2. **Validate required fields**:
   - Unique lowercase kebab-case `slug`.
   - Active `categoryId` (and matching `subcategoryId` if supplied).
   - Non-empty `countryCode` (ISO 3166-1 alpha-2) and `locality` or `addressLine1`.
   - HTTPS-only `websiteUrl` / `dataSourceUrl` (no `javascript:` or credentialed URLs).
   - Valid coordinate bounds when present (`-90 <= latitude <= 90`, `-180 <= longitude <= 180`).
3. **Deduplicate**: Run `find_place_duplicates` against candidate `name`, `locality`, and `countryCode` before publishing.
4. **Verify provenance**: Before setting `verificationStatus: "verified"`, record the staff reviewer, timestamp, and `dataSourceUrl` (or accepted evidence link) in the audit trail.
5. **Confirm hours separately**: Only populate `openingHoursVerifiedAt` when operating hours are explicitly verified.
6. **Publish**: Transition `status` from `draft` to `published` only after steps 2–5 pass.

## 5. Automated Checks

Run `npm run test:data` to verify production data-source safeguards:
- Production startup skips `launch_seed` sample places unless `LENS_ALLOW_PREVIEW_SEED=true`.
- `server/seed.mjs` skips `launch_seed` sample places in production without explicit opt-in.
- Any record with a preview `data_source` is forced to `is_preview: true`, `verification_status: "unverified"`, and `opening_hours_verified_at: null`.
