import { useEffect, useState } from 'react';
import { ArrowRight, Bell, Bookmark, Check, ImagePlus, LockKeyhole, MapPin, Save, ShieldCheck, Trash2, UserPlus, UserRound, UserRoundCheck, Users } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { BackendNotice } from '../auth/AuthPages';
import { usePlaceData } from '../data/PlaceDataContext';
import { authErrorMessage, supabase } from '../lib/supabase';
import { fetchUserReviews } from '../lib/reviewService';
import { hideUnavailableImage } from '../lib/images';

export function Profile() {
  const { username } = useParams();
  const { configured, user, profile: ownProfile } = useAuth();
  const navigate = useNavigate();
  const [profile, setProfile] = useState(null);
  const [reviews, setReviews] = useState([]);
  const [activity, setActivity] = useState([]);
  const [achievements, setAchievements] = useState([]);
  const [stats, setStats] = useState(null);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [generalLocation, setGeneralLocation] = useState('');
  const [isFollowing, setIsFollowing] = useState(false);
  const [followBusy, setFollowBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [loading, setLoading] = useState(Boolean(configured));
  const [error, setError] = useState('');
  const isOwnProfile = !username || username === ownProfile?.handle;
  const targetHandle = username || ownProfile?.handle;

  useEffect(() => {
    if (!configured) { setLoading(false); return undefined; }
    if (isOwnProfile && !user) { setLoading(false); return undefined; }
    if (isOwnProfile && !targetHandle) return undefined;
    let active = true;
    setLoading(true);

    const profileQuery = supabase.from('profiles')
      .select('id,handle,display_name,bio,avatar_path,is_public,created_at')
      .eq(isOwnProfile ? 'id' : 'handle', isOwnProfile ? user.id : targetHandle)
      .maybeSingle();

    profileQuery.then(async ({ data, error: profileError }) => {
      if (profileError) throw profileError;
      if (!data) {
        if (active) { setProfile(null); setReviews([]); }
        return;
      }
      if (isOwnProfile && !data.is_public) {
        const { data: ownData, error: ownError } = await supabase.from('profiles')
          .select('id,handle,display_name,bio,avatar_path,is_public,created_at').eq('id', user.id).single();
        if (ownError) throw ownError;
        if (active) setProfile(ownData);
      } else if (active) {
        setProfile(data);
      }

      const [reviewResult, achievementResult, statsResult, locationResult, photoResult, followResult, activityResult] = await Promise.all([
        supabase.from('reviews')
          .select('id,place_id,title,body,overall_rating,helpful_count,status,published_at,created_at,place:places!reviews_place_id_fkey(slug,name)')
          .eq('author_id', data.id).order('created_at', { ascending: false }),
        supabase.from('user_achievements')
          .select('awarded_at,achievement:achievements!user_achievements_achievement_id_fkey(id,name,description)')
          .eq('user_id', data.id).order('awarded_at', { ascending: false }),
        supabase.rpc('get_contributor_stats', { target_user_id: data.id }),
        supabase.rpc('get_public_profile_location', { target_user_id: data.id }),
        data.avatar_path ? supabase.storage.from('profile-photos').createSignedUrl(data.avatar_path, 60 * 30) : Promise.resolve({ data: null, error: null }),
        user && user.id !== data.id && data.is_public
          ? supabase.from('profile_follows').select('followed_id').eq('follower_id', user.id).eq('followed_id', data.id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        supabase.from('contribution_events')
          .select('event_type,created_at,place:places!contribution_events_place_id_fkey(slug,name)')
          .eq('user_id', data.id).order('created_at', { ascending: false }).limit(10),
      ]);
      const queryError = reviewResult.error || achievementResult.error || statsResult.error || locationResult.error || followResult.error || activityResult.error;
      if (queryError) throw queryError;
      if (photoResult.error) throw photoResult.error;
      const visibleReviews = isOwnProfile ? reviewResult.data : reviewResult.data.filter((review) => review.status === 'published');
      if (active) {
        setReviews(visibleReviews);
        setAchievements(achievementResult.data.map((item) => item.achievement));
        setStats(statsResult.data?.[0] || null);
        setGeneralLocation(locationResult.data || '');
        setAvatarUrl(photoResult.data?.signedUrl || '');
        setIsFollowing(Boolean(followResult.data));
        setActivity(activityResult.data || []);
      }
    }).catch((loadError) => {
      if (active) setError(loadError.message || 'This profile could not be loaded.');
    }).finally(() => { if (active) setLoading(false); });

    return () => { active = false; };
  }, [configured, user?.id, targetHandle, isOwnProfile]);

  const toggleFollow = async () => {
    if (!user) {
      navigate(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
      return;
    }
    if (!profile || isOwnProfile) return;
    setFollowBusy(true);
    setActionError('');
    try {
      const result = isFollowing
        ? await supabase.from('profile_follows').delete().eq('follower_id', user.id).eq('followed_id', profile.id)
        : await supabase.from('profile_follows').insert({ follower_id: user.id, followed_id: profile.id });
      if (result.error) throw result.error;
      setIsFollowing(!isFollowing);
      setStats((current) => current && ({ ...current, followers_count: Number(current.followers_count) + (isFollowing ? -1 : 1) }));
    } catch (requestError) {
      setActionError(requestError.message || 'This contributor could not be followed.');
    } finally {
      setFollowBusy(false);
    }
  };

  if (!configured) {
    return <div className="page-shell profile-page"><div className="profile-cover"><div className="profile-avatar">L</div></div><div className="profile-content"><p className="eyebrow">A voice in the community</p><h1>{username || 'Your profile'}</h1><p className="profile-bio">Public contributor profiles and review history appear here after LENS is connected to its database.</p><BackendNotice /></div></div>;
  }
  if (loading) return <div className="page-shell profile-page"><p role="status">Loading profile…</p></div>;
  if (error) return <div className="page-shell profile-page"><p className="form-error" role="alert">{error}</p></div>;
  if (!profile) return <div className="page-shell profile-page"><p className="eyebrow">Profile not found</p><h1>This contributor<br /><em>isn’t on LENS.</em></h1><Link className="button button-dark" to="/explore">Explore places <ArrowRight size={15} /></Link></div>;

  const uniquePlaces = [...new Map(reviews.filter((review) => review.status === 'published').map((review) => [review.place_id, review.place])).values()].filter(Boolean);
  return <div className="page-shell profile-page"><div className="profile-cover"><div className="profile-avatar">{avatarUrl ? <img src={avatarUrl} alt={`${profile.display_name} profile`} onError={hideUnavailableImage} /> : profile.display_name.slice(0, 1).toUpperCase()}</div></div><div className="profile-content"><p className="eyebrow">{isOwnProfile ? 'Your public profile' : 'A voice in the community'}</p><div className="profile-title-row"><div><h1>{profile.display_name}</h1><p className="profile-handle">@{profile.handle}</p></div>{isOwnProfile ? <Link className="button button-light" to="/settings">Edit profile <ArrowRight size={14} /></Link> : profile.is_public && <button className="button button-light" type="button" disabled={followBusy} onClick={toggleFollow}>{isFollowing ? <UserRoundCheck size={15} /> : <UserPlus size={15} />}{followBusy ? 'Updating…' : isFollowing ? 'Following' : 'Follow contributor'}</button>}</div><p className="profile-bio">{profile.bio || 'No bio has been shared.'}</p>{generalLocation && <p className="profile-location"><MapPin size={14} />{generalLocation}</p>}{actionError && <p className="form-error" role="alert">{actionError}</p>}
    {profile.created_at && <p className="profile-joined">On LENS since {new Date(profile.created_at).toLocaleDateString(undefined, { year: 'numeric', month: 'long' })}</p>}
    <div className="profile-stats" aria-label="Contributor statistics"><div><b>{stats?.review_count ?? reviews.filter((review) => review.status === 'published').length}</b><span>Reviews</span></div><div><b>{stats?.places_reviewed ?? uniquePlaces.length}</b><span>Places reviewed</span></div><div><b>{stats?.helpful_contributions ?? reviews.reduce((total, review) => total + (review.status === 'published' ? review.helpful_count || 0 : 0), 0)}</b><span>Helpful votes</span></div><div><b>{stats?.followers_count ?? 0}</b><span>Followers</span></div><div><b>{stats?.following_count ?? 0}</b><span>Following</span></div></div>
    {uniquePlaces.length > 0 && <section className="profile-places"><h2>Places reviewed</h2><div>{uniquePlaces.map((place, index) => <Link key={place.slug || index} to={`/places/${place.slug}`}>{place.name}<ArrowRight size={13} /></Link>)}</div></section>}
    {achievements.length > 0 && <div className="achievement-row" aria-label="Contributor achievements">{achievements.map((achievement) => <span key={achievement.id} title={achievement.description}><Check size={13} />{achievement.name}</span>)}</div>}
    {activity.length > 0 && <section className="profile-activity"><p className="eyebrow">Recent public activity</p>{activity.map((item, index) => <article key={`${item.event_type}-${item.created_at}-${index}`}><span>{item.event_type === 'place_correction_accepted' ? 'Factual correction accepted' : 'Review published'}</span>{item.place && <Link to={`/places/${item.place.slug}`}>{item.place.name}</Link>}<time dateTime={item.created_at}>{new Date(item.created_at).toLocaleDateString()}</time></article>)}</section>}
    <div className="profile-divider"></div><div className="profile-history-heading"><div><p className="eyebrow">Contribution history</p><h2>{isOwnProfile ? 'Your contributions' : 'Published reviews'}</h2></div><span>{reviews.filter((review) => isOwnProfile || review.status === 'published').length}</span></div>
    {!reviews.length ? <div className="profile-empty"><p>{isOwnProfile ? 'Your reviews will appear here after they are published.' : 'No public reviews have been published by this contributor yet.'}</p>{isOwnProfile && <Link className="button button-dark" to="/write-review">Write a review <ArrowRight size={15} /></Link>}</div> :
      <div className="profile-review-list">{reviews.map((review) => <article className="history-item" key={review.id}><div className="history-meta"><Link to={`/places/${review.place?.slug || review.place_id}`}>{review.place?.name || 'A LENS place'}</Link><span className={`review-status status-${review.status}`}>{review.status === 'published' ? 'Published' : review.status === 'pending' ? 'In review' : review.status}</span></div><h3>{review.title}</h3><p>{review.body}</p><div className="history-rating"><span aria-label={`${review.overall_rating} out of 5`}>{'★'.repeat(review.overall_rating)}{'☆'.repeat(5 - review.overall_rating)}</span> · {review.published_at ? new Date(review.published_at).toLocaleDateString() : 'Awaiting moderation'}</div>{isOwnProfile && ['pending', 'published'].includes(review.status) && <Link className="text-link" to={`/write-review?review=${encodeURIComponent(review.id)}`}>Manage review <ArrowRight size={14} /></Link>}</article>)}</div>}
  </div></div>;
}

function AvatarPreview({ path }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    supabase.storage.from('profile-photos').createSignedUrl(path, 60 * 30)
      .then(({ data, error }) => {
        if (error) throw error;
        if (active) setUrl(data.signedUrl);
      }).catch((loadError) => {
        if (active) setError(loadError.message || 'The current profile photo could not be loaded.');
      });
    return () => { active = false; };
  }, [path]);
  return <>{url ? <img src={url} alt="Your current profile" onError={hideUnavailableImage} /> : <UserRound size={25} />}{error && <span className="sr-only" role="alert">{error}</span>}</>;
}

export function AccountSettings() {
  const { user, profile, refreshProfile } = useAuth();
  const [profileMessage, setProfileMessage] = useState('');
  const [profileError, setProfileError] = useState('');
  const [emailMessage, setEmailMessage] = useState('');
  const [emailError, setEmailError] = useState('');
  const [passwordMessage, setPasswordMessage] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordNonce, setPasswordNonce] = useState('');
  const [nonceSent, setNonceSent] = useState(false);
  const [preferences, setPreferences] = useState({ email_review_updates: true, email_replies: true, email_place_updates: false, product_announcements: false, in_app_helpful_votes: true, in_app_replies: true, in_app_follows: true });
  const [profileLocation, setProfileLocation] = useState({ general_location: '', share_location: false });
  const [avatarError, setAvatarError] = useState('');
  const [avatarMessage, setAvatarMessage] = useState('');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [preferenceMessage, setPreferenceMessage] = useState('');
  const [preferenceError, setPreferenceError] = useState('');
  const [loadingPreferences, setLoadingPreferences] = useState(true);

  useEffect(() => {
    let active = true;
    Promise.all([
      supabase.from('notification_preferences')
        .select('email_review_updates,email_replies,email_place_updates,product_announcements,in_app_helpful_votes,in_app_replies,in_app_follows')
        .eq('user_id', user.id).maybeSingle(),
      supabase.from('profile_locations').select('general_location,share_location').eq('user_id', user.id).maybeSingle(),
    ]).then(([preferencesResult, locationResult]) => {
      if (preferencesResult.error) throw preferencesResult.error;
      if (locationResult.error) throw locationResult.error;
      if (active && preferencesResult.data) setPreferences(preferencesResult.data);
      if (active && locationResult.data) setProfileLocation(locationResult.data);
    })
      .catch((error) => { if (active) setPreferenceError(error.message || 'Notification preferences could not be loaded.'); })
      .finally(() => { if (active) setLoadingPreferences(false); });
    return () => { active = false; };
  }, [user.id]);

  const updateProfile = async (event) => {
    event.preventDefault();
    setProfileMessage('');
    setProfileError('');
    try {
      const form = new FormData(event.currentTarget);
      const changes = {
        display_name: String(form.get('display_name') || '').trim(),
        handle: String(form.get('handle') || '').trim().toLowerCase(),
        bio: String(form.get('bio') || '').trim(),
        is_public: form.get('is_public') === 'on',
        general_location: String(form.get('general_location') || '').trim(),
        share_location: form.get('share_location') === 'on',
      };
      const { error } = await supabase.rpc('update_own_profile_settings', {
        target_display_name: changes.display_name,
        target_handle: changes.handle,
        target_bio: changes.bio,
        target_is_public: changes.is_public,
        target_general_location: changes.general_location,
        target_share_location: changes.share_location,
      });
      if (error) throw error;
      setProfileLocation({ general_location: changes.general_location, share_location: changes.share_location });
      await refreshProfile();
      setProfileMessage('Your profile was updated.');
    } catch (requestError) {
      setProfileError(authErrorMessage(requestError));
    }
  };

  const updateAvatar = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setAvatarError('');
    setAvatarMessage('');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setAvatarError('Choose a JPG, PNG or WebP image.');
      return;
    }
    if (file.size < 1 || file.size > 5 * 1024 * 1024) {
      setAvatarError('Profile photos must be smaller than 5 MB.');
      return;
    }
    setUploadingAvatar(true);
    const extension = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1];
    const path = `${user.id}/${crypto.randomUUID()}.${extension}`;
    try {
      const { data: uploadData, error: uploadError } = await supabase.storage.from('profile-photos')
        .upload(path, file, { contentType: file.type, upsert: false });
      if (uploadError) throw uploadError;
      const objectPath = uploadData?.path || path;
      const { error: profileError } = await supabase.from('profiles').update({ avatar_path: objectPath }).eq('id', user.id);
      if (profileError) {
        const { error: cleanupError } = await supabase.storage.from('profile-photos').remove([objectPath]);
        if (cleanupError) throw new Error(`The profile photo could not be saved and cleanup failed: ${profileError.message}; ${cleanupError.message}`);
        throw profileError;
      }
      await refreshProfile();
      setAvatarMessage('Your profile photo was updated.');
    } catch (requestError) {
      setAvatarError(authErrorMessage(requestError));
    } finally {
      setUploadingAvatar(false);
    }
  };

  const removeAvatar = async () => {
    if (!profile.avatar_path) return;
    setAvatarError('');
    setAvatarMessage('');
    const oldPath = profile.avatar_path;
    try {
      const { error: profileError } = await supabase.from('profiles').update({ avatar_path: null }).eq('id', user.id);
      if (profileError) throw profileError;
      await refreshProfile();
      const { error: cleanupError } = await supabase.storage.from('profile-photos').remove([oldPath]);
      if (cleanupError) {
        setAvatarError(`Your profile photo was removed, but its stored file could not be cleaned up: ${cleanupError.message}`);
        return;
      }
      setAvatarMessage('Your profile photo was removed.');
    } catch (requestError) {
      setAvatarError(authErrorMessage(requestError));
    }
  };

  const updateEmail = async (event) => {
    event.preventDefault();
    setEmailMessage('');
    setEmailError('');
    try {
      const email = String(new FormData(event.currentTarget).get('email') || '').trim().toLowerCase();
      const { error } = await supabase.auth.updateUser({ email });
      if (error) throw error;
      setEmailMessage('If this email change is allowed, confirmation links will be sent to the required addresses before it takes effect.');
    } catch (requestError) {
      setEmailError(authErrorMessage(requestError));
    }
  };

  const sendPasswordNonce = async () => {
    setPasswordError('');
    try {
      const { error } = await supabase.auth.reauthenticate();
      if (error) throw error;
      setNonceSent(true);
    } catch (requestError) {
      setPasswordError(authErrorMessage(requestError));
    }
  };

  const updatePassword = async (event) => {
    event.preventDefault();
    setPasswordError('');
    setPasswordMessage('');
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const password = String(form.get('password') || '');
    if (password !== String(form.get('confirmPassword') || '')) {
      setPasswordError('The passwords do not match.');
      return;
    }
    try {
      const nonce = String(form.get('nonce') || '').trim();
      const { error } = await supabase.auth.updateUser({ password, nonce });
      if (error) throw error;
      setPasswordMessage('Your password has been changed.');
      setNonceSent(false);
      setPasswordNonce('');
      formElement.reset();
    } catch (requestError) {
      setPasswordError(authErrorMessage(requestError));
    }
  };

  const updatePreferences = async (event) => {
    event.preventDefault();
    setPreferenceMessage('');
    setPreferenceError('');
    try {
      const { error } = await supabase.from('notification_preferences')
        .upsert({ user_id: user.id, ...preferences }, { onConflict: 'user_id' });
      if (error) throw error;
      setPreferenceMessage('Your notification preferences were saved. Email delivery depends on the configured LENS notification service.');
    } catch (requestError) {
      setPreferenceError(authErrorMessage(requestError));
    }
  };

  if (!profile) return <div className="page-shell account-page"><p role="status">Loading account profile…</p></div>;
  return <div className="page-shell account-page"><div className="page-intro"><p className="eyebrow"><span className="eyebrow-line" /> Your account</p><h1>Settings &<br /><em>preferences.</em></h1><p>Manage your public profile, sign-in details, notifications and account access.</p></div>
    <nav className="account-tabs" aria-label="Account settings"><a href="#profile-settings"><UserRound size={15} /> Profile</a><a href="#security-settings"><LockKeyhole size={15} /> Security</a><a href="#notification-settings"><Bell size={15} /> Preferences</a><Link to="/notifications">Inbox <Bell size={15} /></Link><Link to="/contributions">Contributions <ShieldCheck size={15} /></Link><Link to="/account">Account deletion <Trash2 size={15} /></Link></nav>
    <div className="settings-layout">
      <section className="settings-section" id="profile-settings"><p className="eyebrow">Public profile</p><h2>How others see you</h2>
        <div className="avatar-settings"><div className="avatar-settings-preview">{profile.avatar_path ? <AvatarPreview path={profile.avatar_path} /> : profile.display_name.slice(0, 1).toUpperCase()}</div><div><label className="button button-light avatar-upload-button"><ImagePlus size={15} />{uploadingAvatar ? 'Uploading…' : 'Choose profile photo'}<input type="file" accept="image/jpeg,image/png,image/webp" onChange={updateAvatar} disabled={uploadingAvatar} /></label>{profile.avatar_path && <button className="text-link" type="button" onClick={removeAvatar}>Remove photo</button>}<small>JPG, PNG or WebP · Up to 5 MB</small></div></div>
        {avatarError && <p className="form-error" role="alert">{avatarError}</p>}{avatarMessage && <p className="auth-feedback" role="status">{avatarMessage}</p>}
        <form onSubmit={updateProfile}>
          <label className="form-section"><span className="field-label">Display name</span><input name="display_name" required minLength="1" maxLength="80" defaultValue={profile.display_name} /></label>
          <label className="form-section"><span className="field-label">Username</span><span className="handle-input"><span>@</span><input name="handle" required maxLength="30" defaultValue={profile.handle} /></span><small>3–30 letters, numbers, underscores or hyphens.</small></label>
          <label className="form-section"><span className="field-label">Short bio</span><textarea name="bio" maxLength="500" rows="4" defaultValue={profile.bio} /></label>
          <label className="form-section"><span className="field-label">General location (optional)</span><input name="general_location" maxLength="120" value={profileLocation.general_location} onChange={(event) => setProfileLocation((current) => ({ ...current, general_location: event.target.value }))} placeholder="For example, Kigali, Rwanda" /></label>
          <label className="checkbox-field"><input type="checkbox" name="share_location" checked={profileLocation.share_location} onChange={(event) => setProfileLocation((current) => ({ ...current, share_location: event.target.checked }))} /><span>Show this general location on my public profile.</span></label>
          <label className="checkbox-field"><input type="checkbox" name="is_public" defaultChecked={profile.is_public} /><span>Make my profile and published reviews visible to the public.</span></label>
          {profileError && <p className="form-error" role="alert">{profileError}</p>}{profileMessage && <p className="auth-feedback" role="status">{profileMessage}</p>}<button className="button button-dark" type="submit">Save profile <Save size={15} /></button>
        </form></section>
      <section className="settings-section" id="security-settings"><p className="eyebrow">Sign-in and security</p><h2>Keep your account secure</h2><p className="settings-account-email">Signed in as <b>{user.email}</b>{user.email_confirmed_at ? <span className="verified-label"><Check size={13} /> Verified</span> : <span className="unverified-label">Email not verified</span>}</p><form onSubmit={updateEmail}><label className="form-section"><span className="field-label">Change email address</span><input type="email" name="email" required maxLength="254" defaultValue={user.email} /></label>{emailError && <p className="form-error" role="alert">{emailError}</p>}{emailMessage && <p className="auth-feedback" role="status">{emailMessage}</p>}<button className="button button-light" type="submit">Request email change <ArrowRight size={15} /></button></form>
        <div className="settings-separator"></div><h3>Change password</h3><p className="settings-note">A one-time reauthentication code is required before changing your password.</p>{!nonceSent ? <button className="button button-light" type="button" onClick={sendPasswordNonce}>Send reauthentication code <ArrowRight size={15} /></button> : <form onSubmit={updatePassword}><label className="form-section"><span className="field-label">One-time code from your email</span><input name="nonce" required autoComplete="one-time-code" value={passwordNonce} onChange={(event) => setPasswordNonce(event.target.value)} /></label><label className="form-section"><span className="field-label">New password</span><input type="password" name="password" required minLength="12" maxLength="128" autoComplete="new-password" /></label><label className="form-section"><span className="field-label">Confirm new password</span><input type="password" name="confirmPassword" required minLength="12" maxLength="128" autoComplete="new-password" /></label><button className="button button-dark" type="submit">Update password <LockKeyhole size={15} /></button></form>}{passwordError && <p className="form-error" role="alert">{passwordError}</p>}{passwordMessage && <p className="auth-feedback" role="status">{passwordMessage}</p>}</section>
      <section className="settings-section" id="notification-settings"><p className="eyebrow">Your choices</p><h2>Notifications</h2>{loadingPreferences ? <p role="status">Loading preferences…</p> : <form onSubmit={updatePreferences}><h3>In-app updates</h3><div className="preference-list">{[['in_app_helpful_votes', 'When someone finds my review helpful'], ['in_app_replies', 'Replies to my comments'], ['in_app_follows', 'When someone follows my public profile']].map(([key, label]) => <label className="preference-row" key={key}><span>{label}</span><input type="checkbox" checked={preferences[key]} onChange={(event) => setPreferences((current) => ({ ...current, [key]: event.target.checked }))} /></label>)}</div><h3>Email preferences</h3><div className="preference-list">{[['email_review_updates', 'Review updates'], ['email_replies', 'Replies to your contributions'], ['email_place_updates', 'Place information updates'], ['product_announcements', 'LENS product announcements']].map(([key, label]) => <label className="preference-row" key={key}><span>{label}</span><input type="checkbox" checked={preferences[key]} onChange={(event) => setPreferences((current) => ({ ...current, [key]: event.target.checked }))} /></label>)}</div>{preferenceError && <p className="form-error" role="alert">{preferenceError}</p>}{preferenceMessage && <p className="auth-feedback" role="status">{preferenceMessage}</p>}<button className="button button-dark" type="submit">Save preferences <Bell size={15} /></button></form>}</section>
    </div>
    <div className="account-footer"><ShieldCheck size={16} /><p>Your email address is private. LENS does not provide business owners or their employees with review-management access.</p><Link className="text-link" to="/profile">View public profile <ArrowRight size={14} /></Link></div>
  </div>;
}

export function AccountManagement() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [confirmation, setConfirmation] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const deleteAccount = async (event) => {
    event.preventDefault();
    setError('');
    setMessage('');
    if (confirmation !== 'DELETE MY ACCOUNT') {
      setError('Type DELETE MY ACCOUNT exactly to confirm.');
      return;
    }
    setSubmitting(true);
    try {
      const { error: deletionError } = await supabase.functions.invoke('delete-account', {
        body: { confirmation },
      });
      if (deletionError) throw deletionError;
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) throw signOutError;
      navigate('/', { replace: true });
    } catch (requestError) {
      setError(requestError.message === 'Edge Function returned a non-2xx status code'
        ? 'Account deletion was not completed. Your session may need to be refreshed or the deletion service may not be deployed.'
        : authErrorMessage(requestError));
      setSubmitting(false);
    }
  };

  return <div className="page-shell account-page"><p className="eyebrow"><span className="eyebrow-line" /> Account management</p><h1>Take care<br /><em>of your account.</em></h1><p className="collection-intro">Signed in as {user.email}</p><section className="danger-zone"><div className="danger-icon"><Trash2 size={21} /></div><h2>Delete your LENS account</h2><p>Deletion removes your profile, profile photo, saved places and private notes, collections, notification settings and uploaded review photos. Published reviews are detached from your profile and retained without your account identity to preserve the public record.</p><p>Deletion is permanent. We require a fresh sign-in and an explicit confirmation phrase. Any applicable legal retention obligations still apply.</p><form onSubmit={deleteAccount}><label className="form-section"><span className="field-label">Type DELETE MY ACCOUNT to continue</span><input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" required /></label>{error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}<button className="button button-danger" type="submit" disabled={submitting || confirmation !== 'DELETE MY ACCOUNT'}>{submitting ? 'Deleting…' : 'Permanently delete account'} <Trash2 size={15} /></button></form></section></div>;
}

export function NotificationsPage() {
  const { user } = useAuth();
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    supabase.from('notifications').select('id,kind,title,body,target_path,read_at,created_at')
      .eq('user_id', user.id).order('created_at', { ascending: false }).limit(50)
      .then(({ data, error: queryError }) => {
        if (queryError) throw queryError;
        if (active) setNotifications(data);
      }).catch((queryError) => {
        if (active) setError(queryError.message || 'Notifications could not be loaded.');
      }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user.id]);

  const markRead = async (id) => {
    const now = new Date().toISOString();
    try {
      const { error: updateError } = await supabase.from('notifications').update({ read_at: now }).eq('id', id).eq('user_id', user.id);
      if (updateError) throw updateError;
      setNotifications((current) => current.map((item) => item.id === id ? { ...item, read_at: now } : item));
      window.dispatchEvent(new Event('lens:notifications-updated'));
    } catch (updateError) {
      setError(updateError.message || 'This notification could not be marked as read.');
    }
  };

  const markAllRead = async () => {
    const now = new Date().toISOString();
    try {
      const { error: updateError } = await supabase.from('notifications').update({ read_at: now })
        .eq('user_id', user.id).is('read_at', null);
      if (updateError) throw updateError;
      setNotifications((current) => current.map((item) => ({ ...item, read_at: item.read_at || now })));
      window.dispatchEvent(new Event('lens:notifications-updated'));
    } catch (updateError) {
      setError(updateError.message || 'Unread notifications could not be marked as read.');
    }
  };

  return <div className="page-shell account-page"><p className="eyebrow"><span className="eyebrow-line" /> Your account</p><h1>Notifications.</h1><p className="collection-intro">Updates about your contributions and saved places.</p>{notifications.some((item) => !item.read_at) && <button className="button button-light" type="button" onClick={() => void markAllRead()}>Mark all as read <Check size={14} /></button>}{error && <p className="form-error" role="alert">{error}</p>}{loading && <p role="status">Loading notifications…</p>}{!loading && !notifications.length && <div className="empty-state"><div className="empty-icon"><Bell size={22} /></div><h2>You’re all caught up.</h2><p>New updates will appear here.</p><Link className="text-link" to="/settings">Manage notification preferences <ArrowRight size={14} /></Link></div>}<div className="notification-list">{notifications.map((item) => <article className={`notification-item ${item.read_at ? '' : 'unread'}`} key={item.id}><div><p className="eyebrow">{item.kind.replaceAll('_', ' ')}</p><h2>{item.title}</h2><p>{item.body}</p><time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time></div><div className="notification-item-actions">{item.target_path && <Link to={item.target_path}>Open <ArrowRight size={14} /></Link>}{!item.read_at && <button className="text-link" type="button" onClick={() => markRead(item.id)}>Mark read</button>}</div></article>)}</div></div>;
}

export function CollectionsManager({ places = [] }) {
  const { user } = useAuth();
  const [collections, setCollections] = useState([]);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [selectedPlaces, setSelectedPlaces] = useState({});
  const [savingId, setSavingId] = useState('');

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const { data: collectionRows, error: collectionError } = await supabase.from('collections')
          .select('id,name,description,is_public,created_at').eq('user_id', user.id).order('created_at', { ascending: false });
        if (collectionError) throw collectionError;
        const ids = (collectionRows || []).map((item) => item.id);
        const itemResult = ids.length
          ? await supabase.from('collection_items').select('collection_id,place_id,added_at').in('collection_id', ids)
          : { data: [], error: null };
        if (itemResult.error) throw itemResult.error;
        if (active) {
          setCollections(collectionRows || []);
          setItems(itemResult.data || []);
        }
      } catch (loadError) {
        if (active) setError(loadError.message || 'Your collections could not be loaded.');
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [user.id]);

  const createCollection = async (event) => {
    event.preventDefault();
    setError('');
    setMessage('');
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const collection = {
      user_id: user.id,
      name: String(form.get('name') || '').trim(),
      description: String(form.get('description') || '').trim(),
      is_public: form.get('is_public') === 'on',
    };
    try {
      const { data, error: createError } = await supabase.from('collections')
        .insert(collection).select('id,name,description,is_public,created_at').single();
      if (createError) throw createError;
      setCollections((current) => [data, ...current]);
      setMessage('Your collection was created.');
      formElement.reset();
    } catch (createError) {
      setError(createError.message || 'The collection could not be created.');
    }
  };

  const saveCollection = async (event, collection) => {
    event.preventDefault();
    setError('');
    setMessage('');
    setSavingId(collection.id);
    const form = new FormData(event.currentTarget);
    const changes = {
      name: String(form.get('name') || '').trim(),
      description: String(form.get('description') || '').trim(),
      is_public: form.get('is_public') === 'on',
    };
    try {
      const { error: updateError } = await supabase.from('collections').update(changes).eq('id', collection.id).eq('user_id', user.id);
      if (updateError) throw updateError;
      setCollections((current) => current.map((item) => item.id === collection.id ? { ...item, ...changes } : item));
      setMessage('Collection changes saved.');
    } catch (updateError) {
      setError(updateError.message || 'The collection could not be updated.');
    } finally {
      setSavingId('');
    }
  };

  const addPlace = async (collectionId) => {
    const placeId = selectedPlaces[collectionId];
    if (!placeId) return;
    setError('');
    try {
      const { error: addError } = await supabase.from('collection_items').insert({ collection_id: collectionId, place_id: placeId });
      if (addError?.code === '23505') {
        setMessage('This place is already in that collection.');
        return;
      }
      if (addError) throw addError;
      setItems((current) => current.some((item) => item.collection_id === collectionId && item.place_id === placeId)
        ? current : [...current, { collection_id: collectionId, place_id: placeId, added_at: new Date().toISOString() }]);
      setMessage('Place added to your collection.');
    } catch (addError) {
      setError(addError.message || 'The place could not be added.');
    }
  };

  const removePlace = async (collectionId, placeId) => {
    try {
      const { error: removeError } = await supabase.from('collection_items').delete().eq('collection_id', collectionId).eq('place_id', placeId);
      if (removeError) throw removeError;
      setItems((current) => current.filter((item) => item.collection_id !== collectionId || item.place_id !== placeId));
    } catch (removeError) {
      setError(removeError.message || 'The place could not be removed.');
    }
  };

  const deleteCollection = async (collectionId) => {
    if (!window.confirm('Delete this collection? Its saved places will remain in your saved list.')) return;
    try {
      const { error: deleteError } = await supabase.from('collections').delete().eq('id', collectionId).eq('user_id', user.id);
      if (deleteError) throw deleteError;
      setCollections((current) => current.filter((item) => item.id !== collectionId));
      setItems((current) => current.filter((item) => item.collection_id !== collectionId));
    } catch (deleteError) {
      setError(deleteError.message || 'The collection could not be deleted.');
    }
  };

  return <section className="collections-manager"><div className="collections-manager-heading"><div><p className="eyebrow">Keep discoveries together</p><h2><Bookmark size={20} /> Your collections</h2></div><span>{collections.length}</span></div>
    <p>Save places into lists you can revisit. Public collections are shareable; private notes on saved places stay yours.</p>
    <form className="collection-create-form" onSubmit={createCollection}><label><span className="field-label">Collection name</span><input name="name" required maxLength="80" placeholder="A weekend in Kigali" /></label><label><span className="field-label">Description</span><input name="description" maxLength="300" placeholder="A short note about this list" /></label><label className="checkbox-field"><input type="checkbox" name="is_public" /><span>Make this collection public and shareable.</span></label><button className="button button-dark" type="submit">Create collection <Bookmark size={15} /></button></form>
    {loading && <p role="status">Loading collections…</p>}{error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}
    <div className="collection-manager-list">{collections.map((collection) => <article className="collection-manager-card" key={collection.id}><form onSubmit={(event) => void saveCollection(event, collection)}><label><span className="field-label">Name</span><input name="name" required maxLength="80" defaultValue={collection.name} /></label><label><span className="field-label">Description</span><input name="description" maxLength="300" defaultValue={collection.description} /></label><label className="checkbox-field"><input type="checkbox" name="is_public" defaultChecked={collection.is_public} /><span>{collection.is_public ? 'Public collection' : 'Private collection'}</span></label><div className="collection-manager-actions">{collection.is_public && <Link to={`/collections/${collection.id}`}><Users size={14} /> Shareable page</Link>}<button className="button button-light" type="submit" disabled={savingId === collection.id}>{savingId === collection.id ? 'Saving…' : 'Save changes'}</button><button className="text-link" type="button" onClick={() => void deleteCollection(collection.id)}>Delete</button></div></form>
      <div className="collection-item-list">{items.filter((item) => item.collection_id === collection.id).map((item) => { const place = places.find((candidate) => candidate.id === item.place_id); return <div key={item.place_id}><span>{place?.name || 'Saved place'}</span><button className="text-link" type="button" onClick={() => void removePlace(collection.id, item.place_id)}>Remove</button></div>; })}</div>
      <div className="collection-add-place"><label><span className="field-label">Add a saved place</span><select value={selectedPlaces[collection.id] || ''} onChange={(event) => setSelectedPlaces((current) => ({ ...current, [collection.id]: event.target.value }))}><option value="">Choose a place</option>{places.map((place) => <option key={place.id} value={place.id}>{place.name}</option>)}</select></label><button className="button button-light" type="button" onClick={() => void addPlace(collection.id)} disabled={!selectedPlaces[collection.id]}>Add place</button></div>
    </article>)}</div>
  </section>;
}

export function PublicCollectionPage() {
  const { collectionId } = useParams();
  const { configured } = useAuth();
  const [collection, setCollection] = useState(null);
  const [places, setPlaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!configured) { setLoading(false); return undefined; }
    let active = true;
    const load = async () => {
      try {
        const { data, error: collectionError } = await supabase.from('collections')
          .select('id,name,description,is_public,created_at').eq('id', collectionId).maybeSingle();
        if (collectionError) throw collectionError;
        if (!data) {
          if (active) setCollection(null);
          return;
        }
        const { data: itemData, error: itemsError } = await supabase.from('collection_items')
          .select('added_at,place:places!collection_items_place_id_fkey(id,slug,name,description,cover_image_url)')
          .eq('collection_id', collectionId).order('added_at', { ascending: false });
        if (itemsError) throw itemsError;
        if (active) {
          setCollection(data);
          setPlaces((itemData || []).map((item) => item.place).filter(Boolean));
        }
      } catch (loadError) {
        if (active) setError(loadError.message || 'This collection could not be loaded.');
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [collectionId]);
  if (!configured) return <div className="page-shell public-collection-page"><p className="eyebrow">Collections</p><h1>Connect to <em>LENS.</em></h1><BackendNotice /></div>;
  return <div className="page-shell public-collection-page"><p className="eyebrow"><span className="eyebrow-line" /> A LENS community collection</p>{loading && <p role="status">Loading collection…</p>}{error && <p className="form-error" role="alert">{error}</p>}{!loading && !error && !collection && <><h1>Collection <em>not found.</em></h1><p>This collection may be private or may have been removed.</p><Link className="button button-dark" to="/explore">Explore places <ArrowRight size={15} /></Link></>}{collection && <><p className="eyebrow">{collection.is_public ? 'Shared collection' : 'Private collection · visible only to its owner'}</p><h1>{collection.name}</h1>{collection.description && <p className="collection-intro">{collection.description}</p>}<p className="collection-count">{places.length} {places.length === 1 ? 'place' : 'places'}</p>{places.length ? <div className="public-collection-list">{places.map((place) => <article key={place.id}><Link to={`/places/${place.slug}`}><div className="public-collection-image">{place.cover_image_url ? <img src={place.cover_image_url} alt="" loading="lazy" onError={hideUnavailableImage} /> : <Bookmark size={20} />}</div><div><h2>{place.name}</h2><p>{place.description}</p></div><ArrowRight size={16} /></Link></article>)}</div> : <p>This collection does not have any places yet.</p>}</>}</div>;
}

export function ContributionHistory() {
  const { user } = useAuth();
  const { places } = usePlaceData();
  const [reviews, setReviews] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    fetchUserReviews(user.id, true).then((data) => { if (active) setReviews(data); })
      .catch((queryError) => { if (active) setError(queryError.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user.id]);
  const placeById = new Map(places.map((place) => [place.id, place]));
  return <div className="page-shell account-page"><p className="eyebrow"><span className="eyebrow-line" /> Your contributions</p><h1>History &<br /><em>achievements.</em></h1><p className="collection-intro">Your reviews stay yours. Published reviews are public; pending contributions are visible only to you and authorized moderators.</p>{error && <p className="form-error" role="alert">{error}</p>}{loading && <p role="status">Loading your contribution history…</p>}{!loading && !reviews.length && <div className="empty-state"><div className="empty-icon"><ShieldCheck size={22} /></div><h2>Your contribution history starts here.</h2><p>Write a review to help someone else know what to expect.</p><Link className="button button-dark" to="/write-review">Write a review <ArrowRight size={15} /></Link></div>}<div className="profile-review-list">{reviews.map((review) => { const place = placeById.get(review.place_id); return <article className="history-item" key={review.id}><div className="history-meta"><Link to={`/places/${place?.slug || review.place_id}`}>{place?.name || 'A LENS place'}</Link><span className={`review-status status-${review.status}`}>{review.status === 'published' ? 'Published' : review.status === 'pending' ? 'In review' : review.status}</span></div><h3>{review.title}</h3><p>{review.body}</p><div className="history-rating">{review.overall_rating}/5 · {review.published_at ? new Date(review.published_at).toLocaleDateString() : 'Awaiting moderation'}</div>{['pending', 'published'].includes(review.status) && <Link className="text-link" to={`/write-review?review=${encodeURIComponent(review.id)}`}>Manage review <ArrowRight size={14} /></Link>}</article>; })}</div></div>;
}
