import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import { ensureAccount } from './seed-account.mjs';
import { assertSafeProductionStaffConfig, validateStaffPassword } from './staff-security.mjs';

const isProduction = process.env.NODE_ENV === 'production';
const uri = (process.env.MONGODB_URI || (isProduction ? '' : 'mongodb://127.0.0.1:27017')).trim();
const name = (process.env.MONGODB_DATABASE || 'lens').trim();
const adminEmail = (process.env.LENS_ADMIN_EMAIL || 'admin@lens.place').trim().toLowerCase();
const moderatorEmail = (process.env.LENS_MODERATOR_EMAIL || 'moderator@lens.place').trim().toLowerCase();
const adminPassword = process.env.LENS_ADMIN_PASSWORD || '';
const moderatorPassword = process.env.LENS_MODERATOR_PASSWORD || '';
const allowPasswordReset = process.env.LENS_ALLOW_STAFF_PASSWORD_RESET === 'true';

if (isProduction) {
  assertSafeProductionStaffConfig({
    mongoUri: uri,
    adminPassword,
    moderatorPassword,
    adminEmail,
    moderatorEmail,
  });
} else if (adminPassword || moderatorPassword) {
  validateStaffPassword(adminPassword, 'LENS_ADMIN_PASSWORD', { minLength: 12 });
  validateStaffPassword(moderatorPassword, 'LENS_MODERATOR_PASSWORD', { minLength: 12 });
  if (adminPassword === moderatorPassword) {
    throw new Error('LENS_ADMIN_PASSWORD and LENS_MODERATOR_PASSWORD must be unique.');
  }
}

const client = new MongoClient(uri);
await client.connect();

try {
  const db = client.db(name);
  const existingAdmin = await db.collection('users').findOne({ email: adminEmail });
  const existingModerator = await db.collection('users').findOne({ email: moderatorEmail });
  const needsStaffPasswords = !existingAdmin || !existingModerator || allowPasswordReset;

  if (needsStaffPasswords && (!adminPassword || !moderatorPassword)) {
    throw new Error(
      'Missing staff bootstrap credentials. Set strong, unique LENS_ADMIN_PASSWORD and LENS_MODERATOR_PASSWORD values before seeding staff accounts (no default passwords are permitted).',
    );
  }

  const minPasswordLength = isProduction ? 16 : 12;
  if (adminPassword && moderatorPassword) {
    const adminResult = await ensureAccount(db, adminEmail, adminPassword, 'LENS Administrator', 'administrator', {
      allowPasswordReset,
      strictPassword: true,
      minPasswordLength,
    });
    const modResult = await ensureAccount(db, moderatorEmail, moderatorPassword, 'LENS Moderator', 'moderator', {
      allowPasswordReset,
      strictPassword: true,
      minPasswordLength,
    });
    console.log(
      `[LENS] Administrator account: ${adminResult.created ? 'created' : adminResult.passwordUpdated ? 'password explicitly reset' : 'preserved existing password'}.`,
    );
    console.log(
      `[LENS] Moderator account: ${modResult.created ? 'created' : modResult.passwordUpdated ? 'password explicitly reset' : 'preserved existing password'}.`,
    );
  } else {
    console.log('[LENS] Existing staff accounts preserved without password changes.');
  }

  const categories = db.collection('place_categories');
  const categoryDefinitions = [
    { slug: 'eat-drink', name: 'Eat & drink', iconKey: 'Utensils', themeKey: 'rose', sortOrder: 1, isActive: true },
    { slug: 'stay', name: 'Stay', iconKey: 'BedDouble', themeKey: 'blue', sortOrder: 2, isActive: true },
    { slug: 'health', name: 'Health', iconKey: 'HeartPulse', themeKey: 'sage', sortOrder: 3, isActive: true },
    { slug: 'learn', name: 'Learn', iconKey: 'GraduationCap', themeKey: 'amber', sortOrder: 4, isActive: true },
    { slug: 'shop', name: 'Shop', iconKey: 'ShoppingBag', themeKey: 'rose', sortOrder: 5, isActive: true },
    { slug: 'explore', name: 'Explore', iconKey: 'Compass', themeKey: 'blue', sortOrder: 6, isActive: true },
    { slug: 'get-around', name: 'Get around', iconKey: 'Bus', themeKey: 'sage', sortOrder: 7, isActive: true },
    { slug: 'more', name: 'More places', iconKey: 'Ellipsis', themeKey: 'amber', sortOrder: 8, isActive: true },
  ];
  for (const definition of categoryDefinitions) {
    await categories.updateOne(
      { slug: definition.slug },
      { $set: definition, $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
  }

  const subcategoriesByRoot = {
    'eat-drink': [['cafes', 'Cafes'], ['restaurants', 'Restaurants'], ['bakeries', 'Bakeries']],
    stay: [['guest-houses', 'Guest houses'], ['hotels', 'Hotels'], ['apartments', 'Apartments']],
    health: [['clinics', 'Clinics'], ['pharmacies', 'Pharmacies'], ['wellness', 'Wellness']],
    learn: [['schools', 'Schools'], ['universities', 'Universities'], ['training', 'Training']],
    shop: [['markets', 'Markets'], ['fashion', 'Fashion'], ['groceries', 'Groceries']],
    explore: [['parks', 'Parks'], ['galleries', 'Galleries'], ['landmarks', 'Landmarks']],
    'get-around': [['bus', 'Bus'], ['taxi', 'Taxi'], ['bike', 'Bike']],
    more: [['community-centres', 'Community centres'], ['venues', 'Venues'], ['services', 'Services']],
  };
  for (const [rootSlug, subcategoryRows] of Object.entries(subcategoriesByRoot)) {
    const root = await categories.findOne({ slug: rootSlug });
    for (const [slug, nameText] of subcategoryRows) {
      await categories.updateOne(
        { slug },
        { $set: { name: nameText, parentId: root._id.toHexString(), iconKey: 'Ellipsis', themeKey: root.themeKey, sortOrder: 10, isActive: true }, $setOnInsert: { createdAt: new Date() } },
        { upsert: true },
      );
    }
  }

  const launchPlaces = [
    ['Eat & drink', 'cafes', 'Chez Inzo', 'A relaxed Kigali cafe known for local coffee and quiet garden seating.', 'KG 7 Avenue', 'Nyarugenge', 'RW'],
    ['Eat & drink', 'restaurants', 'Heaven Restaurant Kigali', 'Contemporary Rwandan dining with views over Kigali.', 'KN 29 Street', 'Kacyiru', 'RW'],
    ['Eat & drink', 'bakeries', 'Brioche & Butter', 'Neighborhood bakery offering fresh bread and pastries.', 'KN 5 Road', 'Nyarugenge', 'RW'],
    ['Eat & drink', 'restaurants', 'The Garden Table', 'Seasonal plates and a calm outdoor dining setting.', 'KG 11 Avenue', 'Gasabo', 'RW'],
    ['Stay', 'hotels', 'Kigali View Hotel', 'Comfortable city hotel with practical transport links.', 'KN 1 Road', 'Nyarugenge', 'RW'],
    ['Stay', 'guest-houses', 'Musanze Green House', 'A quiet guest house close to Musanze town.', 'Musanze Main Road', 'Musanze', 'RW'],
    ['Stay', 'apartments', 'Kacyiru Living Suites', 'Self-contained furnished apartments in a residential area.', 'KG 18 Avenue', 'Kacyiru', 'RW'],
    ['Stay', 'guest-houses', 'Lake Kivu Retreat', 'Simple lakeside accommodation near Rubavu.', 'Gisenyi Lakeside Road', 'Rubavu', 'RW'],
    ['Health', 'clinics', 'Kigali Family Clinic', 'Community primary-care clinic for routine appointments.', 'KN 2 Street', 'Kigali', 'RW'],
    ['Health', 'pharmacies', 'Umurava Pharmacy', 'Local pharmacy serving daily health essentials.', 'KG 9 Avenue', 'Gasabo', 'RW'],
    ['Health', 'wellness', 'Balance Wellness Studio', 'A welcoming studio for movement and wellbeing.', 'KN 4 Avenue', 'Nyarugenge', 'RW'],
    ['Health', 'clinics', 'Musanze Medical Centre', 'Accessible outpatient care in Musanze district.', 'Musanze Central Road', 'Musanze', 'RW'],
    ['Learn', 'schools', 'Green Hills Primary', 'Primary school focused on inclusive community learning.', 'KG 14 Avenue', 'Gasabo', 'RW'],
    ['Learn', 'universities', 'Rwanda Design Campus', 'Campus and studios for design-led education.', 'KN 15 Road', 'Kigali', 'RW'],
    ['Learn', 'training', 'Kigali Tech Workshop', 'Hands-on short courses in practical digital skills.', 'KN 8 Road', 'Nyarugenge', 'RW'],
    ['Learn', 'training', 'Umurimo Skills Centre', 'Professional training and community career support.', 'Musanze Commercial Road', 'Musanze', 'RW'],
    ['Shop', 'markets', 'Kimironko Market', 'Large local market for produce, crafts and daily goods.', 'KN 100 Street', 'Gasabo', 'RW'],
    ['Shop', 'fashion', 'Inzuki Fashion Studio', 'Independent fashion and accessories boutique.', 'KN 3 Avenue', 'Nyarugenge', 'RW'],
    ['Shop', 'groceries', 'Hillside Grocery', 'Daily groceries and household essentials.', 'KG 5 Avenue', 'Gasabo', 'RW'],
    ['Shop', 'markets', 'Rubavu Corner Market', 'Small community market near Gisenyi lake road.', 'Gisenyi Market Road', 'Rubavu', 'RW'],
    ['Explore', 'parks', 'Nyandungu Eco Park', 'Urban wetland park with walking trails and wildlife.', 'KG 35 Avenue', 'Kicukiro', 'RW'],
    ['Explore', 'galleries', 'Inema Arts Gallery', 'Contemporary art exhibitions and community workshops.', 'KN 8 Avenue', 'Kacyiru', 'RW'],
    ['Explore', 'landmarks', 'Campaign Against Genocide Museum', 'Historical museum documenting Rwanda’s recent history.', 'KN 4 Avenue', 'Kigali', 'RW'],
    ['Explore', 'parks', 'Lake Muhazi Nature Trail', 'A peaceful lakeside trail for walking and birdwatching.', 'Lake Muhazi Road', 'Rwamagana', 'RW'],
    ['Get around', 'bus', 'Kigali Central Bus Terminal', 'Main public-transport terminal for city and regional routes.', 'KN 1 Street', 'Nyarugenge', 'RW'],
    ['Get around', 'taxi', 'Remera Taxi Point', 'Local taxi pickup point serving eastern Kigali.', 'KG 20 Avenue', 'Remera', 'RW'],
    ['Get around', 'bike', 'Car Free Zone Bike Hire', 'Self-service bicycle hire near central Kigali.', 'KN 7 Avenue', 'Nyarugenge', 'RW'],
    ['Get around', 'bus', 'Musanze Bus Station', 'Regional bus and coach station for northern Rwanda.', 'Musanze Station Road', 'Musanze', 'RW'],
    ['More places', 'community-centres', 'Kigali Community Library', 'Public library and learning space with community events.', 'KN 6 Avenue', 'Nyarugenge', 'RW'],
    ['More places', 'venues', 'Gasabo Events Hall', 'Flexible meeting and community-event venue.', 'KG 25 Avenue', 'Gasabo', 'RW'],
    ['More places', 'services', 'Kigali Print & Copy', 'Reliable printing, copying and document services.', 'KN 10 Avenue', 'Nyarugenge', 'RW'],
    ['More places', 'community-centres', 'Rubavu Youth Centre', 'Youth training, events and local sports programs.', 'Gisenyi Centre Road', 'Rubavu', 'RW'],
  ];

  const allowPreviewSeed = !isProduction || process.env.LENS_ALLOW_PREVIEW_SEED === 'true';
  if (allowPreviewSeed) {
    for (const [rootName, subSlug, placeName, description, addressLine1, locality, countryCode] of launchPlaces) {
      const root = await categories.findOne({ name: rootName });
      const sub = await categories.findOne({ slug: subSlug });
      const slug = placeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const existing = await db.collection('places').findOne({ slug });
      if (existing) continue;
      const placeId = new ObjectId();
      await db.collection('places').insertOne({
        _id: placeId,
        slug,
        name: placeName,
        alternateNames: [],
        categoryId: root._id.toHexString(),
        subcategoryId: sub?._id.toHexString() || null,
        description,
        status: 'published',
        verificationStatus: 'unverified',
        dataSource: 'launch_seed',
        features: [],
        operatingStatus: 'unknown',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.collection('place_addresses').insertOne({
        placeId: placeId.toHexString(),
        addressLine1,
        locality,
        district: locality,
        region: '',
        countryCode,
        countryName: 'Rwanda',
      });
    }
    console.log('[LENS] Sample preview places seeded with verificationStatus=unverified and dataSource=launch_seed.');
  } else {
    console.log('[LENS] Skipped sample launchPlaces in production (set LENS_ALLOW_PREVIEW_SEED=true only for staging previews).');
  }

  await db.collection('place_addresses').updateMany(
    { countryCode: 'RW', region: 'Rwanda' },
    { $set: { region: '' } },
  );

  console.log('LENS Mongo seed complete.');
  console.log(`Administrator: ${adminEmail}`);
  console.log(`Moderator: ${moderatorEmail}`);
} finally {
  await client.close();
}
