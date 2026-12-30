import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { stripHeaderNewlines } from '../server/config.mjs';
import { passwordResetEmailTemplate, reauthCodeEmailTemplate, verificationEmailTemplate } from '../server/mailer.mjs';
import { isAllowedRequestOrigin, renderOAuthCallbackHtml } from '../server/oauth.mjs';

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

function startApi({ port, dataPath, uploadDir, jwtSecret, adminPassword, moderatorPassword }) {
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      API_HOST: '127.0.0.1',
      LENS_USE_MOCK_DB: 'true',
      LENS_DATA_PATH: dataPath,
      LENS_UPLOAD_DIR: uploadDir,
      LENS_JWT_SECRET: jwtSecret,
      LENS_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`,
      LENS_ADMIN_PASSWORD: adminPassword,
      LENS_MODERATOR_PASSWORD: moderatorPassword,
      APP_URL: `http://127.0.0.1:${port}`,
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c.toString(); });
  child.stderr.on('data', (c) => { logs += c.toString(); });
  return { child, getLogs: () => logs };
}

// 1x1 valid PNG binary
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

// --- Unit regression tests (mailer, OAuth origin/callback, Edge Function) ---
{
  const tpl = verificationEmailTemplate({
    displayName: '<img src=x onerror=alert(1)>',
    verifyUrl: 'https://lens.place/auth/callback?token=abc&next=/',
  });
  assert.ok(!tpl.html.includes('<img'), 'Mailer HTML must escape displayName tags');
  assert.ok(tpl.html.includes('&lt;img'), 'Mailer HTML must contain escaped entity');
  assert.throws(
    () => verificationEmailTemplate({ displayName: 'Test', verifyUrl: 'javascript:alert(1)' }),
    /http/i,
  );
  assert.throws(
    () => passwordResetEmailTemplate({ resetUrl: 'data:text/html,<script>alert(1)</script>' }),
    /http/i,
  );
  const reauthTpl = reauthCodeEmailTemplate({ code: '<b>123456</b>' });
  assert.ok(!reauthTpl.html.includes('<b>123456</b>'));
  assert.equal(stripHeaderNewlines('Alice\r\nBcc: evil@example.com'), 'Alice Bcc: evil@example.com');

  const html = renderOAuthCallbackHtml(true, '', 'javascript:alert(1)');
  assert.ok(!html.includes('javascript:alert(1)'), 'OAuth callback must sanitize javascript: returnTo');
  const errHtml = renderOAuthCallbackHtml(false, '</script><script>alert(1)</script>');
  assert.ok(!errHtml.includes('</script><script>'), 'OAuth callback must escape script closing tag');

  const fakeReq = {
    protocol: 'https',
    get: (name) => (name === 'x-forwarded-host' ? 'evil.example' : 'lens.place'),
  };
  assert.equal(isAllowedRequestOrigin('https://evil.example', fakeReq), false, 'Must not trust spoofed X-Forwarded-Host');

  const edgeFn = await readFile(path.resolve('supabase/functions/delete-account/index.ts'), 'utf8');
  assert.ok(!edgeFn.includes("|| 'http://localhost:5173"), 'Edge Function must fail closed when LENS_ALLOWED_ORIGINS is unset');
  assert.ok(edgeFn.includes('typeof body !== \'object\''), 'Edge Function must guard against null/primitive JSON bodies');
  assert.ok(
    edgeFn.indexOf('admin.auth.getUser(token)') < edgeFn.indexOf('claims.auth_time'),
    'Edge Function must verify JWT before trusting claims.auth_time',
  );
  assert.ok(edgeFn.includes('MAX_LIST_DEPTH'), 'Edge Function must support bounded recursive cleanup');
}

// --- End-to-end API flow & security regression tests ---
const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lens-api-test-'));
const dataPath = path.join(tmpDir, 'data.json');
const uploadDir = path.join(tmpDir, 'uploads');
const jwtSecret = randomBytes(32).toString('hex');
const adminPassword = `Adm-${randomBytes(12).toString('base64url')}!9`;
const modPassword = `Mod-${randomBytes(12).toString('base64url')}!9`;
const memberPassword = `Mem-${randomBytes(12).toString('base64url')}!9`;

let serverHandle;
let rateServerHandle;

try {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  serverHandle = startApi({ port, dataPath, uploadDir, jwtSecret, adminPassword, moderatorPassword: modPassword });
  await waitForHealth(baseUrl);

  // 1. Minimal /api/health
  {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['status', 'timestamp']);
    assert.equal(body.status, 'ok');
  }

  // 2. Strict CORS blocks arbitrary origin
  {
    const res = await fetch(`${baseUrl}/api/places`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    const opt = await fetch(`${baseUrl}/api/places`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(opt.status, 403);
  }

  // 3. Registration, duplicate email, weak password, sign-in
  const memberEmail = 'alice.reviewer@example.org';
  const badPw = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: memberEmail, password: 'short', displayName: 'Alice' }),
  });
  assert.equal(badPw.status, 400);

  const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: memberEmail, password: memberPassword, displayName: 'Alice Reviewer' }),
  });
  assert.equal(signupRes.status, 201);
  const signupData = await signupRes.json();
  const memberToken = signupData.session.access_token;
  const memberId = signupData.session.user.id;
  const authHeader = { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' };

  const dupSignup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: memberEmail, password: memberPassword, displayName: 'Alice Clone' }),
  });
  assert.equal(dupSignup.status, 409);

  // Cross-site cookie mutation rejected
  const csrfRes = await fetch(`${baseUrl}/api/account/delete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `lens_session=${memberToken}`,
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ confirmation: 'DELETE MY ACCOUNT' }),
  });
  assert.equal(csrfRes.status, 403);

  // Sign in as seeded admin & moderator
  const adminLogin = await fetch(`${baseUrl}/api/auth/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@lens.place', password: adminPassword }),
  });
  assert.equal(adminLogin.status, 200);
  const adminData = await adminLogin.json();
  const adminHeader = { Authorization: `Bearer ${adminData.session.access_token}`, 'Content-Type': 'application/json' };

  const modLogin = await fetch(`${baseUrl}/api/auth/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'moderator@lens.place', password: modPassword }),
  });
  assert.equal(modLogin.status, 200);
  const modData = await modLogin.json();
  const modHeader = { Authorization: `Bearer ${modData.session.access_token}`, 'Content-Type': 'application/json' };

  // AI place drafts: administrator-only access and input validation
  {
    const draftPayload = {
      draft: {
        name: 'AI Draft Test Cafe',
        description: 'A test draft created by the API security test.',
        locality: 'Kigali',
        country_code: 'RW',
        country_name: 'Rwanda',
        operating_status: 'unknown',
        evidence: [],
        model: 'test-model',
      },
    };

    const createDraft = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify(draftPayload),
    });
    assert.equal(createDraft.status, 201);
    const createdDraft = await createDraft.json();
    assert.ok(createdDraft.id);
    assert.equal(createdDraft.status, 'pending');

    const listDrafts = await fetch(`${baseUrl}/api/admin/ai-place-drafts?status=pending`, {
      headers: adminHeader,
    });
    assert.equal(listDrafts.status, 200);
    const listedDrafts = await listDrafts.json();
    assert.ok(listedDrafts.drafts.some((item) =>
      item.id === createdDraft.id &&
      item.data.name === 'AI Draft Test Cafe' &&
      item.status === 'pending'
    ));
    // Administrator can edit a pending AI draft
    const editedDraftPayload = {
      draft: {
        ...draftPayload.draft,
        name: 'AI Draft Test Cafe Updated',
        description: 'Updated and reviewed by the administrator.',
      },
    };

    const editDraft = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}`, {
      method: 'PATCH',
      headers: adminHeader,
      body: JSON.stringify(editedDraftPayload),
    });
    assert.equal(editDraft.status, 200);

    const listEditedDrafts = await fetch(`${baseUrl}/api/admin/ai-place-drafts?status=pending`, {
      headers: adminHeader,
    });
    assert.equal(listEditedDrafts.status, 200);
    const editedDrafts = await listEditedDrafts.json();
    assert.ok(editedDrafts.drafts.some((item) =>
      item.id === createdDraft.id &&
      item.data.name === 'AI Draft Test Cafe Updated' &&
      item.data.description === 'Updated and reviewed by the administrator.' &&
      item.status === 'pending'
    ));

    // Administrator can approve a pending draft and publish its place
    const approveDraft = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}/approve`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({}),
    });
    assert.equal(approveDraft.status, 200);
    const approvedResult = await approveDraft.json();
    assert.ok(approvedResult.id);
    assert.equal(approvedResult.status, 'published');
    assert.equal(approvedResult.draftStatus, 'approved');

    // An approved draft cannot be approved a second time
    const approveAgain = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}/approve`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({}),
    });
    assert.equal(approveAgain.status, 409);

    // Approved drafts cannot be edited
    const editApprovedDraft = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}`, {
      method: 'PATCH',
      headers: adminHeader,
      body: JSON.stringify(editedDraftPayload),
    });
    assert.equal(editApprovedDraft.status, 409);

    // Create a second draft for rejection testing
    const rejectionDraftResponse = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'AI Draft Rejection Test',
          description: 'A separate draft used to test administrator rejection.',
          locality: 'Kigali',
          country_code: 'RW',
          evidence: [],
        },
      }),
    });
    assert.equal(rejectionDraftResponse.status, 201);
    const rejectionDraft = await rejectionDraftResponse.json();

    // Administrator can reject a pending draft with a reason
    const rejectDraft = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${rejectionDraft.id}/reject`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({ reason: 'The submitted information could not be verified.' }),
    });
    assert.equal(rejectDraft.status, 200);
    const rejectedResult = await rejectDraft.json();
    assert.equal(rejectedResult.status, 'rejected');

    // A rejected draft cannot be rejected again
    const rejectAgain = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${rejectionDraft.id}/reject`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({ reason: 'Repeated rejection attempt.' }),
    });
    assert.equal(rejectAgain.status, 409);

    // Rejecting without a valid reason is not allowed
    const invalidRejectReason = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${rejectionDraft.id}/reject`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({ reason: 'No' }),
    });
    assert.equal(invalidRejectReason.status, 400);

    // Invalid IDs are rejected by both decision endpoints
    const invalidApproveId = await fetch(`${baseUrl}/api/admin/ai-place-drafts/not-a-valid-id/approve`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({}),
    });
    assert.equal(invalidApproveId.status, 404);

    const invalidRejectId = await fetch(`${baseUrl}/api/admin/ai-place-drafts/not-a-valid-id/reject`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({ reason: 'Invalid identifier test.' }),
    });
    assert.equal(invalidRejectId.status, 404);

    // Moderator and member cannot approve or reject AI drafts
    for (const [role, headers] of [['moderator', modHeader], ['member', authHeader]]) {
      const deniedApprove = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(deniedApprove.status, 403, `${role} must not approve AI drafts`);

      const deniedReject = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${rejectionDraft.id}/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Permission test rejection.' }),
      });
      assert.equal(deniedReject.status, 403, `${role} must not reject AI drafts`);
    }

    const unauthenticatedApprove = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthenticatedApprove.status, 401);

    const unauthenticatedReject = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${rejectionDraft.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Unauthenticated rejection test.' }),
    });
    assert.equal(unauthenticatedReject.status, 401);
    // Non-administrators cannot edit AI drafts
    for (const [role, headers] of [['moderator', modHeader], ['member', authHeader]]) {
      const deniedEdit = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(editedDraftPayload),
      });
      assert.equal(deniedEdit.status, 403, `${role} must not edit AI drafts`);
    }

    // Unauthenticated users cannot edit AI drafts
    const unauthenticatedEdit = await fetch(`${baseUrl}/api/admin/ai-place-drafts/${createdDraft.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editedDraftPayload),
    });
    assert.equal(unauthenticatedEdit.status, 401);

    // Invalid draft IDs must be rejected
    const invalidDraftIdEdit = await fetch(`${baseUrl}/api/admin/ai-place-drafts/not-a-valid-id`, {
      method: 'PATCH',
      headers: adminHeader,
      body: JSON.stringify(editedDraftPayload),
    });
    assert.equal(invalidDraftIdEdit.status, 404);
    for (const [role, headers] of [['moderator', modHeader], ['member', authHeader]]) {
      const deniedCreate = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
        method: 'POST',
        headers,
        body: JSON.stringify(draftPayload),
      });
      assert.equal(deniedCreate.status, 403, `${role} must not create AI drafts`);

      const deniedList = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
        headers,
      });
      assert.equal(deniedList.status, 403, `${role} must not list AI drafts`);
    }

    const unauthenticatedList = await fetch(`${baseUrl}/api/admin/ai-place-drafts`);
    assert.equal(unauthenticatedList.status, 401);

    const invalidLocation = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'Invalid Location Cafe',
          country_code: 'RW',
        },
      }),
    });
    assert.equal(invalidLocation.status, 400);

    const invalidWebsite = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'Invalid Website Cafe',
          locality: 'Kigali',
          country_code: 'RW',
          website_url: 'javascript:alert(1)',
        },
      }),
    });
    assert.equal(invalidWebsite.status, 400);

    const invalidEmail = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'Invalid Email Cafe',
          locality: 'Kigali',
          country_code: 'RW',
          email: 'not-an-email',
        },
      }),
    });
    assert.equal(invalidEmail.status, 400);

        const invalidOperatingStatus = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'Invalid Status Cafe',
          locality: 'Kigali',
          country_code: 'RW',
          operating_status: 'under_construction',
        },
      }),
    });
    assert.equal(invalidOperatingStatus.status, 400);

    const invalidEvidence = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'Invalid Evidence Cafe',
          locality: 'Kigali',
          country_code: 'RW',
          evidence: 'this should be an array',
        },
      }),
    });
    assert.equal(invalidEvidence.status, 400);
    const invalidCoordinates = await fetch(`${baseUrl}/api/admin/ai-place-drafts`, {
      method: 'POST',
      headers: adminHeader,
      body: JSON.stringify({
        draft: {
          name: 'Invalid Coordinates Cafe',
          locality: 'Kigali',
          country_code: 'RW',
          latitude: 91,
          longitude: 30,
        },
      }),
    });
    assert.equal(invalidCoordinates.status, 400);
  }
  // 4. Role enumeration & guideline history redaction & operator injection & mass assignment
  {
    const unauthRoles = await fetch(`${baseUrl}/api/data/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ table: 'user_roles', filters: { user_id: adminData.session.user.id } }),
    });
    assert.equal(unauthRoles.status, 401);

    const otherRoles = await fetch(`${baseUrl}/api/data/query`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ table: 'user_roles', filters: { user_id: adminData.session.user.id } }),
    });
    assert.equal(otherRoles.status, 403);

    const ownRoles = await fetch(`${baseUrl}/api/data/query`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ table: 'user_roles', filters: { user_id: memberId } }),
    });
    assert.equal(ownRoles.status, 200);
    assert.deepEqual((await ownRoles.json()).data, [{ role: 'registered_user' }]);

    const opInject = await fetch(`${baseUrl}/api/data/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ table: 'places', filters: { slug: { $ne: '' }, status: 'draft' } }),
    });
    assert.equal(opInject.status, 200);

    const prefUpsert = await fetch(`${baseUrl}/api/data/query`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        table: 'notification_preferences',
        operation: 'upsert',
        payload: { email_replies: false, role: 'administrator', $set: { hacked: true } },
      }),
    });
    assert.equal(prefUpsert.status, 200);
    const prefBody = await prefUpsert.json();
    assert.equal(prefBody.data[0].role, undefined, 'Mass assignment must strip disallowed fields');
    assert.equal(prefBody.data[0].email_replies, false);
  }

  // 5. Draft places never leak to public callers
  const placesRes = await fetch(`${baseUrl}/api/places`);
  assert.equal(placesRes.status, 200);
  const places = await placesRes.json();
  assert.ok(places.length > 0);
  const targetPlace = places[0];

  await fetch(`${baseUrl}/api/rpc/set_place_status`, {
    method: 'POST',
    headers: adminHeader,
    body: JSON.stringify({
      target_place_id: places[1].id,
      target_status: 'draft',
      action_reason: 'Temporarily drafted for security regression test.',
    }),
  });
  const draftLeakRes = await fetch(`${baseUrl}/api/places?status=draft`);
  const draftLeakList = await draftLeakRes.json();
  assert.ok(draftLeakList.every((p) => p.status === 'published'), 'Public /api/places?status=draft must only return published places');

  // 6. Review submission quality check, integer rating check, staff restriction, moderation flow
  const badReview = await fetch(`${baseUrl}/api/reviews`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({
      placeId: targetPlace.id,
      reviewTitle: 'gdvssd',
      reviewBody: 'frg grgs g s vgsfs gsd rgserfg sf',
      experienceRating: 5,
    }),
  });
  assert.equal(badReview.status, 400, 'POST /api/reviews must reject gibberish reviews');

  const nanRating = await fetch(`${baseUrl}/api/rpc/submit_review`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({
      target_place_id: targetPlace.id,
      review_title: 'Lovely morning coffee experience',
      review_body: 'The courtyard was calm, the staff welcomed us promptly, and the pour-over coffee tasted freshly roasted.',
      experience_rating: 'not-a-number',
    }),
  });
  assert.equal(nanRating.status, 400, 'submit_review must reject NaN rating');

  const staffReview = await fetch(`${baseUrl}/api/reviews`, {
    method: 'POST',
    headers: modHeader,
    body: JSON.stringify({
      placeId: targetPlace.id,
      reviewTitle: 'Staff review attempt',
      reviewBody: 'A moderator should never be allowed to publish a public review on the platform directory.',
      experienceRating: 4,
    }),
  });
  assert.equal(staffReview.status, 403, 'Staff must be forbidden from submitting public reviews');

  const validReview = await fetch(`${baseUrl}/api/rpc/submit_review`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({
      target_place_id: targetPlace.id,
      review_title: 'Calm courtyard and great coffee',
      review_body: 'I visited on a quiet weekday morning. Service was warm, seating was shaded, and the pour-over coffee stood out.',
      experience_rating: 5,
    }),
  });
  assert.equal(validReview.status, 201);
  const reviewId = await validReview.json();

  // Review starts pending (hidden from public)
  const publicReviewsBefore = await fetch(`${baseUrl}/api/data/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ table: 'reviews', filters: { place_id: targetPlace.id } }),
  });
  assert.equal((await publicReviewsBefore.json()).data.length, 0);

  // Member cannot self-publish
  const memberPublish = await fetch(`${baseUrl}/api/rpc/record_review_decision`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({ target_review_id: reviewId, decision: 'publish', decision_reason: 'Attempting unauthorized self publish.' }),
  });
  assert.equal(memberPublish.status, 403);

  // Moderator publishes
  const modPublish = await fetch(`${baseUrl}/api/rpc/record_review_decision`, {
    method: 'POST',
    headers: modHeader,
    body: JSON.stringify({ target_review_id: reviewId, decision: 'publish', decision_reason: 'Meets all community review guidelines.' }),
  });
  assert.equal(modPublish.status, 200);

  // Self-vote blocked via data/query
  const selfVote = await fetch(`${baseUrl}/api/data/query`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({ table: 'review_votes', operation: 'insert', payload: { review_id: reviewId } }),
  });
  assert.equal(selfVote.status, 403);

  // 7. Uploads: magic bytes validation, signed URL auth, traversal rejection
  const fakeForm = new FormData();
  fakeForm.append('file', new Blob(['not an image at all'], { type: 'image/jpeg' }), 'evil.jpg');
  const fakeUpload = await fetch(`${baseUrl}/api/uploads/review-media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberToken}` },
    body: fakeForm,
  });
  assert.equal(fakeUpload.status, 400);

  const realForm = new FormData();
  realForm.append('file', new Blob([TINY_PNG], { type: 'image/png' }), 'photo.png');
  const realUpload = await fetch(`${baseUrl}/api/uploads/review-media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${memberToken}` },
    body: realForm,
  });
  assert.equal(realUpload.status, 201);
  const uploaded = await realUpload.json();

  const directFetch = await fetch(`${baseUrl}${uploaded.path}`);
  assert.equal(directFetch.status, 403, 'Pending upload must not be served without signed URL');

  const otherSigned = await fetch(`${baseUrl}/api/uploads/review-media/signed-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: uploaded.path }),
  });
  assert.equal(otherSigned.status, 403);

  const ownerSigned = await fetch(`${baseUrl}/api/uploads/review-media/signed-url`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({ path: uploaded.path }),
  });
  assert.equal(ownerSigned.status, 200);
  const { signedUrl } = await ownerSigned.json();
  const signedGet = await fetch(`${baseUrl}${signedUrl}`);
  assert.equal(signedGet.status, 200);
  assert.equal(signedGet.headers.get('x-content-type-options'), 'nosniff');

  const traversalRes = await fetch(`${baseUrl}/uploads/..%2F..%2Fpackage.json`);
  assert.ok([400, 403, 404].includes(traversalRes.status));

  // 8. Account deletion: confirmation check, recent-auth check, cleanup + review detachment
  const wrongConfirm = await fetch(`${baseUrl}/api/account/delete`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({ confirmation: 'yes delete' }),
  });
  assert.equal(wrongConfirm.status, 400);

  const staleToken = jwt.sign(
    { id: memberId, email: memberEmail, iat: Math.floor(Date.now() / 1000) - 3600 },
    jwtSecret,
    { expiresIn: '7d' },
  );
  const staleDelete = await fetch(`${baseUrl}/api/account/delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${staleToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmation: 'DELETE MY ACCOUNT' }),
  });
  assert.equal(staleDelete.status, 401);

  const validDelete = await fetch(`${baseUrl}/api/account/delete`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify({ confirmation: 'DELETE MY ACCOUNT' }),
  });
  assert.equal(validDelete.status, 200);

  const afterDeleteSession = await fetch(`${baseUrl}/api/auth/session`, { headers: { Authorization: `Bearer ${memberToken}` } });
  assert.equal((await afterDeleteSession.json()).session, null);

  const publishedAfterDelete = await fetch(`${baseUrl}/api/data/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ table: 'reviews', filters: { place_id: targetPlace.id } }),
  });
  const detached = (await publishedAfterDelete.json()).data.find((r) => r.id === reviewId);
  assert.ok(detached, 'Published review should be retained after account deletion');
  assert.equal(detached.author_id, null, 'Published review must be detached from deleted identity');

  // 9. Rate-limit regression test on fresh server instance
  const ratePort = await getFreePort();
  const rateBase = `http://127.0.0.1:${ratePort}`;
  rateServerHandle = startApi({
    port: ratePort,
    dataPath: path.join(tmpDir, 'rate-data.json'),
    uploadDir: path.join(tmpDir, 'rate-uploads'),
    jwtSecret,
    adminPassword,
    moderatorPassword: modPassword,
  });
  await waitForHealth(rateBase);

  let saw429 = false;
  for (let i = 0; i < 27; i += 1) {
    const r = await fetch(`${rateBase}/api/auth/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.org', password: 'wrong-password-123' }),
    });
    if (r.status === 429) {
      saw429 = true;
      break;
    }
  }
  assert.equal(saw429, true, 'Auth signin endpoint must enforce rate limiting (HTTP 429)');

  console.log('API high-risk flow & security regression tests passed.');
} finally {
  await stopProcess(serverHandle?.child);
  await stopProcess(rateServerHandle?.child);
  await rm(tmpDir, { recursive: true, force: true });
}
