import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Wait for boot
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

function stopProcess(child) {
  return new Promise((resolve) => {
    if (!child || child.killed || child.exitCode !== null) return resolve();
    child.once('close', resolve);
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  });
}

function startServer({ port, nodeEnv, allowPreviewSeed, dataPath, uploadDir }) {
  const env = {
    ...process.env,
    NODE_ENV: nodeEnv,
    PORT: String(port),
    API_HOST: '127.0.0.1',
    LENS_USE_MOCK_DB: 'true',
    LENS_DATA_PATH: dataPath,
    LENS_UPLOAD_DIR: uploadDir,
    LENS_JWT_SECRET: randomBytes(32).toString('hex'),
    LENS_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`,
    APP_URL: `http://127.0.0.1:${port}`,
    MONGODB_URI: '',
    REQUIRE_MONGODB: 'false',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    LENS_ALLOW_PREVIEW_SEED: allowPreviewSeed ? 'true' : '',
  };
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c.toString(); });
  child.stderr.on('data', (c) => { logs += c.toString(); });
  return { child, getLogs: () => logs };
}

async function queryPlaces(baseUrl) {
  const res = await fetch(`${baseUrl}/api/data/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ table: 'places', operation: 'select' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  return body.data || [];
}

// 1. Static source verification for frontend and seed safeguards
{
  const seedSource = await readFile('server/seed.mjs', 'utf8');
  assert.ok(
    seedSource.includes("LENS_ALLOW_PREVIEW_SEED === 'true'"),
    'server/seed.mjs must gate sample launch places behind LENS_ALLOW_PREVIEW_SEED in production',
  );
  const contextSource = await readFile('src/data/PlaceDataContext.jsx', 'utf8');
  assert.ok(
    !contextSource.includes('isPreview: false'),
    'PlaceDataContext must never hardcode isPreview: false for backend records',
  );
  assert.ok(
    contextSource.includes('!import.meta.env.PROD'),
    'PlaceDataContext must prevent silent static preview fallback in production builds',
  );
  const searchSource = await readFile('src/data/placeSearch.js', 'utf8');
  assert.ok(
    !searchSource.includes('isPreview: false'),
    'placeSearch.js must never hardcode isPreview: false for search results',
  );
}

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-datasource-'));

try {
  // 2. Production mode without LENS_ALLOW_PREVIEW_SEED must NOT auto-seed sample places
  const prodPort = await getFreePort();
  const prodUrl = `http://127.0.0.1:${prodPort}`;
  const prodDataPath = path.join(tmpDir, 'prod.json');
  const prodUploadDir = path.join(tmpDir, 'prod-uploads');
  const prodProc = startServer({
    port: prodPort,
    nodeEnv: 'production',
    allowPreviewSeed: false,
    dataPath: prodDataPath,
    uploadDir: prodUploadDir,
  });
  try {
    await waitForHealth(prodUrl);
    const prodPlaces = await queryPlaces(prodUrl);
    assert.equal(
      prodPlaces.length,
      0,
      `Production server without LENS_ALLOW_PREVIEW_SEED must not seed sample places (got ${prodPlaces.length})`,
    );
    const prodSearchRes = await fetch(`${prodUrl}/api/rpc/search_places`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ search_query: '', filters: {}, page_size: 20, page_offset: 0 }),
    });
    assert.equal(prodSearchRes.status, 200);
    const prodSearchRows = await prodSearchRes.json();
    assert.equal(prodSearchRows.length, 0, 'Production search_places without LENS_ALLOW_PREVIEW_SEED must hide preview listings');
    const healthRes = await fetch(`${prodUrl}/api/health`);
    const healthJson = await healthRes.json();
    assert.deepEqual(Object.keys(healthJson).sort(), ['status', 'timestamp']);
  } finally {
    await stopProcess(prodProc.child);
  }

  // 3. Preview/staging mode (isolated temp LENS_DATA_PATH) must flag all seeded places honestly
  const stagePort = await getFreePort();
  const stageUrl = `http://127.0.0.1:${stagePort}`;
  const stageDataPath = path.join(tmpDir, 'stage.json');
  const stageUploadDir = path.join(tmpDir, 'stage-uploads');
  const stageProc = startServer({
    port: stagePort,
    nodeEnv: 'test',
    allowPreviewSeed: true,
    dataPath: stageDataPath,
    uploadDir: stageUploadDir,
  });
  try {
    await waitForHealth(stageUrl);
    const stagePlaces = await queryPlaces(stageUrl);
    assert.ok(stagePlaces.length > 0, 'Preview opt-in server should seed sample places');
    for (const place of stagePlaces) {
      assert.equal(place.is_preview, true, `${place.name} must be marked is_preview: true`);
      assert.equal(
        place.verification_status,
        'unverified',
        `${place.name} must never be presented as verified or community_listed`,
      );
      assert.equal(
        place.opening_hours_verified_at,
        null,
        `${place.name} must not have verified opening hours`,
      );
    }

    const searchRes = await fetch(`${stageUrl}/api/rpc/search_places`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ search_query: '', filters: {}, page_size: 20, page_offset: 0 }),
    });
    assert.equal(searchRes.status, 200);
    const searchRows = await searchRes.json();
    assert.ok(searchRows.length > 0);
    for (const row of searchRows) {
      assert.equal(row.is_preview, true, `search_places row ${row.name} must report is_preview: true`);
      assert.equal(row.verification_status, 'unverified', `search_places row ${row.name} must be unverified`);
    }
  } finally {
    await stopProcess(stageProc.child);
  }

  console.log('Data-source safeguard tests passed.');
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}
