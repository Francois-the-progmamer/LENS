import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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

async function waitForOk(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status} from ${url}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError?.message || 'unknown error'}`);
}

function stopProcess(child) {
  return new Promise((resolve) => {
    if (!child || child.killed || child.exitCode !== null) return resolve();
    child.once('close', resolve);
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  });
}

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-proxy-smoke-'));
const apiPort = await getFreePort();
const vitePort = await getFreePort();
assert.notEqual(apiPort, vitePort);

let apiChild;
let viteChild;
let apiLogs = '';
let viteLogs = '';

try {
  const sharedEnv = {
    ...process.env,
    NODE_ENV: 'development',
    API_PORT: String(apiPort),
    PORT: '',
    API_HOST: '127.0.0.1',
    VITE_PORT: String(vitePort),
    LENS_USE_MOCK_DB: 'true',
    LENS_DATA_PATH: path.join(tmpDir, 'data.json'),
    LENS_UPLOAD_DIR: path.join(tmpDir, 'uploads'),
    LENS_JWT_SECRET: randomBytes(32).toString('hex'),
    LENS_ALLOWED_ORIGINS: `http://127.0.0.1:${vitePort},http://localhost:${vitePort}`,
  };

  apiChild = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: sharedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiChild.stdout.on('data', (c) => { apiLogs += c.toString(); });
  apiChild.stderr.on('data', (c) => { apiLogs += c.toString(); });

  await waitForOk(`http://127.0.0.1:${apiPort}/api/health`);

  const viteBin = path.resolve('node_modules/vite/bin/vite.js');
  viteChild = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'], {
    cwd: process.cwd(),
    env: sharedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  viteChild.stdout.on('data', (c) => { viteLogs += c.toString(); });
  viteChild.stderr.on('data', (c) => { viteLogs += c.toString(); });

  const proxiedHealth = await waitForOk(`http://127.0.0.1:${vitePort}/api/health`);
  const payload = await proxiedHealth.json();
  assert.equal(payload.status, 'ok', 'Proxied /api/health must return { status: "ok" }');
  assert.deepEqual(Object.keys(payload).sort(), ['status', 'timestamp']);

  console.log(`Vite proxy smoke test passed (Vite :${vitePort} -> API :${apiPort}).`);
} catch (error) {
  console.error('Proxy smoke test failed:', error.message);
  if (apiLogs) console.error('--- API logs ---\n' + apiLogs);
  if (viteLogs) console.error('--- Vite logs ---\n' + viteLogs);
  throw error;
} finally {
  await stopProcess(viteChild);
  await stopProcess(apiChild);
  await rm(tmpDir, { recursive: true, force: true });
}
