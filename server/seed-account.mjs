import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { validateStaffPassword } from './staff-security.mjs';

export async function ensureAccount(db, email, password, displayName, role, options = {}) {
  const {
    allowPasswordReset = false,
    strictPassword = true,
    minPasswordLength = 12,
  } = options;

  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new Error(`Invalid account email: "${normalizedEmail}".`);
  }

  const users = db.collection('users');
  const profiles = db.collection('profiles');
  const roles = db.collection('user_roles');
  const existing = await users.findOne({ email: normalizedEmail });

  let id = existing?._id;
  let passwordUpdated = false;
  let created = false;

  if (!existing) {
    if (strictPassword) {
      validateStaffPassword(password, `${role} password for ${normalizedEmail}`, { minLength: minPasswordLength });
    } else if (typeof password !== 'string' || password.length < minPasswordLength) {
      throw new Error(`Password for ${normalizedEmail} must be at least ${minPasswordLength} characters.`);
    }
    id = randomUUID();
    await users.insertOne({
      _id: id,
      email: normalizedEmail,
      passwordHash: await bcrypt.hash(password, 12),
      emailConfirmedAt: new Date(),
      createdAt: new Date(),
    });
    created = true;
    passwordUpdated = true;
  } else if (allowPasswordReset) {
    if (strictPassword) {
      validateStaffPassword(password, `${role} password reset for ${normalizedEmail}`, { minLength: minPasswordLength });
    } else if (typeof password !== 'string' || password.length < minPasswordLength) {
      throw new Error(`Password reset for ${normalizedEmail} must be at least ${minPasswordLength} characters.`);
    }
    await users.updateOne(
      { _id: existing._id },
      {
        $set: {
          passwordHash: await bcrypt.hash(password, 12),
          passwordUpdatedAt: new Date(),
          emailConfirmedAt: existing.emailConfirmedAt || new Date(),
        },
      },
    );
    passwordUpdated = true;
  } else if (!existing.emailConfirmedAt) {
    await users.updateOne(
      { _id: existing._id },
      { $set: { emailConfirmedAt: new Date() } },
    );
  }

  const safeHandle = String(displayName || normalizedEmail.split('@')[0])
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30) || `account-${id.slice(0, 6)}`;

  await profiles.updateOne(
    { _id: id },
    {
      $set: { displayName: String(displayName || safeHandle).slice(0, 80) },
      $setOnInsert: { handle: safeHandle, isPublic: true, createdAt: new Date() },
    },
    { upsert: true },
  );

  await roles.updateOne(
    { userId: id, role },
    { $setOnInsert: { userId: id, role, createdAt: new Date() } },
    { upsert: true },
  );

  return { id, created, passwordUpdated };
}
