import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { ensureAccount } from './seed-account.mjs';
import { assertLocalSeedTarget, validateStaffPassword } from './staff-security.mjs';

if (process.env.NODE_ENV === 'production') {
  throw new Error('Test accounts must never be seeded in production.');
}

const uri = (process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017').trim();
const name = (process.env.MONGODB_DATABASE || 'lens').trim();
assertLocalSeedTarget(uri);

const adminPassword = process.env.LENS_ADMIN_PASSWORD || '';
const moderatorPassword = process.env.LENS_MODERATOR_PASSWORD || '';
const memberPassword = process.env.LENS_TEST_MEMBER_PASSWORD || '';
const allowPasswordReset = process.env.LENS_ALLOW_STAFF_PASSWORD_RESET === 'true';

validateStaffPassword(adminPassword, 'LENS_ADMIN_PASSWORD', { minLength: 12 });
validateStaffPassword(moderatorPassword, 'LENS_MODERATOR_PASSWORD', { minLength: 12 });
if (adminPassword === moderatorPassword) {
  throw new Error('LENS_ADMIN_PASSWORD and LENS_MODERATOR_PASSWORD must be unique.');
}
if (memberPassword) {
  validateStaffPassword(memberPassword, 'LENS_TEST_MEMBER_PASSWORD', { minLength: 12 });
}

const client = new MongoClient(uri);
await client.connect();

try {
  const db = client.db(name);
  await ensureAccount(db, process.env.LENS_ADMIN_EMAIL || 'admin@lens.place', adminPassword, 'LENS Administrator', 'administrator', {
    allowPasswordReset,
    strictPassword: true,
    minPasswordLength: 12,
  });
  await ensureAccount(db, process.env.LENS_MODERATOR_EMAIL || 'moderator@lens.place', moderatorPassword, 'LENS Moderator', 'moderator', {
    allowPasswordReset,
    strictPassword: true,
    minPasswordLength: 12,
  });
  if (memberPassword) {
    await ensureAccount(db, 'member@lens.place', memberPassword, 'LENS Test Member', 'registered_user', {
      allowPasswordReset,
      strictPassword: true,
      minPasswordLength: 12,
    });
  }
  console.log('LENS local accounts are ready.');
} finally {
  await client.close();
}
