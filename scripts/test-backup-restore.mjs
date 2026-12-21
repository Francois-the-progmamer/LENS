import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createBackupSnapshot,
  restoreBackupSnapshot,
  verifyBackupSnapshot,
} from './backup-restore-check.mjs';

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-backup-test-'));

try {
  const srcDataFile = path.join(tmpDir, 'source', 'lens-data.json');
  const srcUploadsDir = path.join(tmpDir, 'source', 'uploads');
  const backupDir = path.join(tmpDir, 'backup');
  const restoreDataFile = path.join(tmpDir, 'restored', 'lens-data.json');
  const restoreUploadsDir = path.join(tmpDir, 'restored', 'uploads');

  await mkdir(path.join(srcUploadsDir, 'review-media'), { recursive: true });
  await mkdir(path.join(srcUploadsDir, 'profile-photos'), { recursive: true });

  const syntheticDb = {
    collections: {
      places: [
        { _id: 'place-1', name: 'Synthetic Place', coverImageUrl: '/uploads/review-media/sample.png' },
      ],
      uploads: [
        { _id: '/uploads/review-media/sample.png', bucket: 'review-media' },
        { _id: '/uploads/profile-photos/missing.png', bucket: 'profile-photos' },
      ],
    },
  };
  await writeFile(srcDataFile, JSON.stringify(syntheticDb, null, 2), 'utf8');
  await writeFile(path.join(srcUploadsDir, 'review-media', 'sample.png'), Buffer.from('synthetic-image-bytes'));
  await writeFile(path.join(srcUploadsDir, 'review-media', 'orphan.png'), Buffer.from('unreferenced-bytes'));

  // 1. Create snapshot
  const manifest = await createBackupSnapshot({
    dataFile: srcDataFile,
    uploadsDir: srcUploadsDir,
    backupDir,
  });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.uploads.length, 2);
  assert.deepEqual(manifest.reconciliation.missingFiles, ['profile-photos/missing.png']);
  assert.deepEqual(manifest.reconciliation.orphanFiles, ['review-media/orphan.png']);

  // 2. Verify valid snapshot
  const verifyResult = await verifyBackupSnapshot({ backupDir });
  assert.equal(verifyResult.valid, true);
  assert.equal(verifyResult.uploadCount, 2);
  assert.deepEqual(verifyResult.missingFiles, ['profile-photos/missing.png']);
  assert.deepEqual(verifyResult.orphanFiles, ['review-media/orphan.png']);

  // 3. Ordered restore into clean directory
  const restoreResult = await restoreBackupSnapshot({
    backupDir,
    dataFile: restoreDataFile,
    uploadsDir: restoreUploadsDir,
  });
  assert.equal(restoreResult.restored, true);
  assert.equal(restoreResult.restoredUploadsCount, 2);

  const restoredBytes = await readFile(path.join(restoreUploadsDir, 'review-media', 'sample.png'), 'utf8');
  assert.equal(restoredBytes, 'synthetic-image-bytes');
  const restoredDb = JSON.parse(await readFile(restoreDataFile, 'utf8'));
  assert.equal(restoredDb.collections.places[0].name, 'Synthetic Place');

  // 4. Tamper detection on uploaded file
  await writeFile(path.join(backupDir, 'uploads', 'review-media', 'sample.png'), Buffer.from('corrupted-bytes'));
  await assert.rejects(
    () => verifyBackupSnapshot({ backupDir }),
    /Upload checksum mismatch/i,
  );

  // 5. Tamper detection on database snapshot
  await writeFile(path.join(backupDir, 'uploads', 'review-media', 'sample.png'), Buffer.from('synthetic-image-bytes'));
  await writeFile(path.join(backupDir, 'database.json'), '{"tampered":true}', 'utf8');
  await assert.rejects(
    () => verifyBackupSnapshot({ backupDir }),
    /Database backup checksum mismatch/i,
  );

  console.log('Backup and restore workflow tests passed.');
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}
