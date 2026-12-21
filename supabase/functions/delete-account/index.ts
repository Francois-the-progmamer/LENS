import { createClient } from 'npm:@supabase/supabase-js@2';

const allowedOrigins = new Set(
  (Deno.env.get('LENS_ALLOWED_ORIGINS') || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);

function responseHeaders(origin: string | null) {
  const headers = new Headers({
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });
  if (origin && allowedOrigins.has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }
  return headers;
}

function decodeClaims(token: string): Record<string, unknown> | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const MAX_LIST_DEPTH = 6;

async function listUserFiles(
  userId: string,
  bucket: ReturnType<ReturnType<typeof createClient>['storage']['from']>,
) {
  const paths: string[] = [];
  const listDirectory = async (path: string) => {
    const entries: Array<{ name: string; id: string | null }> = [];
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await bucket.list(path, {
        limit: 100,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      });
      if (error) throw error;
      entries.push(...(data || []));
      if ((data || []).length < 100) return entries;
    }
  };

  const walk = async (prefix: string, depth: number) => {
    if (depth > MAX_LIST_DEPTH) {
      throw new Error('User storage directory depth exceeded cleanup limit.');
    }
    const entries = await listDirectory(prefix);
    for (const entry of entries) {
      if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/')) {
        continue;
      }
      const fullPath = `${prefix}/${entry.name}`;
      if (entry.id) {
        paths.push(fullPath);
      } else {
        await walk(fullPath, depth + 1);
      }
    }
  };

  await walk(userId, 0);
  return paths;
}

Deno.serve(async (request) => {
  const origin = request.headers.get('origin');
  const headers = responseHeaders(origin);

  if (origin && !allowedOrigins.has(origin)) {
    return new Response(JSON.stringify({ error: 'origin_not_allowed' }), { status: 403, headers });
  }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers });
  }

  const authorization = request.headers.get('authorization') || '';
  const tokenMatch = authorization.match(/^Bearer ([A-Za-z0-9._-]+)$/);
  if (!tokenMatch) {
    return new Response(JSON.stringify({ error: 'authentication_required' }), { status: 401, headers });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'invalid_json' }), { status: 400, headers });
  }
  if (!body || typeof body !== 'object' || (body as Record<string, unknown>).confirmation !== 'DELETE MY ACCOUNT') {
    return new Response(JSON.stringify({ error: 'confirmation_phrase_required' }), { status: 400, headers });
  }

  const projectUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!projectUrl || !serviceKey) {
    return new Response(JSON.stringify({ error: 'account_deletion_service_not_configured' }), { status: 503, headers });
  }

  const token = tokenMatch[1];
  const admin = createClient(projectUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Verify the JWT with Supabase Auth before trusting any decoded claim.
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  const claims = decodeClaims(token);
  if (userError || !userData.user || !claims || claims.sub !== userData.user.id) {
    return new Response(JSON.stringify({ error: 'invalid_session' }), { status: 401, headers });
  }

  const authTime = typeof claims.auth_time === 'number' ? claims.auth_time : 0;
  const now = Math.floor(Date.now() / 1000);
  if (!authTime || authTime > now + 60 || now - authTime > 600) {
    return new Response(JSON.stringify({ error: 'recent_authentication_required' }), { status: 401, headers });
  }

  const { error: auditError } = await admin.from('security_events').insert({
    actor_id: userData.user.id,
    event_type: 'account_deletion_requested',
    details: { method: 'authenticated_account_settings' },
  });
  if (auditError) {
    console.error('Account deletion audit record failed:', auditError.message);
    return new Response(JSON.stringify({ error: 'account_deletion_audit_failed' }), { status: 503, headers });
  }

  for (const bucketName of ['review-media', 'profile-photos']) {
    const bucket = admin.storage.from(bucketName);
    let paths: string[];
    try {
      paths = await listUserFiles(userData.user.id, bucket);
    } catch (error) {
      console.error(`Account ${bucketName} enumeration failed:`, error instanceof Error ? error.message : 'unknown error');
      return new Response(JSON.stringify({ error: 'account_media_cleanup_failed' }), { status: 503, headers });
    }

    for (let index = 0; index < paths.length; index += 100) {
      const { error } = await bucket.remove(paths.slice(index, index + 100));
      if (error) {
        console.error(`Account ${bucketName} cleanup failed:`, error.message);
        return new Response(JSON.stringify({ error: 'account_media_cleanup_failed' }), { status: 503, headers });
      }
    }
  }

  const { error: deleteError } = await admin.auth.admin.deleteUser(userData.user.id);
  if (deleteError) {
    console.error('Account deletion failed:', deleteError.message);
    return new Response(JSON.stringify({ error: 'account_deletion_failed' }), { status: 503, headers });
  }

  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
});
