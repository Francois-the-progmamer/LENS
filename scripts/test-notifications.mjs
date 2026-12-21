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

function createClient(baseUrl) {
  let cookie = '';
  const req = async (urlPath, { method = 'GET', body } = {}) => {
    const headers = { origin: baseUrl };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.getSetCookie?.() || [];
    for (const entry of setCookie) {
      const pair = entry.split(';')[0];
      if (pair.startsWith('lens_session=')) cookie = pair;
    }
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
  return {
    get: (p) => req(p),
    post: (p, body) => req(p, { method: 'POST', body }),
    clear: () => { cookie = ''; },
  };
}

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-notif-test-'));
const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const adminPassword = `Adm-${randomBytes(12).toString('hex')}`;
const moderatorPassword = `Mod-${randomBytes(12).toString('hex')}`;
const memberPassword = `Mem-${randomBytes(12).toString('hex')}`;

const child = spawn(process.execPath, ['server/index.mjs'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(port),
    API_HOST: '127.0.0.1',
    LENS_USE_MOCK_DB: 'true',
    LENS_DATA_PATH: path.join(tmpDir, 'data.json'),
    LENS_UPLOAD_DIR: path.join(tmpDir, 'uploads'),
    LENS_JWT_SECRET: randomBytes(32).toString('hex'),
    LENS_ALLOWED_ORIGINS: baseUrl,
    APP_URL: baseUrl,
    LOCAL_AUTO_VERIFY: 'true',
    LENS_ADMIN_PASSWORD: adminPassword,
    LENS_MODERATOR_PASSWORD: moderatorPassword,
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function getNotifications(client) {
  const res = await client.post('/api/data/query', { table: 'notifications', operation: 'select' });
  assert.equal(res.status, 200);
  return res.json.data || [];
}

async function getUnreadCount(client) {
  const res = await client.get('/api/user/notifications/unread-count');
  assert.equal(res.status, 200);
  return res.json.count;
}

try {
  await waitForHealth(baseUrl);

  const admin = createClient(baseUrl);
  const mod = createClient(baseUrl);
  const alice = createClient(baseUrl);
  const bob = createClient(baseUrl);

  // Sign in staff
  assert.equal((await admin.post('/api/auth/signin', { email: 'admin@lens.place', password: adminPassword })).status, 200);
  assert.equal((await mod.post('/api/auth/signin', { email: 'moderator@lens.place', password: moderatorPassword })).status, 200);

  // Register Alice & Bob (auto-verified in test mode)
  const aliceReg = await alice.post('/api/auth/signup', { email: 'alice@example.test', password: memberPassword, displayName: 'Alice Reviewer' });
  assert.ok(aliceReg.status === 200 || aliceReg.status === 201, `Unexpected signup status ${aliceReg.status}`);
  const aliceId = aliceReg.json.session.user.id;

  const bobReg = await bob.post('/api/auth/signup', { email: 'bob@example.test', password: memberPassword, displayName: 'Bob Explorer' });
  assert.ok(bobReg.status === 200 || bobReg.status === 201, `Unexpected signup status ${bobReg.status}`);
  const bobId = bobReg.json.session.user.id;

  // Fetch a published place & category
  const placesRes = await alice.post('/api/data/query', { table: 'places', operation: 'select' });
  assert.equal(placesRes.status, 200, `places query failed: ${JSON.stringify(placesRes.json)}`);
  assert.ok(placesRes.json.data.length > 0);
  const place = placesRes.json.data[0];

  const categoriesRes = await alice.post('/api/data/query', { table: 'place_categories', operation: 'select', filters: { is_active: true } });
  const rootCategory = categoriesRes.json.data.find((c) => !c.parent_id);

  // 1. Alice submits a review; moderator publishes it -> Alice gets review_published notification
  const submitReview = await alice.post('/api/rpc/submit_review', {
    target_place_id: place.id,
    review_title: 'Quiet morning visit worth sharing',
    review_body: 'I visited during the morning hours and found clear signage, welcoming staff, and a calm space to spend an hour.',
    experience_rating: 5,
  });
  assert.equal(submitReview.status, 201);
  const reviewId = submitReview.json;

  assert.equal((await mod.post('/api/rpc/record_review_decision', {
    target_review_id: reviewId,
    decision: 'publish',
    decision_reason: 'Meets all community review standards and includes specific context.',
  })).status, 200);

  let aliceNotifs = await getNotifications(alice);
  assert.ok(aliceNotifs.some((n) => n.kind === 'review_published'), 'Alice should receive review_published');

  // 2. Bob likes Alice's review -> Alice gets helpful_vote notification (and repeated vote is deduped!)
  assert.equal((await bob.post('/api/rpc/set_review_vote', { target_review_id: reviewId, target_vote: 'like' })).status, 200);
  assert.equal((await bob.post('/api/rpc/set_review_vote', { target_review_id: reviewId, target_vote: 'like' })).status, 200);
  aliceNotifs = await getNotifications(alice);
  assert.equal(aliceNotifs.filter((n) => n.kind === 'helpful_vote').length, 1, 'Repeated helpful vote should dedupe');

  // 3. Bob follows Alice -> Alice gets new_follower notification
  assert.equal((await bob.post('/api/data/query', { table: 'profile_follows', operation: 'insert', payload: { followed_id: aliceId } })).status, 200);
  aliceNotifs = await getNotifications(alice);
  assert.ok(aliceNotifs.some((n) => n.kind === 'new_follower'), 'Alice should receive new_follower');

  // 4. Bob comments on Alice's review; mod publishes -> Bob gets review_moderation, Alice gets comment_reply
  assert.equal((await bob.post('/api/data/query', {
    table: 'comments',
    operation: 'insert',
    payload: { review_id: reviewId, body: 'Thanks for sharing these practical morning details!' },
  })).status, 200);
  const pendingComments = await mod.post('/api/data/query', {
    table: 'comments',
    operation: 'select',
    filters: { status: 'pending' },
  });
  const commentId = pendingComments.json.data[0].id;
  assert.equal((await mod.post('/api/rpc/decide_comment', {
    target_comment_id: commentId,
    decision: 'publish',
    decision_reason: 'Helpful and respectful community comment ready to publish.',
  })).status, 200);

  aliceNotifs = await getNotifications(alice);
  assert.ok(aliceNotifs.some((n) => n.kind === 'comment_reply'), 'Alice should receive comment_reply when Bob comments on her review');
  const bobNotifsAfterComment = await getNotifications(bob);
  assert.ok(bobNotifsAfterComment.some((n) => n.kind === 'review_moderation'), 'Bob should receive comment decision notification');

  // 5. Alice replies to Bob's comment; mod publishes -> Bob gets comment_reply
  assert.equal((await alice.post('/api/data/query', {
    table: 'comments',
    operation: 'insert',
    payload: { review_id: reviewId, parent_id: commentId, body: 'Glad it was helpful — enjoy your visit!' },
  })).status, 200);
  const pendingReplies = await mod.post('/api/data/query', {
    table: 'comments',
    operation: 'select',
    filters: { status: 'pending' },
  });
  const replyId = pendingReplies.json.data[0].id;
  assert.equal((await mod.post('/api/rpc/decide_comment', {
    target_comment_id: replyId,
    decision: 'publish',
    decision_reason: 'Constructive follow-up reply meeting guidelines.',
  })).status, 200);
  const bobNotifsAfterReply = await getNotifications(bob);
  assert.ok(bobNotifsAfterReply.some((n) => n.kind === 'comment_reply'), 'Bob should receive comment_reply when Alice replies');

  // 6. Place suggestion accepted -> Alice gets place_update
  const suggRes = await alice.post('/api/rpc/submit_place_contribution', {
    place_data: {
      name: 'Test Community Space',
      category_id: rootCategory.id,
      locality: 'Test City',
      country_code: 'RW',
      country_name: 'Rwanda',
      description: 'A test community submission used to validate place decision notifications.',
    },
  });
  assert.equal(suggRes.status, 201);
  assert.equal((await mod.post('/api/rpc/decide_listing_submission', {
    submission_type: 'place_suggestion',
    submission_id: suggRes.json,
    decision: 'accepted',
    decision_reason: 'Verified submission details for notification regression test.',
  })).status, 200);
  aliceNotifs = await getNotifications(alice);
  assert.ok(aliceNotifs.some((n) => n.kind === 'place_update' && n.title.includes('published')), 'Alice should receive place_update for accepted suggestion');

  // 7. Moderation warning + appeal decision -> Bob gets security notifications
  const warnRes = await mod.post('/api/rpc/issue_account_action', {
    target_user_id: bobId,
    action_type: 'warn_user',
    action_reason: 'Friendly reminder issued during automated notification test.',
  });
  assert.equal(warnRes.status, 200);
  const appealRes = await bob.post('/api/rpc/submit_moderation_appeal', {
    target_action_id: warnRes.json.id,
    appeal_text: 'I am submitting an appeal to verify that appeal decisions trigger notifications.',
  });
  assert.equal(appealRes.status, 201);
  assert.equal((await admin.post('/api/rpc/decide_moderation_appeal', {
    target_appeal_id: appealRes.json,
    decision: 'accepted',
    decision_reason: 'Appeal reviewed and accepted during notification test run.',
  })).status, 200);
  const bobNotifsFinal = await getNotifications(bob);
  assert.ok(bobNotifsFinal.some((n) => n.kind === 'security' && n.title.includes('warning')), 'Bob should receive warning notification');
  assert.ok(bobNotifsFinal.some((n) => n.kind === 'security' && n.title.includes('appeal was accepted')), 'Bob should receive appeal decision notification');

  // 8. Notification preferences respected (disable in_app_follows)
  assert.equal((await bob.post('/api/data/query', {
    table: 'notification_preferences',
    operation: 'upsert',
    payload: { in_app_follows: false },
  })).status, 200);
  assert.equal((await alice.post('/api/data/query', { table: 'profile_follows', operation: 'insert', payload: { followed_id: bobId } })).status, 200);
  const bobNotifsAfterOptOut = await getNotifications(bob);
  assert.ok(!bobNotifsAfterOptOut.some((n) => n.kind === 'new_follower'), 'Opted-out in_app_follows must suppress follow notification');

  // 9. Unread count endpoint + mark-all-read flow
  const unreadBefore = await getUnreadCount(alice);
  assert.ok(unreadBefore >= 4, `Expected >= 4 unread notifications for Alice, got ${unreadBefore}`);
  assert.equal((await alice.post('/api/data/query', {
    table: 'notifications',
    operation: 'update',
    filters: { 'is:read_at': null },
    payload: { read_at: new Date().toISOString() },
  })).status, 200);
  const unreadAfter = await getUnreadCount(alice);
  assert.equal(unreadAfter, 0, 'Unread count must drop to 0 after mark-all-read');

  console.log('End-to-end notification tests passed.');
} finally {
  await stopProcess(child);
  await rm(tmpDir, { recursive: true, force: true });
}
