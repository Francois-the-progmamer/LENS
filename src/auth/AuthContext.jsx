import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { getAuthConfig, googleOAuthEnabled as defaultGoogleOAuthEnabled, supabase } from '../lib/supabase';

const AuthContext = createContext(null);
const SavedPlacesContext = createContext(null);
const localSavedKey = 'lens-saved-places';

function readLocalSaved() {
  try {
    const value = JSON.parse(localStorage.getItem(localSavedKey) || '[]');
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [profile, setProfile] = useState(null);
  const [role, setRole] = useState(null);
  const [loading, setLoading] = useState(Boolean(supabase));
  const [authError, setAuthError] = useState('');
  const [authCapabilities, setAuthCapabilities] = useState({
    googleOAuthEnabled: defaultGoogleOAuthEnabled,
    googleAuthMode: 'firebase',
    emailDeliveryEnabled: false,
  });
  const generation = useRef(0);

  const loadAccess = useCallback(async (userId, currentGeneration) => {
    const [profileResult, rolesResult] = await Promise.all([
      supabase.from('profiles').select('id,handle,display_name,bio,avatar_path,is_public').eq('id', userId).maybeSingle(),
      supabase.from('user_roles').select('role').eq('user_id', userId),
    ]);
    if (profileResult.error) throw profileResult.error;
    if (rolesResult.error) throw rolesResult.error;
    if (currentGeneration !== generation.current) return;

    const roles = (rolesResult.data || []).map((item) => item.role);
    const currentRole = roles.includes('administrator')
      ? 'administrator'
      : roles.includes('moderator')
        ? 'moderator'
        : roles.includes('staff')
          ? 'staff'
          : roles.includes('registered_user')
          ? 'registered_user'
          : null;

    setProfile(profileResult.data);
    setRole(currentRole);
    setAuthError('');
  }, []);

  useEffect(() => {
    let active = true;
    getAuthConfig().then((capabilities) => {
      if (active) setAuthCapabilities(capabilities);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return undefined;
    }

    let active = true;
    const applySession = async (nextSession) => {
      const currentGeneration = ++generation.current;
      if (!active) return;
      setSession(nextSession);
      setProfile(null);
      setRole(null);
      if (!nextSession?.user) {
        setAuthError('');
        setLoading(false);
        return;
      }

      setLoading(true);
      try {
        await loadAccess(nextSession.user.id, currentGeneration);
      } catch (error) {
        if (active && currentGeneration === generation.current) {
          setAuthError(error.message || 'Your account permissions could not be loaded.');
        }
      } finally {
        if (active && currentGeneration === generation.current) setLoading(false);
      }
    };

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      window.setTimeout(() => { void applySession(nextSession); }, 0);
    });

    supabase.auth.getSession().then(({ data, error }) => {
      if (error) throw error;
      return applySession(data.session);
    }).catch((error) => {
      if (active) {
        setAuthError(error.message || 'The authentication session could not be restored.');
        setLoading(false);
      }
    });

    return () => {
      active = false;
      generation.current += 1;
      subscription.unsubscribe();
    };
  }, [loadAccess]);

  const refreshProfile = useCallback(async () => {
    if (!supabase || !session?.user) return;
    await loadAccess(session.user.id, generation.current);
  }, [loadAccess, session?.user]);

  const refreshSession = useCallback(async () => {
    if (!supabase) return null;
    const result = typeof supabase.auth.syncSession === 'function'
      ? await supabase.auth.syncSession()
      : await supabase.auth.getSession();
    return result?.data?.session || null;
  }, []);

  const value = useMemo(() => ({
    configured: Boolean(supabase),
    user: session?.user || null,
    session,
    profile,
    role,
    loading,
    authError,
    googleOAuthEnabled: authCapabilities.googleOAuthEnabled,
    googleAuthMode: authCapabilities.googleAuthMode,
    emailDeliveryEnabled: authCapabilities.emailDeliveryEnabled,
    refreshProfile,
    refreshSession,
  }), [session, profile, role, loading, authError, authCapabilities, refreshProfile, refreshSession]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider.');
  return context;
}

export function SavedPlacesProvider({ children }) {
  const { configured, user } = useAuth();
  const [savedIds, setSavedIds] = useState(() => new Set(configured ? [] : readLocalSaved()));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    if (!configured) {
      setSavedIds(new Set(readLocalSaved()));
      setError('');
      return undefined;
    }
    if (!user) {
      setSavedIds(new Set());
      setLoading(false);
      setError('');
      return undefined;
    }

    setLoading(true);
    setError('');
    supabase.from('saved_places').select('place_id').eq('user_id', user.id)
      .then(({ data, error }) => {
        if (error) throw error;
        if (active) setSavedIds(new Set((data || []).map((row) => row.place_id)));
      })
      .catch((loadError) => {
        if (active) setError(loadError.message || 'Saved places could not be loaded.');
      })
      .finally(() => { if (active) setLoading(false); });

    return () => { active = false; };
  }, [configured, user?.id]);

  const toggleSaved = useCallback(async (placeId) => {
    if (!configured) {
      const next = new Set(readLocalSaved());
      if (next.has(placeId)) next.delete(placeId);
      else next.add(placeId);
      localStorage.setItem(localSavedKey, JSON.stringify([...next]));
      setSavedIds(next);
      return next.has(placeId);
    }
    if (!user) {
      const error = new Error('Sign in to save places to your account.');
      error.code = 'authentication_required';
      throw error;
    }

    if (savedIds.has(placeId)) {
      const { error } = await supabase.from('saved_places').delete().eq('user_id', user.id).eq('place_id', placeId);
      if (error) throw error;
      setSavedIds((current) => {
        const next = new Set(current);
        next.delete(placeId);
        return next;
      });
      return false;
    }

    const { error } = await supabase.from('saved_places').insert({ user_id: user.id, place_id: placeId });
    if (error && error.code !== '23505') throw error;
    setSavedIds((current) => new Set(current).add(placeId));
    return true;
  }, [configured, savedIds, user]);

  const value = useMemo(() => ({ savedIds, loading, error, toggleSaved }), [savedIds, loading, error, toggleSaved]);
  return <SavedPlacesContext.Provider value={value}>{children}</SavedPlacesContext.Provider>;
}

export function useSavedPlaces() {
  const context = useContext(SavedPlacesContext);
  if (!context) throw new Error('useSavedPlaces must be used within SavedPlacesProvider.');
  return context;
}
