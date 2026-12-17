import { createClient as createSupabaseClient } from '@supabase/supabase-js';

const projectUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
const mongoApiEnabled = import.meta.env.VITE_MONGO_API_ENABLED !== 'false';
const mongoApiBase = (import.meta.env.VITE_MONGO_API_URL || '/api').replace(/\/$/, '');
const sessionKey = 'lens-mongo-session';

export let supabaseConfigError = '';

function readSession() {
  try {
    const value = JSON.parse(localStorage.getItem(sessionKey) || 'null');
    return value?.access_token ? value : null;
  } catch {
    return null;
  }
}

function writeSession(session) {
  if (session) localStorage.setItem(sessionKey, JSON.stringify(session));
  else localStorage.removeItem(sessionKey);
}

async function mongoRequest(path, { method = 'GET', body, auth = true } = {}) {
  const session = readSession();
  const headers = { 'Content-Type': 'application/json' };
  if (auth && session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
  let response;
  try {
    response = await fetch(`${mongoApiBase}${path}`, {
      method,
      headers,
      credentials: 'include',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    const error = new Error(`The LENS API at ${mongoApiBase} is unreachable. Start the API service and check its MongoDB connection.`);
    error.code = 'api_unavailable';
    throw error;
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = new Error(data?.message || data?.error || `The LENS API returned HTTP ${response.status} for ${path}.`);
    error.code = data?.error || `http_${response.status}`;
    throw error;
  }
  return data;
}

class MongoQueryBuilder {
  constructor(table) {
    this.table = table;
    this.operation = 'select';
    this.filters = {};
    this.payload = null;
    this.orderValue = null;
    this.rangeValue = null;
    this.selectValue = null;
  }

  select(value = '*', options = {}) {
    this.selectValue = value;
    if (options?.count) this.count = options.count;
    return this;
  }

  eq(column, value) {
    this.filters[column] = value;
    return this;
  }

  neq(column, value) {
    this.filters[`!${column}`] = value;
    return this;
  }

  is(column, value) {
    this.filters[`is:${column}`] = value;
    return this;
  }

  gte(column, value) {
    this.filters[`gte:${column}`] = value;
    return this;
  }

  lte(column, value) {
    this.filters[`lte:${column}`] = value;
    return this;
  }

  in(column, values) {
    this.filters[`in:${column}`] = values;
    return this;
  }

  insert(payload) {
    this.operation = 'insert';
    this.payload = Array.isArray(payload) ? payload[0] : payload;
    return this;
  }

  upsert(payload) {
    this.operation = 'upsert';
    this.payload = Array.isArray(payload) ? payload[0] : payload;
    return this;
  }

  update(payload) {
    this.operation = 'update';
    this.payload = payload;
    return this;
  }

  delete() {
    this.operation = 'delete';
    return this;
  }

  order(column, options = {}) {
    this.orderValue = { column, ...options };
    return this;
  }

  range(start, end) {
    this.rangeValue = { start, end };
    return this;
  }

  limit(count) {
    this.rangeValue = { start: 0, end: count - 1 };
    return this;
  }

  maybeSingle() {
    this.single = 'maybe';
    return this;
  }

  single() {
    this.single = true;
    return this;
  }

  async execute() {
    try {
      const result = await mongoRequest('/data/query', {
        method: 'POST',
        body: {
          table: this.table,
          operation: this.operation,
          filters: this.filters,
          payload: this.payload,
          order: this.orderValue,
          range: this.rangeValue,
        },
      });
      let data = result.data ?? null;
      if (this.operation === 'insert' && Array.isArray(data) && data.length === 1) data = data[0];
      if (this.single === 'maybe' || this.single === true) {
        data = Array.isArray(data) ? (data[0] ?? null) : data;
      }
      return { data, error: null, count: result.count ?? (Array.isArray(data) ? data.length : null) };
    } catch (error) {
      return { data: null, error, count: null };
    }
  }

  then(resolve, reject) {
    return this.execute().then(resolve, reject);
  }
}

const mongoAuthListeners = new Set();

function notifyMongoAuth(session) {
  for (const listener of mongoAuthListeners) {
    listener(session ? 'SIGNED_IN' : 'SIGNED_OUT', session);
  }
}

const mongoAuth = {
  async getSession() {
    const local = readSession();
    if (!local) return { data: { session: null }, error: null };
    try {
      const result = await mongoRequest('/auth/session');
      if (!result.session) writeSession(null);
      return { data: { session: result.session }, error: null };
    } catch (error) {
      return { data: { session: null }, error };
    }
  },
  async getUser() {
    const session = readSession();
    return { data: { user: session?.user || null }, error: null };
  },
  async signUp({ email, password, options }) {
    try {
      const result = await mongoRequest('/auth/signup', {
        method: 'POST',
        body: { email, password, displayName: options?.data?.display_name || '' },
      });
      writeSession(result.session);
      notifyMongoAuth(result.session);
      return { data: result, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
  async signInWithPassword({ email, password }) {
    try {
      const result = await mongoRequest('/auth/signin', {
        method: 'POST',
        body: { email, password },
      });
      writeSession(result.session);
      notifyMongoAuth(result.session);
      return { data: result, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
  async signOut() {
    try {
      await mongoRequest('/auth/signout', { method: 'POST' });
    } catch (error) {
      return { error };
    }
    writeSession(null);
    notifyMongoAuth(null);
    return { error: null };
  },
  async resetPasswordForEmail(email) {
    try {
      await mongoRequest('/auth/password-reset', { method: 'POST', body: { email } });
      return { data: {}, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
  async resend({ email }) {
    try {
      await mongoRequest('/auth/password-reset', { method: 'POST', body: { email } });
      return { data: {}, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
  async updateUser({ password, email } = {}) {
    try {
      if (password) await mongoRequest('/auth/update-password', { method: 'POST', body: { password } });
      if (email) await mongoRequest('/auth/update-email', { method: 'POST', body: { email } });
      return { data: { user: readSession()?.user || null }, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
  async reauthenticate() {
    const session = readSession();
    if (!session) return { data: null, error: new Error('Sign in again before changing account security settings.') };
    return { data: { success: true }, error: null };
  },
  async signInWithOAuth() {
    return { data: null, error: new Error('Google sign-in is not connected to the local Mongo backend.') };
  },
  onAuthStateChange(callback) {
    mongoAuthListeners.add(callback);
    const session = readSession();
    window.setTimeout(() => callback(session ? 'SIGNED_IN' : 'SIGNED_OUT', session), 0);
    return { data: { subscription: { unsubscribe: () => mongoAuthListeners.delete(callback) } } };
  },
};

const mongoStorage = {
  from(bucket) {
    return {
      async upload(filePath, file, options = {}) {
        const form = new FormData();
        form.append('file', file);
        const session = readSession();
        const response = await fetch(`${mongoApiBase}/uploads/${encodeURIComponent(bucket)}`, {
          method: 'POST',
          headers: session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {},
          credentials: 'include',
          body: form,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data?.message || 'Upload could not be completed.');
        return { data: { path: data.path }, error: null };
      },
      async remove(paths) {
        try {
          const result = await mongoRequest(`/uploads/${encodeURIComponent(bucket)}/remove`, {
            method: 'POST',
            body: { paths },
          });
          return { data: result.data || [], error: null };
        } catch (error) {
          return { data: null, error };
        }
      },
      getPublicUrl(filePath) {
        return { data: { publicUrl: filePath.startsWith('/uploads/') ? filePath : `${mongoApiBase.replace('/api', '')}/uploads/${encodeURIComponent(filePath)}` } };
      },
      async createSignedUrl(filePath) {
        try {
          const result = await mongoRequest(`/uploads/${encodeURIComponent(bucket)}/signed-url`, {
            method: 'POST',
            body: { path: filePath },
          });
          return { data: { signedUrl: result.signedUrl }, error: null };
        } catch (error) {
          return { data: null, error };
        }
      },
    };
  },
};

const mongoSupabase = {
  auth: mongoAuth,
  storage: mongoStorage,
  functions: {
    async invoke(name, options = {}) {
      if (name !== 'delete-account') {
        return { data: null, error: new Error(`Server function ${name} is not available in the Mongo backend.`) };
      }
      try {
        const data = await mongoRequest('/account/delete', { method: 'POST', body: options.body || {} });
        return { data, error: null };
      } catch (error) {
        return { data: null, error };
      }
    },
  },
  from: (table) => new MongoQueryBuilder(table),
  async rpc(name, args = {}) {
    try {
      const data = await mongoRequest(`/rpc/${encodeURIComponent(name)}`, { method: 'POST', body: args });
      return { data, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },
};

let supabase = null;

if (mongoApiEnabled) {
  supabaseConfigError = '';
  supabase = mongoSupabase;
} else if (projectUrl && publishableKey) {
  try {
    supabase = createSupabaseClient(projectUrl, publishableKey, {
      auth: {
        flowType: 'pkce',
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
      },
    });
  } catch (error) {
    supabaseConfigError = error.message || 'Supabase could not be initialized.';
  }
} else {
  supabaseConfigError = 'Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY to enable the hosted Supabase backend.';
  supabase = null;
}

export { supabase };
export const googleOAuthEnabled = import.meta.env.VITE_GOOGLE_OAUTH_ENABLED === 'true';
export const backendConfigured = Boolean(supabase);

export function requireSupabase() {
  if (!supabase) throw new Error(supabaseConfigError || 'LENS backend is not configured.');
  return supabase;
}

export function safeReturnPath(value, fallback = '/') {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return fallback;
  try {
    const parsed = new URL(value, window.location.origin);
    return parsed.origin === window.location.origin ? `${parsed.pathname}${parsed.search}${parsed.hash}` : fallback;
  } catch {
    return fallback;
  }
}

export function authErrorMessage(error) {
  const message = (error?.message || '').toLowerCase();
  const code = error?.code || '';
  if (code === 'invalid_credentials' || message.includes('invalid login credentials') || message.includes('email and password')) {
    return 'That email and password combination was not recognized.';
  }
  if (code === 'email_not_confirmed' || message.includes('email not confirmed')) {
    return 'Verify your email address before contributing.';
  }
  if (code === 'user_already_exists' || message.includes('already registered') || message.includes('already use')) {
    return 'An account may already use that email. Try signing in or requesting a password reset.';
  }
  if (message.includes('weak password') || message.includes('at least 12')) {
    return 'Choose a stronger password with at least 12 characters.';
  }
  if (message.includes('provider is not enabled')) {
    return 'Google sign-in is not enabled for this LENS project yet.';
  }
  return error?.message || 'The request could not be completed. Please try again.';
}
