import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { ensureAccount } from './seed-account.mjs';

if (process.env.NODE_ENV === 'production') {
  throw new Error('Test accounts must not be seeded in production.');
}

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const name = process.env.MONGODB_DATABASE || 'lens';
const client = new MongoClient(uri);
await client.connect();

try {
  const db = client.db(name);
  await ensureAccount(db, 'admin@lens.place', process.env.LENS_ADMIN_PASSWORD || 'LensAdmin!2026', 'LENS Administrator', 'administrator');
  await ensureAccount(db, 'moderator@lens.place', process.env.LENS_MODERATOR_PASSWORD || 'LensModeration!2026', 'LENS Moderator', 'moderator');
  await ensureAccount(db, 'member@lens.place', 'LensMember!2026', 'LENS Test Member', 'registered_user');
  console.log('LENS local test accounts are ready.');
} finally {
  await client.close();
}
