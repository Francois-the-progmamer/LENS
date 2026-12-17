import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';

export async function ensureAccount(db, email, password, displayName, role) {
  const users = db.collection('users');
  const profiles = db.collection('profiles');
  const roles = db.collection('user_roles');
  const existing = await users.findOne({ email });
  let id = existing?._id;
  if (!existing) {
    id = randomUUID();
    await users.insertOne({
      _id: id,
      email,
      passwordHash: await bcrypt.hash(password, 12),
      emailConfirmedAt: new Date(),
      createdAt: new Date(),
    });
  } else {
    await users.updateOne({ _id: existing._id }, { $set: { passwordHash: await bcrypt.hash(password, 12), emailConfirmedAt: existing.emailConfirmedAt || new Date() } });
  }
  await profiles.updateOne(
    { _id: id },
    { $set: { handle: displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30), displayName, isPublic: true }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true },
  );
  await roles.updateOne(
    { userId: id, role },
    { $setOnInsert: { userId: id, role, createdAt: new Date() } },
    { upsert: true },
  );
  return id;
}
