# Backup and Restore Operations

This guide covers repeatable backups, checksum verification, restore ordering, disk-space monitoring, and upload cleanup for LENS deployments running MongoDB and local uploaded media (`public/uploads`).

> **Never commit backups, database dumps, `.lens-data.json`, or user uploads to version control.** These paths are excluded via `.gitignore`.

## 1. What Must Be Backed Up

1. **MongoDB database** (`MONGODB_DATABASE`, default `lens`): contains users, profiles, roles, places, addresses, contacts, hours, reviews, comments, votes, follows, submissions, corrections, moderation records, audit logs, notifications, notification preferences, and `uploads` metadata.
2. **Uploaded media directory** (`public/uploads` — or the configured writable upload directory): stores user-uploaded avatars, review photos, and place/suggestion photos referenced by `uploads._id` (`objectPath`).
3. **Environment & secrets** (stored separately in your secret manager — never bundled inside data backups).

## 2. Retention Policy

| Tier | Frequency | Retention | Storage |
|------|-----------|-----------|---------|
| Hourly / incremental | Every 6 hours (optional for high write volume) | 48 hours | Encrypted primary object storage |
| Daily | Once daily (off-peak UTC) | 30 days | Encrypted offsite object storage |
| Weekly | Sundays | 12 weeks | Encrypted offsite object storage (versioned) |
| Monthly | 1st of month | 12 months | Immutable/WORM archival bucket |

- Encrypt every archive at rest (e.g., KMS/SSE-S3 or `age`/`gpg`) before leaving the host.
- Restrict backup bucket read/write access to dedicated backup/restore IAM roles.

## 3. Creating Backups (Production MongoDB + Uploads)

Run both steps close together during a low-traffic window (ideally with the same timestamp prefix `BACKUP_TS`):

```bash
export BACKUP_TS="$(date -u +%Y%m%dT%H%M%SZ)"
export BACKUP_DIR="/var/backups/lens/${BACKUP_TS}"
mkdir -p "${BACKUP_DIR}"

# 1. Back up MongoDB using a single consistent archive
mongodump \
  --uri="${MONGODB_URI}" \
  --db="${MONGODB_DATABASE:-lens}" \
  --archive="${BACKUP_DIR}/mongo.archive.gz" \
  --gzip

# 2. Back up uploaded files while preserving paths and timestamps
tar -czf "${BACKUP_DIR}/uploads.tar.gz" -C public uploads

# 3. Record SHA-256 checksums for integrity verification
(cd "${BACKUP_DIR}" && sha256sum mongo.archive.gz uploads.tar.gz > SHA256SUMS)
```

For local/synthetic directory snapshots (for example in CI or staging smoke tests), use the repository helper:

```bash
node scripts/backup-restore-check.mjs \
  --mode backup \
  --data-file .lens-data.json \
  --uploads-dir public/uploads \
  --backup-dir /tmp/lens-backup-test
```

## 4. Verifying Backups

Never treat a backup as usable until verified:

```bash
# Verify archive checksums before moving or restoring
(cd "${BACKUP_DIR}" && sha256sum -c SHA256SUMS)

# Test archive readability without overwriting production
tar -tzf "${BACKUP_DIR}/uploads.tar.gz" > /dev/null
```

For synthetic/local snapshots:

```bash
node scripts/backup-restore-check.mjs \
  --mode verify \
  --backup-dir /tmp/lens-backup-test
```

Run a **quarterly restore drill** into an isolated staging database and temporary directory, then confirm:
- Collection document counts match expected totals.
- Spot-checked uploaded images load over HTTP with valid content types.
- `GET /api/health` returns `200 {"status":"ok",...}`.
- Sign-in, `/explore`, a place detail page, and `/notifications` work as expected.

## 5. Exact Restore Ordering

Follow this exact order to avoid broken image references or inconsistent metadata:

1. **Enter maintenance / stop writes**: Pause or scale down app instances so no new uploads or DB writes occur during restore.
2. **Verify backup checksums**: Run `sha256sum -c SHA256SUMS` (or `backup-restore-check.mjs --mode verify`). Abort immediately on mismatch.
3. **Restore uploaded files FIRST**: Extract `uploads.tar.gz` into a staging directory, swap/sync into `public/uploads`, and confirm filesystem ownership & read/write permissions for the Node.js process. Restoring files before DB ensures published listings never reference missing files once traffic resumes.
4. **Restore MongoDB database**:
   ```bash
   mongorestore \
     --uri="${MONGODB_URI}" \
     --nsInclude="${MONGODB_DATABASE:-lens}.*" \
     --drop \
     --gzip \
     --archive="${BACKUP_DIR}/mongo.archive.gz"
   ```
5. **Check consistency / orphan reconciliation**: Verify that every `uploads` record in MongoDB has a corresponding file on disk, and flag any extra unreferenced files on disk (do not blindly delete before inspecting).
6. **Restart application & run smoke checks**: Verify `/api/health`, public listing loads, image delivery, authentication, and notification reads before reopening traffic.

## 6. Disk-Space Monitoring

- Alert thresholds on the volume hosting `public/uploads` (and MongoDB if self-hosted):
  - **70% used (warning)**: review upload growth and temporary directories.
  - **85% used (critical)**: pause non-essential uploads or expand volume immediately; risk of `ENOSPC` during writes or backups.
- Useful checks:
  ```bash
  df -h public/uploads
  du -sh public/uploads /var/backups/lens
  ```
- Monitor inode utilization as well (`df -i public/uploads`) when storing many small image files.
- Keep backup storage on a separate disk or offsite object storage so backups cannot exhaust the live app volume.

## 7. Upload Cleanup Operations

Uploaded files become orphaned when a user cancels submission before attaching metadata, deletes an account, or deletes a review whose cleanup was interrupted.

1. **Dry-run audit**: Compare files inside `public/uploads` against the `uploads` collection (`_id` / `objectPath`) as well as `place_media`, `review_media`, `place_suggestion_media`, and `profiles.avatarPath`.
2. **Grace period**: Never delete an unreferenced file newer than **24 hours** (an in-flight upload may not yet have committed its referencing document).
3. **Quarantine before deletion**: Move candidates to a temporary quarantine folder outside `public/` for 7 days, verify zero 404 regressions, then permanently remove.
4. **Automated check**:
   - The `backup-restore-check.mjs --mode verify` utility reports missing files referenced by metadata and orphaned files on disk without mutating production data.

## 8. Automated Verification

Run `npm run test:backup` to execute an isolated end-to-end test using synthetic temporary data (creating a backup, verifying SHA-256 checksums, detecting file tampering, restoring into a clean directory, and reporting orphan uploads). The test creates and removes its own temp directory and commits no backup or user files.
