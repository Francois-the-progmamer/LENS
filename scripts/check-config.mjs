import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackMongoUri, isPlaceholderValue, isValidJwtSecret, isValidMongoUri } from '../server/config.mjs';
import { assertSafeProductionStaffConfig } from '../server/staff-security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// Env vars supplied by platform runtimes rather than .env files.
const RUNTIME_SUPPLIED_VARS = new Set([
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  // Internal test-isolation toggles (never required or set in .env)
  'LENS_USE_MOCK_DB',
  'LENS_DATA_PATH',
  'LENS_UPLOAD_DIR',
  // Built-in Vite import.meta.env constants
  'PROD',
  'DEV',
  'MODE',
  'SSR',
  'BASE_URL',
]);

async function walkFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (['node_modules', 'dist', '.git', 'uploads', 'assets'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else if (/\.(m?js|cjs|jsx|ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function parseEnvExample(content) {
  const errors = [];
  const entries = new Map();
  const lines = content.split(/\r?\n/);

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) return;

    const match = trimmed.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) {
      errors.push(`.env.example:${lineNo} malformed entry "${trimmed}". Expected KEY=value.`);
      return;
    }

    const [, key, value] = match;
    if (entries.has(key)) {
      errors.push(`.env.example:${lineNo} duplicate key "${key}".`);
      return;
    }

    const unquoted = value.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (unquoted.length > 0) {
      errors.push(`.env.example:${lineNo} "${key}" must be empty in the template (found non-empty value).`);
    }
    entries.set(key, unquoted);
  });

  return { entries, errors };
}

async function discoverReferencedEnvVars() {
  const scanDirs = ['server', 'src', 'supabase/functions'].map((rel) => path.join(rootDir, rel));
  const files = [path.join(rootDir, 'vite.config.js')];
  for (const dir of scanDirs) {
    try {
      await walkFiles(dir, files);
    } catch {
      // Directory may not exist
    }
  }

  const found = new Set();
  const patterns = [
    /process\.env\.([A-Z][A-Z0-9_]*)/g,
    /process\.env\[['"]([A-Z][A-Z0-9_]*)['"]\]/g,
    /import\.meta\.env(?:\?)?\.([A-Z][A-Z0-9_]*)/g,
    /Deno\.env\.get\(['"]([A-Z][A-Z0-9_]*)['"]\)/g,
    /\benv\.([A-Z][A-Z0-9_]*)/g,
  ];

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(content)) !== null) {
        found.add(match[1]);
      }
    }
  }
  return found;
}

function validateProductionEnvironment(env = process.env) {
  const errors = [];
  if (env.NODE_ENV !== 'production') {
    errors.push('NODE_ENV must be set to "production".');
  }
  if (!env.APP_URL || isPlaceholderValue(env.APP_URL) || !/^https:\/\/.+/i.test(env.APP_URL.trim())) {
    errors.push('APP_URL must be a public https:// origin in production.');
  }
  if (!env.VITE_PUBLIC_SITE_URL || isPlaceholderValue(env.VITE_PUBLIC_SITE_URL) || !/^https:\/\/.+/i.test(env.VITE_PUBLIC_SITE_URL.trim())) {
    errors.push('VITE_PUBLIC_SITE_URL must be a public https:// origin in production.');
  }
  const origins = (env.LENS_ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
  if (origins.length === 0) {
    errors.push('LENS_ALLOWED_ORIGINS must list at least one exact deployed origin.');
  } else {
    for (const origin of origins) {
      try {
        const parsed = new URL(origin);
        if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
          errors.push(`LENS_ALLOWED_ORIGINS entry "${origin}" must be an exact https:// origin with no path.`);
        }
      } catch {
        errors.push(`LENS_ALLOWED_ORIGINS entry "${origin}" is not a valid URL.`);
      }
    }
  }
  if (!isValidMongoUri(env.MONGODB_URI)) {
    errors.push('MONGODB_URI must be a valid mongodb:// or mongodb+srv:// URI.');
  } else if (isLoopbackMongoUri(env.MONGODB_URI)) {
    errors.push('MONGODB_URI cannot point to localhost/loopback in production.');
  }
  if (!isValidJwtSecret(env.LENS_JWT_SECRET)) {
    errors.push('LENS_JWT_SECRET must be a non-placeholder secret of at least 32 characters with high character variety.');
  }
  if (env.LOCAL_AUTO_VERIFY === 'true') {
    errors.push('LOCAL_AUTO_VERIFY must not be enabled in production.');
  }
  if (env.LENS_ADMIN_PASSWORD || env.LENS_MODERATOR_PASSWORD) {
    try {
      assertSafeProductionStaffConfig({
        mongoUri: env.MONGODB_URI,
        adminPassword: env.LENS_ADMIN_PASSWORD,
        moderatorPassword: env.LENS_MODERATOR_PASSWORD,
        adminEmail: env.LENS_ADMIN_EMAIL || 'admin@lens.place',
        moderatorEmail: env.LENS_MODERATOR_EMAIL || 'moderator@lens.place',
      });
    } catch (err) {
      errors.push(err.message);
    }
  }
  return errors;
}

async function main() {
  const args = process.argv.slice(2);
  const checkProd = args.includes('--production');
  const envExamplePath = path.join(rootDir, '.env.example');
  const rawExample = await readFile(envExamplePath, 'utf8');
  const { entries, errors } = parseEnvExample(rawExample);

  const referenced = await discoverReferencedEnvVars();
  for (const key of referenced) {
    if (RUNTIME_SUPPLIED_VARS.has(key)) continue;
    if (!entries.has(key)) {
      errors.push(`Environment variable "${key}" is read by code but missing from .env.example.`);
    }
  }

  if (checkProd) {
    errors.push(...validateProductionEnvironment(process.env));
  }

  if (errors.length > 0) {
    console.error('Configuration check failed:');
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(`Configuration check passed (${entries.size} keys verified in .env.example${checkProd ? ', production env validated' : ''}).`);
}

await main();
