import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  Check,
  Eye,
  EyeOff,
  MailCheck,
  ShieldCheck,
} from 'lucide-react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from './AuthContext';
import {
  authErrorMessage,
  isMongoBackend,
  safeReturnPath,
  supabase,
  supabaseConfigError,
} from '../lib/supabase';
import Brand from '../Brand';
import RwandaPanorama from '../RwandaPanorama';

function evaluatePassword(password) {
  const value = String(password || '');
  return {
    length: value.length >= 12,
    letter: /[a-zA-Z]/.test(value),
    numberOrSymbol: /[\d\W_]/.test(value),
    noEdgeSpaces: value.length === 0 || value === value.trim(),
  };
}

function PasswordRequirements({ password, id }) {
  const checks = useMemo(() => evaluatePassword(password), [password]);
  const items = [
    ['length', 'At least 12 characters'],
    ['letter', 'Contains letters'],
    ['numberOrSymbol', 'Includes a number or symbol'],
  ];
  return (
    <ul className="password-checklist" id={id} aria-live="polite">
      {items.map(([key, label]) => (
        <li key={key} className={checks[key] ? 'met' : ''}>
          {checks[key] ? <Check size={12} aria-hidden="true" /> : <span className="check-dot" aria-hidden="true" />}
          <span>{label}</span>
        </li>
      ))}
    </ul>
  );
}

function PasswordInput({
  id,
  name,
  value,
  onChange,
  autoComplete,
  minLength,
  maxLength = 128,
  required = true,
  placeholder,
  ariaDescribedBy,
  ariaInvalid,
}) {
  const [visible, setVisible] = useState(false);
  return (
    <span className="password-wrap">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        name={name}
        value={value}
        onChange={onChange}
        autoComplete={autoComplete}
        minLength={minLength}
        maxLength={maxLength}
        required={required}
        placeholder={placeholder}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid ? 'true' : undefined}
      />
      <button
        type="button"
        className="password-toggle"
        onClick={() => setVisible((current) => !current)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
      >
        {visible ? <EyeOff size={17} /> : <Eye size={17} />}
      </button>
    </span>
  );
}

export function BackendNotice({ title = 'Accounts are not connected yet.' }) {
  return (
    <div className="backend-notice" role="status">
      <ShieldCheck size={22} />
      <div>
        <h2>{title}</h2>
        <p>{supabaseConfigError || 'The account service is currently unavailable. Verify your database configuration and restart the server.'}</p>
        <Link className="text-link" to="/help">Read the setup notes <ArrowRight size={14} /></Link>
      </div>
    </div>
  );
}

function AuthLayout({ children }) {
  return (
    <section className="auth-page page-shell">
      <div className="auth-art">
        <RwandaPanorama className="rwanda-panorama--auth" />
        <div className="auth-art-copy">
          <p className="eyebrow">The world looks different together</p>
          <h2>Make room<br />for a new <em>perspective.</em></h2>
        </div>
      </div>
      <div className="auth-content">
        <Brand className="brand auth-brand" />
        {children}
      </div>
    </section>
  );
}

export function AuthPage({ mode }) {
  const {
    configured,
    googleOAuthEnabled,
    googleAuthMode,
    emailDeliveryEnabled,
    refreshSession,
  } = useAuth();
  const [searchParams] = useSearchParams();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [message, setMessage] = useState('');
  const [submittedEmail, setSubmittedEmail] = useState('');
  const oauthCleanupRef = useRef(null);
  const navigate = useNavigate();
  const isSignup = mode === 'sign-up';
  const returnTo = safeReturnPath(searchParams.get('next'), '/');

  useEffect(() => {
    setError('');
    setErrorCode('');
    setMessage('');
    setSubmittedEmail('');
  }, [mode]);

  useEffect(() => () => {
    oauthCleanupRef.current?.();
  }, []);

  const needsVerificationResend = !isSignup
    && Boolean(email.trim())
    && (errorCode === 'email_not_confirmed' || /confirm|verify your email/i.test(error));

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setErrorCode('');
    setMessage('');

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError('Enter a valid email address.');
      return;
    }

    if (isSignup) {
      const cleanName = name.trim();
      if (cleanName.length < 2) {
        setError('Enter your display name (at least 2 characters).');
        return;
      }
      const checks = evaluatePassword(password);
      if (!checks.length) {
        setError('Choose a password with at least 12 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('The passwords do not match.');
        return;
      }
      if (!acceptedTerms) {
        setError('Please accept the Terms and Privacy Policy to create an account.');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (isSignup) {
        const cleanName = name.trim();
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            data: { display_name: cleanName },
            emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(returnTo)}`,
          },
        });
        if (signUpError) throw signUpError;
        const verificationRequired = !data.session
          || !(data.session.user?.email_confirmed_at || data.session.user?.confirmed_at);
        setSubmittedEmail(verificationRequired ? cleanEmail : '');
        setPassword('');
        setConfirmPassword('');
        if (verificationRequired) {
          setMessage('Your account was created. Check your inbox and verify your email address before contributing.');
        } else {
          setMessage('Your account is ready. Redirecting you now…');
          window.setTimeout(() => navigate(returnTo, { replace: true }), 600);
        }
      } else {
        const { error: signInError } = await supabase.auth.signInWithPassword({ email: cleanEmail, password });
        if (signInError) throw signInError;
        navigate(returnTo, { replace: true });
      }
    } catch (requestError) {
      setErrorCode(String(requestError?.code || ''));
      setError(authErrorMessage(requestError));
    } finally {
      setSubmitting(false);
    }
  };

  const googleSignIn = async () => {
    setError('');
    setErrorCode('');
    if (!googleOAuthEnabled) {
      setError('Google sign-in is currently unavailable on this server.');
      return;
    }

    if (!isMongoBackend) {
      setSubmitting(true);
      try {
        const { error: oauthError } = await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(returnTo)}` },
        });
        if (oauthError) throw oauthError;
      } catch (requestError) {
        setError(authErrorMessage(requestError));
        setSubmitting(false);
      }
      return;
    }

    if (googleAuthMode === 'firebase') {
      setSubmitting(true);
      try {
        const { error: firebaseError } = await supabase.auth.signInWithFirebaseGoogle();
        if (firebaseError) throw firebaseError;
        navigate(returnTo, { replace: true });
      } catch (requestError) {
        setError(authErrorMessage(requestError));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    oauthCleanupRef.current?.();
    const popup = window.open('about:blank', 'lens_google_oauth', 'width=540,height=680,menubar=no,toolbar=no,status=no');
    if (!popup) {
      setError('Allow popups for this site in your browser to continue with Google sign-in.');
      return;
    }

    setSubmitting(true);
    let settled = false;
    let pollTimer = null;

    const cleanup = () => {
      window.removeEventListener('message', handleMessage);
      if (pollTimer) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      oauthCleanupRef.current = null;
    };

    const completeSuccess = async (nextTarget) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const session = await refreshSession();
        if (session?.user) {
          navigate(safeReturnPath(nextTarget, returnTo), { replace: true });
          return;
        }
        setError('Google sign-in finished, but no active session was found. Please try again.');
      } catch (sessionError) {
        setError(authErrorMessage(sessionError));
      } finally {
        setSubmitting(false);
      }
    };

    const handleMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      if (event.source && event.source !== popup) return;
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        void completeSuccess(event.data.next);
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        settled = true;
        cleanup();
        setError(event.data.error || 'Google sign-in could not be completed.');
        setSubmitting(false);
      }
    };

    oauthCleanupRef.current = cleanup;
    window.addEventListener('message', handleMessage);

    pollTimer = window.setInterval(() => {
      if (popup.closed && !settled) {
        settled = true;
        cleanup();
        void refreshSession().then((session) => {
          if (session?.user) {
            navigate(returnTo, { replace: true });
          } else {
            setSubmitting(false);
          }
        }).catch(() => {
          setSubmitting(false);
        });
      }
    }, 500);

    try {
      const url = await supabase.auth.getGoogleOAuthUrl(returnTo);
      if (popup.closed) {
        settled = true;
        cleanup();
        setSubmitting(false);
        return;
      }
      popup.location.href = url;
    } catch (requestError) {
      settled = true;
      cleanup();
      try { popup.close(); } catch {}
      setError(authErrorMessage(requestError));
      setSubmitting(false);
    }
  };

  if (!configured) {
    return <AuthLayout><BackendNotice title="Connect an authentication service to enable sign-in." /></AuthLayout>;
  }

  return (
    <AuthLayout>
      <p className="eyebrow">{isSignup ? 'Join the community' : 'Welcome back'}</p>
      <h1>{isSignup ? 'Create your account.' : 'Good to see you.'}</h1>
      <p>{isSignup ? 'Save places and share what you know.' : 'Sign in to pick up where you left off.'}</p>

      {message && (
        <div className="auth-feedback" role="status">
          <MailCheck size={17} aria-hidden="true" />
          <div>
            <span>{message}</span>
            {isSignup && submittedEmail && emailDeliveryEnabled && (
              <ResendVerification email={submittedEmail} />
            )}
            {isSignup && submittedEmail && !emailDeliveryEnabled && (
              <p className="provider-note">Verification emails are disabled until SMTP credentials are configured on this server.</p>
            )}
          </div>
        </div>
      )}

      {error && (
        <div className="form-error" role="alert" id="auth-form-error">
          <AlertCircle size={15} aria-hidden="true" />
          <div>
            <span>{error}</span>
            {needsVerificationResend && emailDeliveryEnabled && (
              <ResendVerification email={email.trim().toLowerCase()} />
            )}
          </div>
        </div>
      )}

      <form className="auth-form" onSubmit={submit} noValidate>
        {isSignup && (
          <label className="form-section" htmlFor="auth-name">
            <span className="field-label">Your name</span>
            <input
              id="auth-name"
              name="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="name"
              required
              minLength="2"
              maxLength="80"
              placeholder="How should we call you?"
            />
          </label>
        )}
        <label className="form-section" htmlFor="auth-email">
          <span className="field-label">Email address</span>
          <input
            id="auth-email"
            type="email"
            name="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="email"
            required
            maxLength="254"
            placeholder="you@example.com"
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? 'auth-form-error' : undefined}
          />
        </label>
        <label className="form-section" htmlFor="auth-password">
          <span className="field-label">Password</span>
          <PasswordInput
            id="auth-password"
            name="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete={isSignup ? 'new-password' : 'current-password'}
            minLength={isSignup ? 12 : undefined}
            placeholder={isSignup ? 'At least 12 characters' : 'Enter your password'}
            ariaDescribedBy={isSignup ? 'password-requirements' : undefined}
            ariaInvalid={Boolean(error)}
          />
          {isSignup && <PasswordRequirements password={password} id="password-requirements" />}
        </label>
        {isSignup && (
          <label className="form-section" htmlFor="auth-confirm-password">
            <span className="field-label">Confirm password</span>
            <PasswordInput
              id="auth-confirm-password"
              name="confirmPassword"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              autoComplete="new-password"
              minLength={12}
              placeholder="Re-enter your password"
              ariaInvalid={Boolean(confirmPassword && password !== confirmPassword)}
            />
            {confirmPassword && password !== confirmPassword && (
              <small className="field-inline-error">Passwords do not match yet.</small>
            )}
          </label>
        )}
        {isSignup && (
          <label className="checkbox-field auth-check">
            <input
              type="checkbox"
              checked={acceptedTerms}
              onChange={(event) => setAcceptedTerms(event.target.checked)}
              required
            />
            <span>I agree to the <Link to="/terms">Terms</Link> and <Link to="/privacy">Privacy Policy</Link>.</span>
          </label>
        )}
        {!isSignup && (
          <Link className="forgot-link" to={`/forgot-password?next=${encodeURIComponent(returnTo)}`}>
            Forgot your password?
          </Link>
        )}
        <button className="button button-dark auth-submit" type="submit" disabled={submitting}>
          {submitting ? 'Please wait…' : isSignup ? 'Create account' : 'Sign in'} <ArrowRight size={16} />
        </button>
      </form>

      <div className="auth-divider"><span>or</span></div>
      <button
        className="button button-light google-button"
        type="button"
        onClick={googleSignIn}
        disabled={submitting || !googleOAuthEnabled}
      >
        <span className="google-g" aria-hidden="true">G</span>
        Continue with Google
      </button>
      {!googleOAuthEnabled && (
        <p className="provider-note">Google sign-in is disabled until Google OAuth credentials are configured on the server.</p>
      )}
      <p className="auth-switch">
        {isSignup ? 'Already have an account?' : 'New to LENS?'}{' '}
        <Link to={isSignup ? `/sign-in?next=${encodeURIComponent(returnTo)}` : `/sign-up?next=${encodeURIComponent(returnTo)}`}>
          {isSignup ? 'Sign in' : 'Create an account'} <ArrowUpRight size={14} />
        </Link>
      </p>
      <p className="auth-note"><ShieldCheck size={14} /> Passwords are securely hashed and account sessions are stored using HTTP-only cookies or the configured auth provider.</p>
    </AuthLayout>
  );
}

function ResendVerification({ email }) {
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const resend = async () => {
    setError('');
    setSending(true);
    try {
      const { error: resendError } = await supabase.auth.resend({
        type: 'signup',
        email: email.trim().toLowerCase(),
      });
      if (resendError) throw resendError;
      setSent(true);
    } catch (requestError) {
      setError(authErrorMessage(requestError));
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="resend-verification">
      <button className="text-link" type="button" onClick={resend} disabled={sending}>
        {sending ? 'Sending…' : sent ? 'Verification link sent — send again' : `Resend verification to ${email}`}{' '}
        <ArrowRight size={14} />
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

export function ForgotPassword() {
  const { configured, emailDeliveryEnabled } = useAuth();
  const [searchParams] = useSearchParams();
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const returnTo = safeReturnPath(searchParams.get('next'), '/');

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setMessage('');
    if (!emailDeliveryEnabled) {
      setError('Automated password recovery email is not configured on this server yet. Contact hellolens.place@gmail.com or sign in with Google if your account uses it.');
      return;
    }
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError('Enter a valid email address.');
      return;
    }
    setSubmitting(true);
    try {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent('/reset-password')}`,
      });
      if (resetError) throw resetError;
      setMessage('If an account matches that address, password recovery instructions have been sent.');
    } catch (requestError) {
      setError(authErrorMessage(requestError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout>
      <p className="eyebrow">Account recovery</p>
      <h1>Reset your password.</h1>
      <p>{emailDeliveryEnabled ? 'We’ll send a secure recovery link if an account matches your email.' : 'Automated recovery emails are currently unavailable on this environment. You can still sign in with Google or contact hellolens.place@gmail.com for assistance.'}</p>
      {!configured ? <BackendNotice /> : (
        <>
          {!emailDeliveryEnabled && (
            <p className="auth-status-banner" role="status">
              Transactional email delivery (SMTP) has not been configured yet on this server.
            </p>
          )}
          {message && <p className="auth-feedback" role="status">{message}</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <form className="auth-form" onSubmit={submit} noValidate>
            <label className="form-section" htmlFor="forgot-email">
              <span className="field-label">Email address</span>
              <input
                id="forgot-email"
                type="email"
                name="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="email"
                required
                maxLength="254"
                placeholder="you@example.com"
              />
            </label>
            <button
              className="button button-dark auth-submit"
              type="submit"
              disabled={submitting || !emailDeliveryEnabled}
            >
              {submitting ? 'Sending…' : 'Send recovery link'} <ArrowRight size={16} />
            </button>
          </form>
        </>
      )}
      <p className="auth-switch">
        <Link to={`/sign-in?next=${encodeURIComponent(returnTo)}`}>
          Back to sign in <ArrowRight size={14} />
        </Link>
      </p>
    </AuthLayout>
  );
}

export function ResetPassword() {
  const { configured, loading, user } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setMessage('');
    const checks = evaluatePassword(password);
    if (!checks.length) {
      setError('Choose a password with at least 12 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('The passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const { error: updateError } = await supabase.auth.updateUser({ password });
      if (updateError) throw updateError;
      setMessage('Your password has been updated. Redirecting to your account…');
      setPassword('');
      setConfirmPassword('');
      window.setTimeout(() => navigate('/settings', { replace: true }), 1200);
    } catch (requestError) {
      setError(authErrorMessage(requestError));
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) return <AuthLayout><p role="status">Checking your recovery session…</p></AuthLayout>;
  if (!configured) return <AuthLayout><BackendNotice /></AuthLayout>;
  if (!user) return <Navigate to="/forgot-password" replace />;
  return (
    <AuthLayout>
      <p className="eyebrow">Secure recovery</p>
      <h1>Choose a new password.</h1>
      <p>Use at least 12 characters. Avoid reusing an older password.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="auth-feedback" role="status">{message}</p>}
      <form className="auth-form" onSubmit={submit} noValidate>
        <label className="form-section" htmlFor="reset-password">
          <span className="field-label">New password</span>
          <PasswordInput
            id="reset-password"
            name="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            minLength={12}
            placeholder="At least 12 characters"
            ariaDescribedBy="reset-password-requirements"
          />
          <PasswordRequirements password={password} id="reset-password-requirements" />
        </label>
        <label className="form-section" htmlFor="reset-confirm-password">
          <span className="field-label">Confirm new password</span>
          <PasswordInput
            id="reset-confirm-password"
            name="confirmPassword"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            autoComplete="new-password"
            minLength={12}
            placeholder="Re-enter your new password"
            ariaInvalid={Boolean(confirmPassword && password !== confirmPassword)}
          />
          {confirmPassword && password !== confirmPassword && (
            <small className="field-inline-error">Passwords do not match yet.</small>
          )}
        </label>
        <button className="button button-dark auth-submit" type="submit" disabled={submitting}>
          {submitting ? 'Updating…' : 'Update password'} <ArrowRight size={16} />
        </button>
      </form>
    </AuthLayout>
  );
}

export function AuthCallback() {
  const { loading, user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const verifiedTokenRef = useRef('');
  const search = new URLSearchParams(location.search);
  const providerError = search.get('error_description') || search.get('error');
  const token = search.get('token');
  const tokenType = search.get('type');
  const next = safeReturnPath(search.get('next'), '/');

  useEffect(() => {
    if (providerError) {
      setError('The sign-in link could not be verified or has expired. Request a new link and try again.');
      return;
    }

    if (token && (tokenType === 'signup' || tokenType === 'email_change' || tokenType === 'recovery')) {
      const cacheKey = `${tokenType}:${token}`;
      if (verifiedTokenRef.current === cacheKey) return;
      verifiedTokenRef.current = cacheKey;

      const verify = tokenType === 'recovery'
        ? supabase.auth.verifyRecovery({ token })
        : supabase.auth.verifyEmail({ token, type: tokenType });

      void verify.then(({ error: verifyError }) => {
        if (verifyError) {
          setError(authErrorMessage(verifyError));
          return;
        }
        navigate(tokenType === 'recovery' ? '/reset-password' : next, { replace: true });
      });
      return;
    }

    if (!loading && user) navigate(next, { replace: true });
  }, [loading, user, next, navigate, providerError, token, tokenType]);

  if (!supabase) return <AuthLayout><BackendNotice /></AuthLayout>;
  return (
    <AuthLayout>
      <p className="eyebrow">Secure sign-in</p>
      <h1>{error ? 'We could not verify that link.' : 'Completing sign-in…'}</h1>
      {error ? (
        <>
          <p className="form-error" role="alert">{error}</p>
          <div className="auth-callback-actions">
            <Link className="button button-dark" to="/sign-in">Back to sign in <ArrowRight size={15} /></Link>
            <Link className="text-link" to="/forgot-password">Request a recovery link <ArrowRight size={14} /></Link>
          </div>
        </>
      ) : (
        <p role="status">Your session is being securely verified.</p>
      )}
    </AuthLayout>
  );
}

export function ProtectedRoute({ children, roles = [], requireVerified = true }) {
  const { configured, loading, user, role, emailDeliveryEnabled, authError } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [verificationSignOutError, setVerificationSignOutError] = useState('');
  const [verificationSignOutBusy, setVerificationSignOutBusy] = useState(false);

  const signOutUnverifiedUser = async () => {
    setVerificationSignOutError('');
    setVerificationSignOutBusy(true);
    try {
      const { error } = await supabase.auth.signOut();
      if (error) throw error;
      navigate('/sign-in', { replace: true });
    } catch (error) {
      setVerificationSignOutError(error.message || 'You could not be signed out. Please try again.');
    } finally {
      setVerificationSignOutBusy(false);
    }
  };

  if (!configured) return <AuthLayout><BackendNotice title="This account feature is unavailable until LENS is configured." /></AuthLayout>;
  if (loading) return <AuthLayout><p role="status">Checking your account…</p></AuthLayout>;
  if (!user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/sign-in?next=${encodeURIComponent(next)}`} replace />;
  }
  if (requireVerified && !user.email_confirmed_at && !user.confirmed_at) {
    return (
      <AuthLayout>
        <p className="eyebrow">Email verification</p>
        <h1>Check your inbox.</h1>
        <p>Verify your email address before using account features.</p>
        {emailDeliveryEnabled ? (
          <ResendVerification email={user.email || ''} />
        ) : (
          <p className="auth-status-banner" role="status">Verification emails are disabled until SMTP credentials are configured on this server.</p>
        )}
        {verificationSignOutError && <p className="form-error" role="alert">{verificationSignOutError}</p>}
        <button className="button button-dark" type="button" onClick={signOutUnverifiedUser} disabled={verificationSignOutBusy}>
          {verificationSignOutBusy ? 'Signing out…' : 'Sign out and return to sign in'} <ArrowRight size={15} />
        </button>
      </AuthLayout>
    );
  }
  if (authError) return <AuthLayout><div className="form-error" role="alert">{authError}</div></AuthLayout>;
  if (roles.length && !roles.includes(role)) {
    return (
      <AuthLayout>
        <p className="eyebrow">Restricted access</p>
        <h1>You don’t have permission.</h1>
        <p>This area is limited to authorized LENS staff. Business affiliation does not grant moderation or administrator privileges.</p>
        <Link className="button button-dark" to="/">Return home <ArrowRight size={15} /></Link>
      </AuthLayout>
    );
  }
  return children;
}

export function SignedInRedirect({ children }) {
  const { configured, loading, user } = useAuth();
  if (configured && !loading && user) return <Navigate to="/settings" replace />;
  return children;
}
