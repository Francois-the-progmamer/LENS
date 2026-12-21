import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createMockDb } from '../server/mock-mongo.mjs';
import { ensureAccount } from '../server/seed-account.mjs';
import { assertLocalSeedTarget, assertSafeProductionStaffConfig, validateStaffPassword } from '../server/staff-security.mjs';

function makeStrongPass(label) {
  return `${label}-${randomBytes(12).toString('base64url')}!9`;
}

function runScript(scriptPath, envOverrides) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 6000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// 1. Validate password policy rejects known defaults, placeholders, short, and predictable values.
const legacyDefaults = [
  ['Lens', 'Admin!2026'].join(''),
  ['Lens', 'Moderation!2026'].join(''),
  ['Lens', 'Member!2026'].join(''),
];
for (const bad of legacyDefaults) {
  assert.throws(() => validateStaffPassword(bad, 'test'), /default/i, 'Should reject legacy default password');
}
for (const bad of ['', 'short', 'replace-with-real-password', 'Password123456!', 'aaaaaaaaaaaaaaa', 'Admin123456789!']) {
  assert.throws(() => validateStaffPassword(bad, 'test'), 'Should reject weak/placeholder password');
}

const strongAdmin = makeStrongPass('Adm');
const strongMod = makeStrongPass('Mod');
assert.doesNotThrow(() => validateStaffPassword(strongAdmin, 'LENS_ADMIN_PASSWORD', { minLength: 16 }));
assert.doesNotThrow(() => validateStaffPassword(strongMod, 'LENS_MODERATOR_PASSWORD', { minLength: 16 }));

// 2. Production bootstrap assertions fail closed.
assert.throws(
  () => assertSafeProductionStaffConfig({ mongoUri: '', adminPassword: strongAdmin, moderatorPassword: strongMod }),
  /MONGODB_URI/i,
);
assert.throws(
  () => assertSafeProductionStaffConfig({ mongoUri: 'mongodb://127.0.0.1:27017/lens', adminPassword: strongAdmin, moderatorPassword: strongMod }),
  /loopback/i,
);
assert.throws(
  () => assertSafeProductionStaffConfig({ mongoUri: 'mongodb+srv://cluster.example.net/lens', adminPassword: strongAdmin, moderatorPassword: strongAdmin }),
  /unique/i,
);
assert.throws(
  () => assertSafeProductionStaffConfig({ mongoUri: 'mongodb+srv://cluster.example.net/lens', adminPassword: legacyDefaults[0], moderatorPassword: strongMod }),
  /default/i,
);
assert.throws(() => assertLocalSeedTarget('mongodb+srv://cluster.example.net/lens'), /non-loopback/i);
assert.doesNotThrow(() => assertLocalSeedTarget('mongodb://127.0.0.1:27017/lens'));

// 3. ensureAccount creates safely and NEVER silently resets an existing password.
const db = createMockDb({});
const first = await ensureAccount(db, 'admin@lens.place', strongAdmin, 'LENS Administrator', 'administrator');
assert.equal(first.created, true);
assert.equal(first.passwordUpdated, true);

const secondAttemptPass = makeStrongPass('NewAdm');
const second = await ensureAccount(db, 'admin@lens.place', secondAttemptPass, 'LENS Administrator', 'administrator');
assert.equal(second.created, false);
assert.equal(second.passwordUpdated, false);
const savedAdmin = await db.collection('users').findOne({ email: 'admin@lens.place' });
assert.equal(await bcrypt.compare(strongAdmin, savedAdmin.passwordHash), true, 'Original password must be preserved');
assert.equal(await bcrypt.compare(secondAttemptPass, savedAdmin.passwordHash), false, 'Silent reset must not occur');

// Explicit allowPasswordReset updates password cleanly (and still rejects weak/default passwords).
await assert.rejects(
  () => ensureAccount(db, 'admin@lens.place', legacyDefaults[0], 'LENS Administrator', 'administrator', { allowPasswordReset: true }),
  /default/i,
);
const explicitReset = await ensureAccount(db, 'admin@lens.place', secondAttemptPass, 'LENS Administrator', 'administrator', { allowPasswordReset: true });
assert.equal(explicitReset.passwordUpdated, true);
const resetAdmin = await db.collection('users').findOne({ email: 'admin@lens.place' });
assert.equal(await bcrypt.compare(secondAttemptPass, resetAdmin.passwordHash), true, 'Explicit reset should update password');

// 4. Child-process fail-closed checks on seed.mjs, seed-accounts.mjs, and server/index.mjs in production.
const prodSeedMissing = await runScript('server/seed.mjs', {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb+srv://cluster.example.net/lens',
  LENS_ADMIN_PASSWORD: '',
  LENS_MODERATOR_PASSWORD: '',
});
assert.notEqual(prodSeedMissing.code, 0, 'seed.mjs must fail closed in production without passwords');

const prodSeedAccounts = await runScript('server/seed-accounts.mjs', {
  NODE_ENV: 'production',
  LENS_ADMIN_PASSWORD: strongAdmin,
  LENS_MODERATOR_PASSWORD: strongMod,
});
assert.notEqual(prodSeedAccounts.code, 0, 'seed-accounts.mjs must refuse production mode');

const localRemoteSeedAccounts = await runScript('server/seed-accounts.mjs', {
  NODE_ENV: 'development',
  MONGODB_URI: 'mongodb+srv://cluster.example.net/lens',
  LENS_ADMIN_PASSWORD: strongAdmin,
  LENS_MODERATOR_PASSWORD: strongMod,
});
assert.notEqual(localRemoteSeedAccounts.code, 0, 'seed-accounts.mjs must refuse remote MongoDB URIs');

const prodServerWeakJwt = await runScript('server/index.mjs', {
  NODE_ENV: 'production',
  REQUIRE_MONGODB: 'true',
  PORT: '3999',
  MONGODB_URI: 'mongodb+srv://cluster.example.net/lens',
  LENS_JWT_SECRET: 'replace-with-something',
});
assert.notEqual(prodServerWeakJwt.code, 0, 'server/index.mjs must fail closed in strict production mode with weak/placeholder JWT secret');
assert.match(prodServerWeakJwt.stderr, /LENS_JWT_SECRET/i);

const prodServerNoMongo = await runScript('server/index.mjs', {
  NODE_ENV: 'production',
  REQUIRE_MONGODB: 'true',
  PORT: '3999',
  MONGODB_URI: '',
  LENS_JWT_SECRET: randomBytes(32).toString('hex'),
});
assert.notEqual(prodServerNoMongo.code, 0, 'server/index.mjs must fail closed in strict production mode without MONGODB_URI');
assert.match(prodServerNoMongo.stderr, /MONGODB_URI/i);

console.log('Staff bootstrap & production fail-closed security tests passed.');
