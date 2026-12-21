import { createHash } from 'node:crypto';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i += 1;
      } else {
        args[key] = 'true';
      }
    }
  }
  return args;
}

async function sha256File(filePath) {
  const buffer = await readFile(filePath);
  return createHash('sha256').update(buffer).digest('hex');
}

async function listFilesRelative(rootDir, prefix = '') {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const abs = path.join(rootDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...await listFilesRelative(abs, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

function assertSafeRelativePath(relPath) {
  const normalized = path.posix.normalize(String(relPath || '').replaceAll('\\', '/'));
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) {
    throw new Error(`Refusing unsafe relative path in backup manifest: "${relPath}"`);
  }
  return normalized;
}

function extractReferencedUploads(data) {
  const refs = new Set();
  if (!data || typeof data !== 'object') return refs;
  const collections = data.collections && typeof data.collections === 'object' ? data.collections : data;

  const addRef = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed.startsWith('/uploads/')) return;
    refs.add(trimmed.slice('/uploads/'.length));
  };

  for (const [name, rows] of Object.entries(collections)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (name === 'uploads') addRef(row._id || row.objectPath);
      addRef(row.objectPath);
      addRef(row.object_path);
      addRef(row.avatarPath);
      addRef(row.avatar_path);
      addRef(row.coverImageUrl);
      addRef(row.cover_image_url);
    }
  }
  return refs;
}

export async function createBackupSnapshot({ dataFile, uploadsDir, backupDir }) {
  if (!dataFile || !backupDir) {
    throw new Error('Both --data-file and --backup-dir are required for backup mode.');
  }
  const resolvedBackup = path.resolve(backupDir);
  const backupUploadsDir = path.join(resolvedBackup, 'uploads');
  await mkdir(backupUploadsDir, { recursive: true });

  const dataBackupPath = path.join(resolvedBackup, 'database.json');
  await copyFile(path.resolve(dataFile), dataBackupPath);
  const databaseStat = await stat(dataBackupPath);
  const databaseHash = await sha256File(dataBackupPath);

  const uploadEntries = [];
  if (uploadsDir) {
    const resolvedUploads = path.resolve(uploadsDir);
    const relFiles = await listFilesRelative(resolvedUploads);
    for (const rel of relFiles) {
      const safeRel = assertSafeRelativePath(rel);
      const src = path.join(resolvedUploads, safeRel);
      const dest = path.join(backupUploadsDir, safeRel);
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
      const fileStat = await stat(dest);
      uploadEntries.push({
        path: safeRel,
        size: fileStat.size,
        sha256: await sha256File(dest),
      });
    }
  }

  const parsedData = JSON.parse(await readFile(dataBackupPath, 'utf8'));
  const referenced = extractReferencedUploads(parsedData);
  const backedUpSet = new Set(uploadEntries.map((item) => item.path));
  const missingFiles = [...referenced].filter((rel) => !backedUpSet.has(rel)).sort();
  const orphanFiles = [...backedUpSet].filter((rel) => !referenced.has(rel)).sort();

  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    database: {
      file: 'database.json',
      size: databaseStat.size,
      sha256: databaseHash,
    },
    uploads: uploadEntries,
    reconciliation: {
      referencedCount: referenced.size,
      backedUpCount: uploadEntries.length,
      missingFiles,
      orphanFiles,
    },
  };
  await writeFile(path.join(resolvedBackup, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export async function verifyBackupSnapshot({ backupDir }) {
  if (!backupDir) {
    throw new Error('--backup-dir is required for verify mode.');
  }
  const resolvedBackup = path.resolve(backupDir);
  const manifestPath = path.join(resolvedBackup, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  const dbPath = path.join(resolvedBackup, assertSafeRelativePath(manifest.database?.file));
  const actualDbHash = await sha256File(dbPath);
  if (actualDbHash !== manifest.database?.sha256) {
    throw new Error('Database backup checksum mismatch.');
  }

  const parsedData = JSON.parse(await readFile(dbPath, 'utf8'));
  const backupUploadsDir = path.join(resolvedBackup, 'uploads');
  const verifiedPaths = new Set();

  for (const entry of manifest.uploads || []) {
    const safeRel = assertSafeRelativePath(entry.path);
    const filePath = path.join(backupUploadsDir, safeRel);
    const actualHash = await sha256File(filePath);
    if (actualHash !== entry.sha256) {
      throw new Error(`Upload checksum mismatch for "${safeRel}".`);
    }
    verifiedPaths.add(safeRel);
  }

  const referenced = extractReferencedUploads(parsedData);
  const missingFiles = [...referenced].filter((rel) => !verifiedPaths.has(rel)).sort();
  const orphanFiles = [...verifiedPaths].filter((rel) => !referenced.has(rel)).sort();

  return {
    valid: true,
    databaseSha256: actualDbHash,
    uploadCount: verifiedPaths.size,
    referencedCount: referenced.size,
    missingFiles,
    orphanFiles,
  };
}

export async function restoreBackupSnapshot({ backupDir, dataFile, uploadsDir }) {
  if (!backupDir || !dataFile) {
    throw new Error('Both --backup-dir and --data-file are required for restore mode.');
  }
  const verification = await verifyBackupSnapshot({ backupDir });
  const resolvedBackup = path.resolve(backupDir);
  const manifest = JSON.parse(await readFile(path.join(resolvedBackup, 'manifest.json'), 'utf8'));

  // Restore uploads BEFORE database so active metadata never points to missing files.
  const restoredUploads = [];
  if (uploadsDir) {
    const resolvedUploads = path.resolve(uploadsDir);
    await mkdir(resolvedUploads, { recursive: true });
    for (const entry of manifest.uploads || []) {
      const safeRel = assertSafeRelativePath(entry.path);
      const src = path.join(resolvedBackup, 'uploads', safeRel);
      const dest = path.join(resolvedUploads, safeRel);
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
      const destHash = await sha256File(dest);
      if (destHash !== entry.sha256) {
        throw new Error(`Restored upload checksum mismatch for "${safeRel}".`);
      }
      restoredUploads.push(safeRel);
    }
  }

  const dbSrc = path.join(resolvedBackup, assertSafeRelativePath(manifest.database.file));
  const dbDest = path.resolve(dataFile);
  await mkdir(path.dirname(dbDest), { recursive: true });
  await copyFile(dbSrc, dbDest);
  const destDbHash = await sha256File(dbDest);
  if (destDbHash !== manifest.database.sha256) {
    throw new Error('Restored database checksum mismatch.');
  }

  return {
    restored: true,
    databaseFile: dbDest,
    restoredUploadsCount: restoredUploads.length,
    missingFiles: verification.missingFiles,
    orphanFiles: verification.orphanFiles,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode || 'verify';
  try {
    let result;
    if (mode === 'backup') {
      result = await createBackupSnapshot({
        dataFile: args['data-file'],
        uploadsDir: args['uploads-dir'],
        backupDir: args['backup-dir'],
      });
    } else if (mode === 'verify') {
      result = await verifyBackupSnapshot({ backupDir: args['backup-dir'] });
    } else if (mode === 'restore') {
      result = await restoreBackupSnapshot({
        backupDir: args['backup-dir'],
        dataFile: args['data-file'],
        uploadsDir: args['uploads-dir'],
      });
    } else {
      throw new Error(`Unsupported mode "${mode}". Use backup, verify, or restore.`);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[LENS] backup-restore-check failed: ${error.message}`);
    process.exit(1);
  }
}
