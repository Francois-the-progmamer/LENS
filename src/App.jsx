import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUpRight, BedDouble, Bookmark, Bus,
  Check, ChevronDown, Compass, GraduationCap, HeartPulse, MapPin,
  Menu, Search, ShieldCheck, ShoppingBag, SlidersHorizontal, Sparkles,
  Utensils, X, Ellipsis, Clock3, Globe2, Mail, Phone, Send, Eye, Map as MapIcon,
  MessageCircle, Heart, Leaf, LocateFixed, MapPinned, ChevronLeft, ChevronRight,
  Share2, Bell,
} from 'lucide-react';
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth, useSavedPlaces } from './auth/AuthContext';
import { usePlaceData, placeImage } from './data/PlaceDataContext';
import { supabase } from './lib/supabase';
import { searchPlaces, suggestPlaces } from './data/placeSearch';
import PlaceSubmissions from './places/PlaceSubmissions';
import { AuthCallback, AuthPage as RealAuthPage, ForgotPassword, ProtectedRoute, ResetPassword, SignedInRedirect } from './auth/AuthPages';
import { AccountManagement, AccountSettings, CollectionsManager, ContributionHistory, NotificationsPage, Profile as ContributorProfile, PublicCollectionPage } from './account/AccountPages';
import ReviewFeed from './reviews/ReviewFeed';
import { fetchPlaceCriterionSummaries } from './lib/reviewService';
import { shareLink } from './lib/share';
import Brand from './Brand';
import RwandaPanorama from './RwandaPanorama';

const PlaceMap = lazy(() => import('./places/PlaceMap'));
const WriteReview = lazy(() => import('./reviews/WriteReview'));
const AdminDashboard = lazy(() => import('./admin/AdminPages').then((module) => ({ default: module.AdminDashboard })));
const AppealsPage = lazy(() => import('./admin/AdminPages').then((module) => ({ default: module.AppealsPage })));
const ModeratorDashboard = lazy(() => import('./admin/AdminPages').then((module) => ({ default: module.ModeratorDashboard })));
const StaffPlacesPage = lazy(() => import('./admin/StaffPlacesPage'));
const iconMap = { Utensils, BedDouble, HeartPulse, GraduationCap, ShoppingBag, Compass, Bus, Ellipsis };

function Header() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const [unreadCount, setUnreadCount] = useState(0);
  const { configured, user, profile, role } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => setMenuOpen(false), [location.pathname]);
  useEffect(() => {
    if (!configured || !user) {
      setUnreadCount(0);
      return undefined;
    }
    let active = true;
    const loadUnread = async () => {
      try {
        const isMongo = Boolean(window.location.origin) && import.meta.env.VITE_MONGO_API_ENABLED !== 'false' && !import.meta.env.VITE_SUPABASE_URL;
        if (isMongo) {
          const base = (import.meta.env.VITE_MONGO_API_URL || '/api').replace(/\/$/, '');
          const response = await fetch(`${base}/user/notifications/unread-count`, { credentials: 'include' });
          if (response.ok) {
            const payload = await response.json();
            if (active) setUnreadCount(Math.max(0, Number(payload?.count || 0)));
            return;
          }
        }
        const { data, error } = await supabase.from('notifications').select('id,read_at').eq('user_id', user.id).limit(50);
        if (!error && active) {
          setUnreadCount((data || []).filter((item) => !item.read_at).length);
        }
      } catch {
        // Leave existing unread badge state unchanged on transient network failure.
      }
    };
    void loadUnread();
    const handleRefresh = () => { void loadUnread(); };
    window.addEventListener('lens:notifications-updated', handleRefresh);
    const interval = window.setInterval(handleRefresh, 60000);
    return () => {
      active = false;
      window.removeEventListener('lens:notifications-updated', handleRefresh);
      window.clearInterval(interval);
    };
  }, [configured, user?.id, location.pathname]);
  const signOut = async () => {
    setSignOutError('');
    try {
      const { error } = await supabase.auth.signOut();
      if (error) throw error;
      navigate('/', { replace: true });
    } catch (error) {
      setSignOutError(error.message || 'You could not be signed out. Please try again.');
    }
  };
  return (
    <header className="site-header">
      <div className="header-inner">
        <Brand />
        <button className="menu-toggle icon-button" onClick={() => setMenuOpen(!menuOpen)} aria-label={menuOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={menuOpen}>
          {menuOpen ? <X size={21} /> : <Menu size={21} />}
        </button>
        <nav className={`main-nav ${menuOpen ? 'is-open' : ''}`} aria-label="Main navigation">
          <NavLink to="/" end>Home</NavLink>
          <NavLink to="/explore">Explore</NavLink>
          <a href="/#categories" onClick={() => setMenuOpen(false)}>Categories</a>
          <NavLink to="/suggest-place">Add a place</NavLink>
          <NavLink to="/saved">Saved places</NavLink>
          {configured && user ? <div className="nav-account">

            {(role === 'administrator' || role === 'moderator') && (
              <>
                <Link to={role === 'administrator' ? '/admin' : '/moderation'}>Operations</Link>
                <Link to="/staff">Place management</Link>
              </>
            )}
            {role === 'staff' && <Link to="/staff">Place management</Link>}

            <Link to="/appeals">Appeals</Link>
            <Link className="nav-notifications" to="/notifications" aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}>
              <Bell size={16} />
              <span>Inbox</span>
              {unreadCount > 0 && <b className="nav-badge" aria-hidden="true">{unreadCount > 99 ? '99+' : unreadCount}</b>}
            </Link>
            <Link className="nav-signin" to="/settings"><span>{profile?.display_name || 'Account'}</span><ArrowUpRight size={15} /></Link>
            <button type="button" className="nav-signout" onClick={signOut}>Sign out</button>
          </div> : <Link className="nav-signin" to="/sign-in"><span>Sign in</span><ArrowUpRight size={15} /></Link>}
        </nav>
      </div>
      {signOutError && <p className="form-error header-error" role="alert">{signOutError}</p>}
    </header>
  );
}

function Footer() {
  return (
    <footer className="site-footer">
      <div className="footer-main">
        <div className="footer-brand">
          <Brand className="brand" variant="light" />
          <p>See a place through the people who know it.</p>
        </div>
        <div className="footer-links">
          <div><h3>Discover</h3><Link to="/explore">Explore places</Link><Link to="/explore?category=Eat%20%26%20drink">Eat & drink</Link><Link to="/saved">Saved places</Link></div>
          <div><h3>About</h3><Link to="/about">Our mission</Link><Link to="/help">Help & contact</Link><Link to="/community">Community</Link></div>
          <div><h3>Our principles</h3><Link to="/guidelines">Community guidelines</Link><Link to="/review-policy">Review policy</Link><Link to="/moderation-policy">Moderation policy</Link><Link to="/listing-corrections">Listing corrections</Link><Link to="/appeals-policy">Appeals process</Link><Link to="/privacy">Privacy</Link><Link to="/terms">Terms</Link></div>
        </div>
      </div>
      <div className="footer-bottom"><span>© {new Date().getFullYear()} LENS. An independent place-discovery community.</span><span>Starting in Rwanda. Open to the world.</span></div>
    </footer>
  );
}

function Layout({ children }) {
  return <><Header /><main>{children}</main><Footer /></>;
}

function SearchBox({ initialValue = '', onSearch, compact = false }) {
  const [query, setQuery] = useState(initialValue);
  const [suggestions, setSuggestions] = useState([]);
  const [suggestionError, setSuggestionError] = useState('');
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  useEffect(() => setQuery(initialValue), [initialValue]);
  useEffect(() => {
    if (!supabase || query.trim().length < 2) {
      setSuggestions([]);
      setSuggestionError('');
      return undefined;
    }
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const results = await suggestPlaces(query);
        if (active) {
          setSuggestions(results);
          setSuggestionError('');
        }
      } catch (error) {
        if (active) setSuggestionError(error.message || 'Search suggestions could not be loaded.');
      }
    }, 220);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query]);
  const submit = (event) => {
    event.preventDefault();
    setSuggestionsOpen(false);
    onSearch(query.trim());
  };
  const inputId = compact ? 'explore-search' : 'home-search';
  return (
    <div className={`search-control ${compact ? 'search-compact' : ''}`}>
      <form className="search-box" onSubmit={submit} role="search">
        <Search size={20} aria-hidden="true" />
        <label className="sr-only" htmlFor={inputId}>Search places or locations</label>
        <input id={inputId} value={query} onChange={(event) => { setQuery(event.target.value); setSuggestionsOpen(true); }} onFocus={() => setSuggestionsOpen(true)} onKeyDown={(event) => { if (event.key === 'Escape') setSuggestionsOpen(false); }} placeholder="Try “coffee in Kigali”" autoComplete="off" role="combobox" aria-autocomplete="list" aria-expanded={suggestionsOpen && suggestions.length > 0} aria-controls={`${inputId}-suggestions`} />
        <button className="button button-dark search-submit" type="submit">Search <ArrowRight size={16} /></button>
      </form>
      {suggestionsOpen && suggestions.length > 0 && <div className="search-suggestions" id={`${inputId}-suggestions`} role="listbox" aria-label="Place suggestions">
        {suggestions.map((item) => <Link key={item.id} role="option" aria-selected="false" to={`/places/${item.slug || item.id}`} onClick={() => setSuggestionsOpen(false)}>
          <MapPin size={15} /><span><b>{item.name}</b><small>{[item.category_name, item.locality, item.region, item.country_name].filter(Boolean).join(' · ')}</small></span><ArrowUpRight size={14} />
        </Link>)}
      </div>}
      {suggestionError && <p className="search-suggestion-error" role="status">{suggestionError}</p>}
    </div>
  );
}

function Home() {
  const navigate = useNavigate();
  const { categories, places, isPreview, hasPreviewPlaces, loading, error } = usePlaceData();
  return (
    <Layout>
      <section className="home-hero">
        <div className="hero-copy">
          <p className="eyebrow"><span className="eyebrow-line" /> A clearer view of everywhere</p>
          <h1>Know a place<br />before you <em>go.</em></h1>
          <p className="hero-description">Find the places that make a city feel like itself. Honest experiences, shared by the people who’ve been there.</p>
          <SearchBox onSearch={(query) => navigate(`/explore${query ? `?q=${encodeURIComponent(query)}` : ''}`)} />
          <div className="hero-footnote"><MapPin size={14} /> Starting with Kigali, Rwanda <span className="footnote-divider" /> <span>Built for everywhere.</span></div>
        </div>
        <div className="hero-visual">
          <RwandaPanorama className="rwanda-panorama--hero" />
        </div>
        <a className="scroll-cue" href="#categories" aria-label="Scroll to explore"><ArrowDown size={16} /></a>
      </section>

      <section className="section categories-section" id="categories">
        <div className="section-heading">
          <div><p className="eyebrow">The world, around you</p><h2>What are you<br className="mobile-break" /> looking for?</h2></div>
          <Link className="text-link" to="/explore">Explore all places <ArrowRight size={16} /></Link>
        </div>
        <div className="category-grid">
          {categories.map((category, index) => {
            const Icon = iconMap[category.icon];
            return <Link key={category.name} to={`/explore?category=${encodeURIComponent(category.name)}`} className={`category-tile category-${category.color}`}>
              <span className="category-index">0{index + 1}</span><Icon size={22} strokeWidth={1.7} /><span className="category-name">{category.name}</span><ArrowUpRight className="category-arrow" size={17} />
            </Link>;
          })}
        </div>
      </section>

      <section className="discovery-band">
        <div className="discovery-intro">
          <p className="eyebrow">A little closer to home</p><h2>Good places.<br /><em>Real perspectives.</em></h2>
          <p>Our first collection starts in Kigali — a city with more stories than any guidebook can hold.</p>
          <Link className="button button-outline" to="/explore">Explore Kigali <ArrowRight size={16} /></Link>
        </div>
        <div className="featured-places">
          {places.slice(0, 2).map((place, index) => <PlaceCard key={place.id} place={place} variant={index === 0 ? 'featured-large' : ''} />)}
          {loading && <p role="status">Loading published places…</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
          {!loading && !error && !places.length && <p className="settings-note">No published places are available yet. Check back as the directory grows.</p>}
        </div>
        <p className="sample-note"><span className="sample-dot" /> {(isPreview || hasPreviewPlaces) ? 'Preview sample listings · Unverified development data, not verified live reviews' : 'Published places · Community reviews are shown on each place page'}</p>
      </section>

      <PersonalDiscovery />
      <CommunityCollections />
      <HowItWorks />
      <section className="home-cta"><div className="cta-mark"><img src="/assets/lens-symbol.svg" alt="" aria-hidden="true" /></div><div><p className="eyebrow">Your experience matters</p><h2>Been somewhere<br />worth sharing?</h2></div><Link className="button button-dark" to="/write-review">Write a review <ArrowUpRight size={16} /></Link></section>
    </Layout>
  );
}

function PersonalDiscovery() {
  const { configured, user } = useAuth();
  const { places } = usePlaceData();
  const { savedIds } = useSavedPlaces();
  const [discovery, setDiscovery] = useState([]);
  const [heading, setHeading] = useState('');
  const [loading, setLoading] = useState(Boolean(configured));
  const [error, setError] = useState('');

  useEffect(() => {
    if (!configured) { setLoading(false); return undefined; }
    let active = true;
    const load = async () => {
      setLoading(true);
      setError('');
      try {
        let categoryIds = [];
        if (user) {
          const { data: saved, error: savedError } = await supabase.from('saved_places')
            .select('place:places!saved_places_place_id_fkey(category_id)').eq('user_id', user.id);
          if (savedError) throw savedError;
          categoryIds = [...new Set((saved || []).map((item) => item.place?.category_id).filter(Boolean))];
        }
        if (categoryIds.length) {
          const savedPlaces = new Set(savedIds);
          const recommendations = places.filter((place) => categoryIds.includes(place.categoryId) && !savedPlaces.has(place.id)).slice(0, 3);
          if (active) {
            setDiscovery(recommendations);
            setHeading('Picked from the kinds of places you save');
          }
        } else {
          const { data: recentReviews, error: reviewsError } = await supabase.from('reviews')
            .select('place_id,published_at').eq('status', 'published')
            .order('published_at', { ascending: false }).limit(12);
          if (reviewsError) throw reviewsError;
          const reviewedIds = [...new Set((recentReviews || []).map((review) => review.place_id))];
          const placeById = new Map(places.map((place) => [place.id, place]));
          const recentlyReviewed = reviewedIds.map((id) => placeById.get(id)).filter(Boolean).slice(0, 3);
          if (active) {
            setDiscovery(recentlyReviewed);
            setHeading('Recently reviewed by the community');
          }
        }
      } catch (loadError) {
        if (active) setError(loadError.message || 'Community discovery could not be loaded.');
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [configured, user?.id, places, savedIds]);

  if (!configured || (!loading && !error && !discovery.length)) return null;
  return <section className="section personal-discovery"><div className="section-heading"><div><p className="eyebrow">A useful next step</p><h2>{heading || 'Community discoveries'}</h2></div><Link className="text-link" to="/explore">Explore everything <ArrowRight size={15} /></Link></div>{loading && <p role="status">Finding places from community activity…</p>}{error && <p className="form-error" role="alert">{error}</p>}{discovery.length > 0 && <div className="results-grid">{discovery.map((place) => <PlaceCard key={place.id} place={place} />)}</div>}</section>;
}

function CommunityCollections() {
  const { configured } = useAuth();
  const [collections, setCollections] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!configured) return undefined;
    let active = true;
    supabase.from('collections').select('id,name,description')
      .eq('is_public', true).order('created_at', { ascending: false }).limit(4)
      .then(({ data, error: queryError }) => {
        if (queryError) throw queryError;
        if (active) setCollections(data || []);
      })
      .catch((queryError) => { if (active) setError(queryError.message || 'Public collections could not be loaded.'); });
    return () => { active = false; };
  }, [configured]);
  if (!configured || (!collections.length && !error)) return null;
  return <section className="section community-collections"><div className="section-heading"><div><p className="eyebrow">Shared by the community</p><h2>Collections to explore.</h2></div></div>{error && <p className="form-error" role="alert">{error}</p>}<div className="community-collection-grid">{collections.map((collection) => <Link key={collection.id} to={`/collections/${collection.id}`}><Bookmark size={18} /><h3>{collection.name}</h3><p>{collection.description || 'A list of places saved by a LENS contributor.'}</p><span>Open collection <ArrowRight size={14} /></span></Link>)}</div></section>;
}

function PlaceCard({ place, variant = '', onSavedChange, savedNote, onSavedNoteChange }) {
  const { savedIds, toggleSaved } = useSavedPlaces();
  const { configured, user } = useAuth();
  const navigate = useNavigate();
  const [saveError, setSaveError] = useState('');
  const [photoUnavailable, setPhotoUnavailable] = useState(false);
  const photo = placeImage(place, 900);
  const saved = savedIds.has(place.id);
  useEffect(() => setPhotoUnavailable(false), [photo]);
  const save = async () => {
    setSaveError('');
    try {
      await toggleSaved(place.id);
      onSavedChange?.();
    } catch (error) {
      if (error.code === 'authentication_required') {
        navigate(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
      } else setSaveError(error.message || 'This place could not be saved.');
    }
  };
  return (
    <article className={`place-card ${variant}`}>
      <Link to={`/places/${place.slug || place.id}`} className="place-image-link" aria-label={`View ${place.name}`}>
        {photo && !photoUnavailable ? <img src={photo} alt={place.imageAlt} loading="lazy" onError={() => setPhotoUnavailable(true)} /> : <div className="place-photo-placeholder" role="img" aria-label={`${place.name}: place photo unavailable`}><MapPin size={22} /><span>Photo not available</span></div>}
        <span className="place-category">{place.category}</span>
      </Link>
      <div className="place-card-content">
        <div className="place-card-title"><div><h3><Link to={`/places/${place.slug || place.id}`}>{place.name}</Link></h3><p><MapPin size={13} />{place.location}</p></div>
          <button className={`save-button ${saved ? 'saved' : ''}`} aria-label={saved ? `Remove ${place.name} from saved places` : `Save ${place.name}`} aria-pressed={saved} onClick={save}><Bookmark size={18} fill={saved ? 'currentColor' : 'none'} /></button>
        </div>
        {place.isPreview && <p className="place-card-preview-flag">Unverified sample listing</p>}
        {place.reviewCount > 0 && place.averageRating !== null && <p className="place-card-rating"><span aria-label={`${place.averageRating.toFixed(1)} out of 5`}>★ {place.averageRating.toFixed(1)}</span> · {place.reviewCount} public {place.reviewCount === 1 ? 'review' : 'reviews'}</p>}
        {place.searchMatch && <p className="place-card-search-match"><b>Matched in a published community {place.searchMatch.type}</b><span>“{place.searchMatch.excerpt}”</span></p>}
        {saveError && <p className="inline-feedback" role="alert">{saveError}</p>}
        <p className="place-card-description">{place.description}</p>
        <Link className="card-link" to={`/places/${place.slug || place.id}`}>Get to know this place <ArrowRight size={15} /></Link>
        {onSavedNoteChange && <label className="saved-place-note"><span>Private note</span><textarea value={savedNote || ''} maxLength="1000" rows="2" placeholder="A reminder for yourself…" onChange={(event) => onSavedNoteChange(place.id, event.target.value)} onBlur={(event) => onSavedNoteChange(place.id, event.target.value, true)} /></label>}
      </div>
    </article>
  );
}

function HowItWorks() {
  const steps = [
    { number: '01', title: 'Find your place', text: 'Search by name, neighborhood or the kind of place you need.', icon: Search },
    { number: '02', title: 'See the whole picture', text: 'Get practical details and honest perspectives from the community.', icon: Eye },
    { number: '03', title: 'Share what you know', text: 'Your experience helps someone else feel a little more prepared.', icon: MessageCircle },
  ];
  return <section className="section how-section"><div className="section-heading"><div><p className="eyebrow">Simple by design</p><h2>See it. Know it.<br /><em>Go with confidence.</em></h2></div><p className="section-aside">A good decision starts with a more human view of the places around us.</p></div>
    <div className="steps-grid">{steps.map(({ number, title, text, icon: Icon }) => <article className="step" key={number}><span className="step-number">{number}</span><Icon size={22} strokeWidth={1.6} /><h3>{title}</h3><p>{text}</p></article>)}</div>
  </section>;
}

function Explore() {
  const { places: previewPlaces, categories, subcategories, isPreview } = usePlaceData();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') || '');
  const [category, setCategory] = useState(searchParams.get('category') || '');
  const [subcategory, setSubcategory] = useState(searchParams.get('subcategory') || '');
  const [location, setLocation] = useState('');
  const [country, setCountry] = useState('');
  const [minRating, setMinRating] = useState('');
  const [minReviews, setMinReviews] = useState('');
  const [priceLevel, setPriceLevel] = useState('');
  const [feature, setFeature] = useState('');
  const [openFilter, setOpenFilter] = useState('');
  const [radius, setRadius] = useState('');
  const [origin, setOrigin] = useState(null);
  const [locationMessage, setLocationMessage] = useState('');
  const [sort, setSort] = useState('relevance');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [results, setResults] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(!isPreview);
  const [error, setError] = useState('');
  const pageSize = 12;

  useEffect(() => {
    setQuery(searchParams.get('q') || '');
    setCategory(searchParams.get('category') || '');
    setSubcategory(searchParams.get('subcategory') || '');
  }, [searchParams]);

  const selectedCategory = categories.find((item) => item.slug === category || item.name === category);
  const activeCategory = selectedCategory?.slug || (selectedCategory ? category : '');
  const availableSubcategories = subcategories.filter((item) => !activeCategory || item.parentId === selectedCategory?.id);

  const previewResults = useMemo(() => previewPlaces.filter((place) => {
    const text = `${place.name} ${place.category} ${place.location} ${place.description} ${place.tags.join(' ')}`.toLowerCase();
    const terms = query.toLowerCase().split(/\s+/).filter((term) => term && !['in', 'at', 'of', 'the', 'near', 'and'].includes(term));
    return terms.every((term) => text.includes(term))
      && (!activeCategory || place.category === selectedCategory?.name)
      && (!location || place.location.toLowerCase().includes(location.toLowerCase()));
  }), [activeCategory, location, previewPlaces, query, selectedCategory]);

  useEffect(() => {
    if (isPreview) {
      const sorted = [...previewResults].sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : previewPlaces.indexOf(a) - previewPlaces.indexOf(b));
      setResults(sorted.slice(page * pageSize, (page + 1) * pageSize));
      setTotalCount(sorted.length);
      setLoading(false);
      return undefined;
    }

    let active = true;
    setLoading(true);
    setError('');
    const timer = window.setTimeout(async () => {
      try {
        const filters = {
          ...(activeCategory ? { category: activeCategory } : {}),
          ...(subcategory ? { subcategory } : {}),
          ...(location.trim() ? { location: location.trim() } : {}),
          ...(country.trim() ? { country: country.trim() } : {}),
          ...(minRating ? { min_rating: minRating } : {}),
          ...(minReviews ? { min_reviews: minReviews } : {}),
          ...(priceLevel ? { price_level: priceLevel } : {}),
          ...(feature.trim() ? { features: [feature.trim()] } : {}),
          ...(openFilter ? { open_now: openFilter === 'open' } : {}),
          ...(radius && origin ? { radius_km: radius } : {}),
        };
        const response = await searchPlaces({
          query,
          filters,
          sort,
          latitude: origin?.latitude ?? null,
          longitude: origin?.longitude ?? null,
          page,
          pageSize,
        });
        if (active) {
          setResults(response.places);
          setTotalCount(response.totalCount);
        }
      } catch (requestError) {
        if (active) {
          setResults([]);
          setTotalCount(0);
          setError(requestError.message || 'Place search could not be completed.');
        }
      } finally {
        if (active) setLoading(false);
      }
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [activeCategory, country, feature, isPreview, location, minRating, minReviews, openFilter, origin, page, previewResults, previewPlaces, priceLevel, query, sort, subcategory]);

  const submit = (value) => {
    setQuery(value);
    setPage(0);
    setSearchParams({
      ...(value ? { q: value } : {}),
      ...(category && category !== 'All places' ? { category } : {}),
      ...(subcategory ? { subcategory } : {}),
    });
  };
  const clearFilters = () => {
    setCategory('');
    setSubcategory('');
    setLocation('');
    setCountry('');
    setMinRating('');
    setMinReviews('');
    setPriceLevel('');
    setFeature('');
    setOpenFilter('');
    setRadius('');
    setOrigin(null);
    setPage(0);
    setQuery('');
    setSearchParams({});
    setLocationMessage('');
  };
  const useMyLocation = () => {
    setLocationMessage('');
    if (!navigator.geolocation) {
      setLocationMessage('Location is not available in this browser. You can still search by city or district.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setOrigin({ latitude: coords.latitude, longitude: coords.longitude });
        setSort('distance');
        setLocationMessage('Showing places near your current location.');
        setPage(0);
      },
      () => setLocationMessage('Location access was denied or unavailable. Search by city, district or country instead.'),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  };
  const pageCount = Math.ceil(totalCount / pageSize);
  const shownResults = results;
  const geocodedResults = shownResults.filter((place) => Number.isFinite(place.latitude) && Number.isFinite(place.longitude));
  const mapCenter = origin
    ? [origin.latitude, origin.longitude]
    : geocodedResults.length ? [geocodedResults[0].latitude, geocodedResults[0].longitude] : [0, 20];

  return <Layout><div className="page-shell explore-page">
    <div className="page-intro"><p className="eyebrow"><span className="eyebrow-line" /> Find your next somewhere</p><h1>Explore places<br /><em>worth knowing.</em></h1><p>A place is more than a pin on a map. Start with what you need, then discover the rest.</p></div>
    <SearchBox compact initialValue={query} onSearch={submit} />
    <div className="suggest-place-link"><span>Can’t find somewhere?</span><Link className="text-link" to="/suggest-place">Add a missing place <ArrowRight size={14} /></Link></div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="explore-toolbar"><div className="result-label"><span>{totalCount}</span> {totalCount === 1 ? 'place' : 'places'} {isPreview ? 'in our preview' : 'available'}</div><div className="toolbar-actions">
      <button type="button" className={`filter-toggle ${filtersOpen ? 'active' : ''}`} onClick={() => setFiltersOpen(!filtersOpen)} aria-expanded={filtersOpen}><SlidersHorizontal size={16} /> Filters <ChevronDown size={15} /></button>
      <button type="button" className={`filter-toggle ${mapOpen ? 'active' : ''}`} onClick={() => setMapOpen(!mapOpen)} aria-pressed={mapOpen}><MapPinned size={16} /> {mapOpen ? 'Hide map' : 'Map'}</button>
      <label className="sort-label">Sort by <select value={sort} onChange={(e) => { setSort(e.target.value); setPage(0); }}><option value="relevance">Relevance</option>{!isPreview && <><option value="highest-rated">Highest rated (3+ reviews)</option><option value="most-reviewed">Most reviewed</option><option value="recently-reviewed">Recently reviewed</option></>}{origin && !isPreview && <option value="distance">Nearest</option>}{isPreview && <option value="name">Name A–Z</option>}</select></label>
    </div></div>
    {filtersOpen && <div className="filter-panel discovery-filters">
      <label>Category<select value={activeCategory} onChange={(event) => { setCategory(event.target.value); setSubcategory(''); setPage(0); }}><option value="">All categories</option>{categories.map((item) => <option key={item.id || item.slug || item.name} value={item.slug || item.name}>{item.name}</option>)}</select></label>
      <label>Subcategory<select value={subcategory} disabled={!availableSubcategories.length} onChange={(event) => { setSubcategory(event.target.value); setPage(0); }}><option value="">All subcategories</option>{availableSubcategories.map((item) => <option key={item.id} value={item.slug}>{item.name}</option>)}</select></label>
      <label>City, district or neighbourhood<input value={location} onChange={(event) => { setLocation(event.target.value); setPage(0); }} placeholder="e.g. Kigali" /></label>
      {!isPreview && <>
        <label>Country<input value={country} onChange={(event) => { setCountry(event.target.value); setPage(0); }} placeholder="Country or code" /></label>
        <label>Minimum rating<select value={minRating} onChange={(event) => { setMinRating(event.target.value); setPage(0); }}><option value="">Any rating</option><option value="3">3+ stars</option><option value="4">4+ stars</option><option value="4.5">4.5+ stars</option></select></label>
        <label>Minimum reviews<select value={minReviews} onChange={(event) => { setMinReviews(event.target.value); setPage(0); }}><option value="">Any number</option><option value="3">3+ reviews</option><option value="10">10+ reviews</option><option value="25">25+ reviews</option></select></label>
        <label>Price level<select value={priceLevel} onChange={(event) => { setPriceLevel(event.target.value); setPage(0); }}><option value="">Any price</option><option value="1">1 · Lower</option><option value="2">2 · Moderate</option><option value="3">3 · Higher</option><option value="4">4 · Premium</option></select></label>
        <label>Feature or amenity<input value={feature} onChange={(event) => { setFeature(event.target.value); setPage(0); }} placeholder="e.g. wheelchair-accessible" /></label>
        <label>Operating hours<select value={openFilter} onChange={(event) => { setOpenFilter(event.target.value); setPage(0); }}><option value="">Any status</option><option value="open">Open now · verified hours</option><option value="closed">Closed now · verified hours</option></select></label>
        <div className="distance-filter"><button type="button" className="text-link" onClick={useMyLocation}><LocateFixed size={15} /> {origin ? 'Update location' : 'Use my location'}</button><label>Within km<input type="number" min="1" max="500" value={radius} disabled={!origin} onChange={(event) => { setRadius(event.target.value); setPage(0); }} placeholder="Any distance" /></label></div>
      </>}
      {isPreview && <p className="filter-preview-note">Only category and sample text filters are available until live place data is connected.</p>}
      <button type="button" className="text-link clear-filter-button" onClick={clearFilters}>Clear filters <X size={14} /></button>
      {locationMessage && <p className="location-message" role="status">{locationMessage}</p>}
    </div>}
    {mapOpen && <section className="explore-map-section" aria-label="Map of place search results">
      {geocodedResults.length > 0
        ? <Suspense fallback={<p className="map-empty" role="status">Loading map…</p>}><PlaceMap key={`${origin?.latitude || ''}:${origin?.longitude || ''}:${geocodedResults.length}`} places={geocodedResults} center={mapCenter} zoom={origin ? 12 : 11} /></Suspense>
        : <div className="map-empty"><MapIcon size={23} /><p>Map pins appear when a place has verified coordinates. Try a wider area or continue with the list.</p></div>}
      <p className="map-attribution-note">Map data © OpenStreetMap contributors.</p>
    </section>}
    {loading ? <p className="search-loading" role="status">Searching published places…</p> : shownResults.length > 0 && <div className="results-grid">{shownResults.map((place) => <PlaceCard key={place.id} place={place} />)}</div>}
    {!loading && !totalCount && <div className="empty-state"><div className="empty-icon"><Search size={24} /></div><h2>No places found just yet.</h2><p>Try a different search or add the place you’re looking for.</p><button className="button button-dark" onClick={clearFilters}>Show all places <ArrowRight size={16} /></button><Link className="text-link" to={`/suggest-place?continue=review${query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''}`}>Add this place and review it <ArrowRight size={14} /></Link></div>}
    {!loading && pageCount > 1 && <nav className="pagination" aria-label="Search result pages"><button type="button" className="button button-light" onClick={() => setPage((current) => Math.max(0, current - 1))} disabled={page === 0}><ChevronLeft size={15} /> Previous</button><span>Page {page + 1} of {pageCount}</span><button type="button" className="button button-light" onClick={() => setPage((current) => Math.min(pageCount - 1, current + 1))} disabled={page >= pageCount - 1}>Next <ChevronRight size={15} /></button></nav>}
    {(isPreview || shownResults.some((item) => item.isPreview)) && <div className="data-notice"><Sparkles size={16} /><p><b>A note on preview listings.</b> Records labeled “Unverified sample listing” come from development seed data and are not independently verified live directory entries. Confirm practical details directly before visiting.</p></div>}
  </div></Layout>;
}

function PlaceDetails() {
  const { id } = useParams();
  const { places, loading, isPreview } = usePlaceData();
  const { savedIds, toggleSaved } = useSavedPlaces();
  const navigate = useNavigate();
  const [saveError, setSaveError] = useState('');
  const [ratingSummary, setRatingSummary] = useState(null);
  const [criterionSummaries, setCriterionSummaries] = useState([]);
  const [ratingError, setRatingError] = useState('');
  const [shareMessage, setShareMessage] = useState('');
  const [shareError, setShareError] = useState('');
  const [photoUnavailable, setPhotoUnavailable] = useState(false);
  const place = places.find((item) => item.id === id || item.slug === id);
  const relatedPlaces = useMemo(() => {
    if (!place) return [];
    return places
      .filter((item) => item.id !== place.id)
      .sort((a, b) => Number(b.category === place.category) - Number(a.category === place.category))
      .slice(0, 3);
  }, [place?.category, place?.id, places]);
  useEffect(() => {
    if (!place || !supabase) {
      setRatingSummary(null);
      setCriterionSummaries([]);
      setRatingError('');
      return undefined;
    }
    let active = true;
    Promise.all([
      supabase.from('place_rating_summaries')
        .select('average_rating,review_count,rating_1_count,rating_2_count,rating_3_count,rating_4_count,rating_5_count')
        .eq('place_id', place.id).maybeSingle(),
      fetchPlaceCriterionSummaries(place.id),
    ]).then(([summaryResult, criteriaResult]) => {
      if (!active) return;
      if (summaryResult.error) throw summaryResult.error;
      setRatingSummary(summaryResult.data);
      setCriterionSummaries(criteriaResult);
      setRatingError('');
    }).catch((summaryError) => {
      if (active) setRatingError(summaryError.message || 'Public rating information could not be loaded.');
    });
    return () => { active = false; };
  }, [place?.id]);
  const saved = place ? savedIds.has(place.id) : false;
  const directionsQuery = place
    ? (place.latitude != null && place.longitude != null && place.name
      ? `${place.name}, ${place.address || `${place.latitude},${place.longitude}`}`
      : (place.name && place.address ? `${place.name}, ${place.address}` : (place.address || (place.latitude != null && place.longitude != null ? `${place.latitude},${place.longitude}` : ''))))
    : '';
  const photo = place ? placeImage(place, 1600) : '';
  useEffect(() => setPhotoUnavailable(false), [photo]);
  const showPhoto = Boolean(photo) && !photoUnavailable;
  if (loading) return <Layout><div className="page-shell"><p role="status">Loading place…</p></div></Layout>;
  if (!place) return <NotFound />;
  const save = async () => {
    setSaveError('');
    try {
      await toggleSaved(place.id);
    } catch (error) {
      if (error.code === 'authentication_required') navigate(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
      else setSaveError(error.message || 'This place could not be saved.');
    }
  };
  const sharePlace = async () => {
    setShareMessage('');
    setShareError('');
    try {
      const result = await shareLink({
        title: place.name,
        text: `Discover ${place.name} on LENS.`,
        url: `${window.location.origin}/places/${place.slug || place.id}`,
      });
      if (result === 'copied') setShareMessage('Place link copied.');
      if (result === 'shared') setShareMessage('Place shared.');
    } catch (requestError) {
      setShareError(requestError.message || 'The place link could not be shared.');
    }
  };
  return <Layout><div className="place-detail page-shell">
    <Link className="back-link" to="/explore"><ArrowLeft size={15} /> Back to explore</Link>
    <div className="detail-top"><div><p className="eyebrow">{place.category}{place.subcategory && <> <span className="detail-dot">·</span> {place.subcategory}</>}{place.location && <> <span className="detail-dot">·</span> {place.location}</>}</p><h1>{place.name}</h1><p className="detail-address"><MapPin size={16} />{place.address || 'Address not provided'}</p>{ratingSummary?.review_count > 0 && <p className="detail-rating"><span>★ {Number(ratingSummary.average_rating).toFixed(1)}</span> {ratingSummary.review_count} public {ratingSummary.review_count === 1 ? 'review' : 'reviews'}{ratingSummary.review_count < 5 && <small>Early community picture · based on a small number of reviews</small>}</p>}</div>
      <div className="detail-actions"><button className={`button button-light ${saved ? 'saved' : ''}`} onClick={save}><Bookmark size={16} fill={saved ? 'currentColor' : 'none'} />{saved ? 'Saved' : 'Save place'}</button><button className="button button-light" type="button" onClick={sharePlace}><Share2 size={16} />Share place</button><Link className="button button-dark" to={`/write-review?place=${encodeURIComponent(place.slug || place.id)}`}>Write a review <ArrowUpRight size={16} /></Link></div></div>
    {saveError && <p className="form-error" role="alert">{saveError}</p>}
    {shareError && <p className="form-error" role="alert">{shareError}</p>}{shareMessage && <p className="auth-feedback" role="status">{shareMessage}</p>}
    {ratingError && <p className="form-error" role="alert">{ratingError}</p>}
    <div className="detail-image">{showPhoto ? <img src={photo} alt={place.imageAlt} onError={() => setPhotoUnavailable(true)} /> : <div className="place-photo-placeholder" role="img" aria-label={`${place.name}: place photo unavailable`}><MapPin size={28} /><span>Photo not available</span></div>}{(isPreview || place.isPreview || place.imageIsRepresentative) && showPhoto && <span className="image-caption">{place.isPreview ? 'Sample preview listing · Not independently verified' : 'Representative photograph · Not verified at this location'}</span>}</div>
    <div className="detail-columns"><section className="detail-about"><p className="eyebrow">A closer look</p><h2>A place with<br /><em>its own story.</em></h2><p className="detail-description">{place.description}</p><div className="tag-row">{place.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>
      {ratingSummary?.review_count > 0 && <section className="rating-breakdown" aria-label="Public review rating distribution"><h3>Community rating breakdown</h3>{[5, 4, 3, 2, 1].map((rating) => { const count = Number(ratingSummary[`rating_${rating}_count`] || 0); const total = Number(ratingSummary.review_count); return <div className="rating-breakdown-row" key={rating}><span>{rating} {rating === 1 ? 'star' : 'stars'}</span><div role="progressbar" aria-label={`${rating} ${rating === 1 ? 'star' : 'stars'} reviews`} aria-valuemin="0" aria-valuemax={total} aria-valuenow={count}><i style={{ width: `${total ? count / total * 100 : 0}%` }} /></div><b>{count}</b></div>; })}<p>Based on published community reviews only. Ratings describe contributing members’ experiences; they do not represent a guarantee.</p>{criterionSummaries.length > 0 && <div className="criterion-averages"><h4>Experience criteria</h4>{criterionSummaries.map((criterion) => <div className="criterion-average" key={criterion.criterion_id}><span>{criterion.label}</span><b>★ {Number(criterion.average_rating).toFixed(1)}</b><small>{criterion.review_count} {criterion.review_count === 1 ? 'review' : 'reviews'}</small></div>)}</div>}</section>}
      <ReviewFeed placeId={place.id} placeSlug={place.slug} />
    </section><aside className="detail-info"><p className="eyebrow">Plan your visit</p><div className="info-row"><Clock3 size={17} /><div><b>Hours</b><span>{place.hours || 'Hours not provided'}</span></div></div><div className="info-row"><MapPin size={17} /><div><b>Address</b><span>{place.address || 'Address not provided'}</span></div></div>{place.phone && <div className="info-row"><Phone size={17} /><div><b>Phone</b><a href={`tel:${place.phone.replace(/\s/g, '')}`}>{place.phone}</a></div></div>}{place.website && <div className="info-row"><Globe2 size={17} /><div><b>Website</b><a href={place.website} target="_blank" rel="noreferrer">Visit website <ArrowUpRight size={13} /></a></div></div>}{!isPreview && <div className="info-row"><ShieldCheck size={17} /><div><b>Listing information</b><span>{place.isPreview ? 'Unverified sample listing' : place.verificationStatus === 'verified' ? 'Verified' : place.verificationStatus === 'community_listed' ? 'Community listed' : place.verificationStatus === 'disputed' ? 'Under review' : 'Not independently verified'}</span></div></div>}{place.dataSourceUrl && <div className="info-row"><Globe2 size={17} /><div><b>Data source</b><a href={place.dataSourceUrl} target="_blank" rel="noreferrer">View source <ArrowUpRight size={13} /></a></div></div>}{directionsQuery ? <a className="map-placeholder" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(directionsQuery)}`} target="_blank" rel="noreferrer">    <MapIcon size={19} /><span>Open directions</span><ArrowUpRight size={15} />    </a> : <div className="map-placeholder"><MapIcon size={19} /><span>Location is not provided</span></div>}{!isPreview && <Link className="correction-link" to={`/places/${place.slug || place.id}/correct`}>Suggest a factual correction <ArrowRight size={14} /></Link>}{(isPreview || place.isPreview) && <p className="detail-disclaimer">Details are unverified sample entries. Please confirm directly with the place before visiting.</p>}</aside></div>
    {relatedPlaces.length > 0 && <section className="related-places" aria-labelledby="related-places-heading"><div className="section-heading"><div><p className="eyebrow">Keep exploring</p><h2 id="related-places-heading">{relatedPlaces.some((item) => item.category === place.category) ? 'Similar places to explore.' : 'More places to discover.'}</h2></div><Link className="text-link" to="/explore">Explore all places <ArrowRight size={15} /></Link></div><div className="results-grid">{relatedPlaces.map((relatedPlace) => <PlaceCard key={relatedPlace.id} place={relatedPlace} />)}</div></section>}
  </div></Layout>;
}

function SavedPlaces() {
  const { savedIds, loading: savedLoading, error: savedPlacesError, toggleSaved } = useSavedPlaces();
  const { configured, user } = useAuth();
  const { places, loading, isPreview, error } = usePlaceData();
  const [savedError, setSavedError] = useState('');
  const [savedNotes, setSavedNotes] = useState({});
  useEffect(() => {
    if (!configured || !user) { setSavedNotes({}); return undefined; }
    let active = true;
    supabase.from('saved_places').select('place_id,private_note').eq('user_id', user.id)
      .then(({ data, error: queryError }) => {
        if (queryError) throw queryError;
        if (active) setSavedNotes(Object.fromEntries((data || []).map((row) => [row.place_id, row.private_note])));
      })
      .catch((queryError) => { if (active) setSavedError(queryError.message || 'Private saved-place notes could not be loaded.'); });
    return () => { active = false; };
  }, [configured, user?.id]);
  const savedPlaces = places.filter((place) => savedIds.has(place.id));
  const changeNote = async (placeId, note, persist = false) => {
    setSavedNotes((current) => ({ ...current, [placeId]: note }));
    if (!persist || !configured || !user) return;
    try {
      const { error: saveError } = await supabase.from('saved_places').update({ private_note: note })
        .eq('user_id', user.id).eq('place_id', placeId);
      if (saveError) throw saveError;
      setSavedError('');
    } catch (saveError) {
      setSavedError(saveError.message || 'Your private note could not be saved.');
    }
  };
  const clearSaved = async () => {
    setSavedError('');
    try {
      for (const placeId of savedIds) await toggleSaved(placeId);
    } catch (requestError) {
      setSavedError(requestError.message || 'Saved places could not be cleared.');
    }
  };
  return <Layout><div className="page-shell collection-page"><p className="eyebrow"><span className="eyebrow-line" /> Your own little list</p><h1>Saved <em>places.</em></h1><p className="collection-intro">Keep the places you want to remember, all in one place.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    {savedPlacesError && <p className="form-error" role="alert">{savedPlacesError}</p>}
    {savedError && <p className="form-error" role="alert">{savedError}</p>}
    {(loading || savedLoading) && <p role="status">Loading saved places…</p>}
    {configured && user && <CollectionsManager places={savedPlaces} />}
    {!loading && !savedLoading && savedPlaces.length ? <>    <div className="collection-topline"><span>{savedPlaces.length} saved {savedPlaces.length === 1 ? 'place' : 'places'}</span><button className="text-link" onClick={() => void clearSaved()}>Clear saved places <X size={14} /></button></div><div className="results-grid">{savedPlaces.map((place) => <PlaceCard key={place.id} place={place} savedNote={savedNotes[place.id]} onSavedNoteChange={configured && user ? changeNote : undefined} />)}</div></> :
      !loading && !savedLoading && <div className="empty-state saved-empty"><div className="empty-icon"><Bookmark size={23} /></div><h2>A little room for somewhere.</h2><p>Save places as you explore and they’ll find their way here. {isPreview ? 'Saved places stay in this browser.' : 'Your saved list is connected to your account.'}</p><Link className="button button-dark" to="/explore">Explore places <ArrowRight size={16} /></Link></div>}
    {isPreview && <p className="storage-note"><ShieldCheck size={15} /> Saved places live in this browser on this device.</p>}</div></Layout>;
}

function About() {
  return <Layout><div className="about-page"><section className="about-hero page-shell"><p className="eyebrow"><span className="eyebrow-line" /> A more human kind of discovery</p><h1>The best way to<br />know a place is<br /><em>to ask someone.</em></h1><p>Not a travel brochure. Not a star score without context. Just real people sharing what a place is really like.</p>  <RwandaPanorama className="rwanda-panorama--about" /></section>
    <section className="about-belief page-shell"><div><p className="eyebrow">Why LENS exists</p><h2>Everyday places<br />deserve <em>to be seen.</em></h2></div><div><p>Choosing a clinic, a school, a café or a place to stay can shape your day — sometimes much more than that. Yet it can be surprisingly hard to know what to expect.</p><p>LENS is an independent place-discovery and public-review platform. We’re building a more useful, more thoughtful way to learn from the people who have actually been there.</p><p>We’re starting in Rwanda, and designing for the places people interact with everywhere.</p></div></section>
    <section className="principles-section"><div className="page-shell"><p className="eyebrow">The way we see it</p><h2>Principles, not promises.</h2><div className="principles-grid"><article><Eye size={21} /><h3>People before stars</h3><p>Context and detail matter more than a number. We want experiences to help people make their own decisions.</p></article><article><ShieldCheck size={21} /><h3>Independence matters</h3><p>LENS is built to serve the public. Clear policies and transparent practices should earn people’s trust.</p></article><article><Heart size={21} /><h3>Respect goes both ways</h3><p>Useful reviews are honest and kind. Our community guidelines set expectations for everyone.</p></article></div></div></section>
    <section className="about-end page-shell"><Leaf size={24} /><p>We’re at the beginning. Help us build something worth using.</p><Link className="text-link" to="/help">Get in touch <ArrowRight size={15} /></Link></section>
  </div></Layout>;
}

function Community() {
  const [data, setData] = useState({ contributors: [], collections: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/community')
      .then(async (res) => {
        if (!res.ok) throw new Error('Community directory could not be loaded.');
        return res.json();
      })
      .then((payload) => {
        if (active) {
          setData({
            contributors: Array.isArray(payload?.contributors) ? payload.contributors : [],
            collections: Array.isArray(payload?.collections) ? payload.collections : [],
          });
          setError('');
        }
      })
      .catch((loadError) => {
        if (active) setError(loadError.message || 'Community directory could not be loaded.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  return <Layout><div className="page-shell collection-page">
    <div className="page-intro">
      <p className="eyebrow"><span className="eyebrow-line" /> The people behind the perspective</p>
      <h1>LENS <em>community.</em></h1>
      <p>Meet the contributors sharing honest reviews and curated lists across Kigali and beyond.</p>
    </div>
    {loading && <p role="status">Loading community members…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {!loading && !error && data.contributors.length > 0 && <section className="community-section">
      <h2>Public contributors</h2>
      <div className="community-grid">
        {data.contributors.map((member) => <Link className="community-card" key={member.id} to={`/profile/${member.handle}`}>
          <div className="review-avatar">{member.display_name.slice(0, 1).toUpperCase()}</div>
          <div>
            <h3>{member.display_name}</h3>
            <p className="community-handle">@{member.handle}</p>
            {member.bio && <p className="community-bio">{member.bio}</p>}
            <span className="community-meta">{member.review_count} published {member.review_count === 1 ? 'review' : 'reviews'}</span>
          </div>
        </Link>)}
      </div>
    </section>}
    {!loading && !error && data.collections.length > 0 && <section className="community-section">
      <h2>Public collections</h2>
      <div className="community-collection-grid">
        {data.collections.map((collection) => <Link key={collection.id} to={`/collections/${collection.id}`}>
          <Bookmark size={18} />
          <h3>{collection.name}</h3>
          <p>{collection.description || 'A curated list shared by a LENS member.'}</p>
          <span>Open collection <ArrowRight size={14} /></span>
        </Link>)}
      </div>
    </section>}
    {!loading && !error && data.contributors.length === 0 && data.collections.length === 0 && <div className="empty-state">
      <div className="empty-icon"><Sparkles size={22} /></div>
      <h2>Our community is just getting started.</h2>
      <p>Be one of the first contributors to review a Kigali cafe, clinic, market, or landmark and help others visit with confidence.</p>
      <Link className="button button-dark" to="/write-review">Write the first review <ArrowRight size={16} /></Link>
    </div>}
  </div></Layout>;
}

function Help() {
  const { configured } = useAuth();
  const { isPreview } = usePlaceData();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [topic, setTopic] = useState('general');
  const [message, setMessage] = useState('');
  const [company, setCompany] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [submitResult, setSubmitResult] = useState(null);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmitError('');
    setSubmitResult(null);
    setSubmitting(true);
    try {
      const response = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, topic, message, company }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.message || 'Your message could not be sent.');
      setSubmitResult(payload);
      setName('');
      setEmail('');
      setTopic('general');
      setMessage('');
      setCompany('');
    } catch (err) {
      setSubmitError(err.message || 'Your message could not be sent. Please email hellolens.place@gmail.com directly.');
    } finally {
      setSubmitting(false);
    }
  };

  return <Layout><div className="page-shell help-page"><div className="page-intro"><p className="eyebrow"><span className="eyebrow-line" /> Here to help</p><h1>A real person,<br /><em>when you need one.</em></h1><p>Questions, feedback, or something not quite right? We’d like to hear about it.</p></div><div className="help-layout"><div className="help-side"><div className="help-contact"><Mail size={20} /><div><h3>Email the team</h3><p>For general questions, partnerships or feedback.</p><a href="mailto:hellolens.place@gmail.com">hellolens.place@gmail.com <ArrowUpRight size={14} /></a></div></div><div className="help-contact"><ShieldCheck size={20} /><div><h3>Report a concern</h3><p>Tell us about a review or listing that needs a closer look.</p><a href="mailto:hellolens.place@gmail.com">hellolens.place@gmail.com <ArrowUpRight size={14} /></a></div></div><div className="help-faq"><h3>A few quick answers</h3><details><summary>Are the places and reviews here live?</summary><p>{isPreview ? 'Place listings shown here are clearly identified development samples; no member reviews are presented as live data.' : 'Published place listings come from the connected LENS database. Only approved reviews are publicly shown.'}</p></details><details><summary>How can I add a place?</summary><p>Choose “Add a place” in the navigation. You can submit the listing alone or include a first-hand review in the same form. Both the listing and review are moderated before publication.</p></details><details><summary>How do I report a review?</summary><p>{configured ? 'Use the Report control on a published review to send it to the LENS moderation queue.' : 'Email hellolens.place@gmail.com with the place, review details and your concern.'}</p></details></div></div>
    <form className="contact-form" onSubmit={handleSubmit}>
      <p className="eyebrow">Contact the team</p>
      <h2>We’re here to listen.</h2>
      {submitResult && <div className="auth-feedback" role="status"><Check size={17} /><span>Thank you — your message has been received (ref: {submitResult.id?.slice(0, 8)}). We’ll respond as soon as possible.</span></div>}
      {submitError && <p className="form-error" role="alert">{submitError}</p>}
      <div className="contact-honeypot" aria-hidden="true">
        <label htmlFor="contact-company">Company</label>
        <input id="contact-company" name="company" tabIndex="-1" autoComplete="off" value={company} onChange={(e) => setCompany(e.target.value)} />
      </div>
      <label className="form-section"><span className="field-label">Your name</span><input required maxLength="120" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your full name" /></label>
      <label className="form-section"><span className="field-label">Email address</span><input type="email" required maxLength="254" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
      <label className="form-section"><span className="field-label">Topic</span><select value={topic} onChange={(e) => setTopic(e.target.value)}><option value="general">General question or feedback</option><option value="safety">Safety & moderation concern</option><option value="listing">Listing correction or ownership</option><option value="partnership">Partnership or press</option></select></label>
      <label className="form-section"><span className="field-label">Message</span><textarea required minLength="15" maxLength="4000" rows="5" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Tell us how we can help…" /></label>
      <button className="button button-dark" type="submit" disabled={submitting}>{submitting ? 'Sending…' : 'Send message'} <Send size={15} /></button>
    </form>
    </div></div></Layout>;
}

const policies = {
  privacy: { label: 'Privacy', title: <>Your privacy<br /><em>is personal.</em></>, intro: 'This privacy notice explains how LENS collects, uses, stores, and protects personal information in alignment with Rwanda’s Law No. 058/2021 Relating to the Protection of Personal Data and Privacy.', sections: [['Account and authentication providers', 'When you sign in with Google, Firebase Authentication (Google LLC) verifies your identity token before LENS creates your session. For email and password accounts, LENS stores salted bcrypt password hashes on its backend server — plaintext passwords are never stored. Session cookies use HttpOnly and SameSite safeguards.'], ['Database and platform records', 'LENS stores user profiles, saved places, collections, review submissions, moderation reports, appeals, and contact inquiries in a MongoDB database operated by LENS. Published reviews and profiles marked public are visible to visitors; pending or rejected reviews, private notes, saved lists, and account security data are access-controlled.'], ['Media, maps, fonts, and optional location', 'Uploaded review photos are stored with review visibility checks. Interactive maps use OpenStreetMap tiles (Leaflet), web typography uses Google Fonts, and Place images are stored in Cloudflare R2 and delivered through LENS. Uploaded review photos are subject to access and visibility checks. If you opt in to browser location access for nearby search, your device coordinates are used to find and sort nearby places and are not stored in your profile. If you use your device location when submitting a place, the resulting coordinates are stored as part of that place’s address information when the submission is approved.'], ['Data retention and deletion', 'We retain account data while your account remains active. Contact inquiries are retained for up to 24 months for support and safety auditing. You may delete your account at any time from Account settings, which removes personal account records and uploaded media while anonymizing published community reviews to preserve directory integrity.'], ['Your rights under Law No. 058/2021', 'You have the right to access, rectify, export, restrict processing of, object to, or request erasure of your personal data, and to lodge a complaint with Rwanda’s National Cyber Security Authority (NCSA) Data Protection and Privacy Office. Contact hellolens.place@gmail.com for any privacy request.']] },
  terms: { label: 'Terms', title: <>A few ground<br /><em>rules.</em></>, intro: 'These terms govern your access to and use of LENS, an independent place-discovery and community review platform operating from Kigali, Rwanda under the laws of the Republic of Rwanda.', sections: [['Using LENS', 'Public place listings, addresses, opening hours, and directions are provided to help people discover places and are not a guarantee of current availability, safety, suitability, or service quality. Always confirm essential details directly with the venue.'], ['Community contributions', 'Only share truthful, lawful, respectful experiences based on your own visit. Reviews are screened for minimum quality and moderated before publication under the Community Guidelines. Harassment, spam, fabricated content, impersonation, and exposing private personal data are prohibited.'], ['Independent platform', 'LENS is an independent public-review platform. Business ownership, employment, or affiliation does not grant review, rating, moderation, ranking, or reputation-management privileges. Legitimate criticism cannot be suppressed by a listed organization.'], ['Contact and governing law', 'These terms are governed by the laws of the Republic of Rwanda, with competent jurisdiction in Kigali. For legal, operator, or support inquiries, contact hellolens.place@gmail.com.']] },
  guidelines: { label: 'Community Guidelines', title: <>A community<br />with <em>care.</em></>, intro: 'LENS works best when experiences help people make informed decisions without diminishing the people or places being discussed. Submitted reviews are moderated before publication.', sections: [['Be honest about your experience', 'Share what you personally observed. Be clear about when you visited, and don’t present guesses as facts.'], ['Be specific and useful', 'Describe details that help someone know what to expect. Respect privacy and don’t publish personal contact details or identifying information about private individuals.'], ['Disagree without harm', 'Critical feedback is welcome. Harassment, threats, hate, discrimination, intimidation and deliberately misleading content are not.'], ['No conflicts or manipulation', 'Do not review on behalf of a place or manipulate community feedback. Ownership, employment or institutional affiliation never grants access to review controls, ranking privileges or moderation decisions.'], ['Reporting and moderation', 'Use the report control on a published review or contact hellolens.place@gmail.com if something seems unsafe, misleading or inappropriate. Authorized LENS moderators may publish, reject or remove content under these guidelines.']] },
  'review-policy': { label: 'Review Policy', title: <>Reviews with<br /><em>context.</em></>, intro: 'LENS reviews are first-hand accounts from community members, not paid endorsements or business-controlled testimonials.', sections: [['First-hand experience', 'Reviews should reflect the author’s genuine experience of a place. Be specific, fair and clear about what you personally observed. Do not impersonate others, buy or sell reviews, coordinate rating campaigns, or review a place where you have a material undisclosed conflict.'], ['New-place submissions', 'You may include a review draft when submitting a missing place. The listing is checked and approved independently; only then does the linked review enter the normal review-moderation queue. It remains private until it separately passes policy checks.'], ['Ratings calculation', 'A place’s displayed overall rating is the arithmetic mean of the overall ratings on currently published reviews only. Pending, rejected, hidden or deleted reviews do not contribute. The count and rating distribution reflect those published reviews; small samples are labelled as early community context. Category criteria are shown separately and do not silently change the overall score.'], ['Critical feedback is protected', 'A negative rating, critical opinion, disagreement, embarrassment or reputational impact is not a policy violation and is not sufficient grounds for removal. Businesses and institutions cannot delete reviews, control visibility, access private reviewer information or influence moderators.'], ['Edits and visibility', 'An author edit returns a published review to moderation. A moderator may hold content while checking a specific reported policy concern; removals require evidence of an actual Community Guidelines violation and a recorded reason.'], ['Photos and evidence', 'Only photographs relevant to the reviewed place and visit should be submitted. Images exposing private information, misrepresenting the place or violating rights may be hidden or removed under the same evidence-based rules.']] },
  'moderation-policy': { label: 'Moderation Policy', title: <>Fair rules,<br /><em>recorded decisions.</em></>, intro: 'Moderation safeguards the community; it is not a reputation-management service for listed organisations.', sections: [['Reports', 'Members can report suspicious or fake reviews, harassment, spam or advertising, exposed personal information, impersonation, irrelevant content, misleading photographs and other policy concerns. Include the specific content, reason and, where useful, a secure public evidence link. Reports are confidential to the reporter and authorized staff.'], ['Evidence-based review', 'Moderators examine the reported content and relevant context. A report alone does not establish a violation. Moderators may request more information, dismiss unsupported reports, publish compliant content, or remove content only when a specific published rule was violated. Negative criticism is protected.'], ['Decisions and measures', 'Moderation decisions record the responsible staff member, affected record, timestamp, policy basis and explanation. Depending on the evidence and severity, staff may issue a warning or a time-limited or permanent account restriction. Moderators cannot rewrite a review’s text or ratings.'], ['Response and accountability', 'The administration dashboard reports live queue totals and measured response times; targets are operational goals, not guaranteed outcomes. Moderation history and audit records are access-controlled and append-only. Affected members can appeal decisions through the LENS appeals process.']] },
  'listing-corrections': { label: 'Listing Correction Policy', title: <>Factual details,<br /><em>independently checked.</em></>, intro: 'Place information is maintained for public usefulness, not to give listed organisations control over community reviews.', sections: [['What may be corrected', 'Anyone may submit a factual correction to a place name, category, description, address, contact or operating details. Provide credible evidence where possible. New-place suggestions are checked for duplicates and reviewed before publication. A review draft may be submitted with a new place, but it stays private and enters its own moderation queue only after the listing is accepted.'], ['Review process', 'A LENS moderator or administrator checks a request and records an evidence-based decision. A request does not change public data until accepted. Accepted corrections may be applied to factual listing fields only.'], ['Independence safeguards', 'Business or institutional representatives receive no special moderation privileges. Listing access never permits changing ratings, deleting legitimate reviews, suppressing criticism, manipulating rankings, accessing private reviewer information or purchasing positive reviews. Paid placement does not improve organic ranking.']] },
  'appeals-policy': { label: 'Appeals Process', title: <>A decision can<br /><em>be reviewed.</em></>, intro: 'Members affected by a moderation action can ask LENS to reconsider it. An appeal is not an automatic reversal.', sections: [['Submit an appeal', 'Sign in and open Appeals. Select the eligible warning, restriction or review-removal decision, explain why it should be reconsidered, and include relevant evidence. Appeals should focus on the policy and facts, not disagreement with a reviewer’s opinion.'], ['Independent review', 'Where practical, an authorized moderator who did not make the original decision reviews the appeal. Staff consider the original evidence, applicable policy, new information and consistency with comparable decisions. Businesses and institutions cannot appeal on another person’s behalf.'], ['Possible outcomes', 'The appeal may be accepted, in which case eligible review content can be restored or an account restriction revoked, or rejected with an explanation. The decision and rationale are recorded in moderation history. Users may contact hellolens.place@gmail.com if an appeal form is unavailable.']] },
};

function PolicyPage({ type }) {
  const policy = policies[type];
  const [guideline, setGuideline] = useState(null);
  const [guidelineError, setGuidelineError] = useState('');
  useEffect(() => {
    if (type !== 'guidelines' || !supabase) return undefined;
    let active = true;
    supabase.from('community_guidelines').select('body,version,updated_at').eq('id', true).single()
      .then(({ data, error }) => {
        if (error) throw error;
        if (active) { setGuideline(data); setGuidelineError(''); }
      })
      .catch((error) => { if (active) setGuidelineError(error.message || 'Published community guidelines could not be loaded.'); });
    return () => { active = false; };
  }, [type]);
  return <Layout><div className="policy-page page-shell"><p className="eyebrow"><span className="eyebrow-line" /> LENS principles</p><h1>{policy.title}</h1><p className="policy-intro">{policy.intro}</p>
    {guidelineError && <p className="form-error" role="alert">The live guideline document could not be loaded: {guidelineError}</p>}
    <p className="last-updated">{guideline ? `Community Guidelines · Version ${guideline.version} · Updated ${new Date(guideline.updated_at).toLocaleDateString()}` : 'Effective · December 2026'}</p>
    {type === 'guidelines' && guideline
      ? <div className="policy-content">{guideline.body.split(/\n{2,}/).filter(Boolean).map((text, index) => <section key={`${guideline.version}-${index}`}><span className="policy-index">{String(index + 1).padStart(2, '0')}</span><div><p>{text}</p></div></section>)}</div>
      : <div className="policy-content">{policy.sections.map(([title, text], index) => <section key={title}><span className="policy-index">0{index + 1}</span><div><h2>{title}</h2><p>{text}</p></div></section>)}</div>}
    <p className="policy-contact">Have a question? <Link to="/help">Get in touch <ArrowRight size={14} /></Link></p></div></Layout>;
}

function NotFound() {
  return <Layout><div className="not-found page-shell"><p className="eyebrow">A wrong turn</p><h1>This place<br /><em>isn't on our map.</em></h1><p>The page you’re looking for may have moved, or it may not exist yet.</p><Link className="button button-dark" to="/explore">Explore places <ArrowRight size={16} /></Link></div></Layout>;
}

function SavedRoute() {
  const { configured } = useAuth();
  return configured ? <ProtectedRoute><SavedPlaces /></ProtectedRoute> : <SavedPlaces />;
}

function ContributionRoute({ children }) {
  const { configured } = useAuth();
  return configured
    ? <ProtectedRoute><Layout>{children}</Layout></ProtectedRoute>
    : <Layout>{children}</Layout>;
}

function PageMetadata() {
  const { pathname } = useLocation();
  const { places } = usePlaceData();
  useEffect(() => {
    const metadata = {
      '/': ['LENS — See. Review. Discover.', 'Discover places through real community experiences. Find the places that make a city feel like itself.'],
      '/explore': ['Explore places worth knowing | LENS', 'Search places, browse categories and discover community-reviewed places across Kigali.'],
      '/community': ['Community contributors | LENS', 'Meet LENS contributors sharing honest place reviews and curated collections.'],
      '/saved': ['Saved places | LENS', 'Keep the places you want to remember in one personal list.'],
      '/about': ['About LENS | Independent place discovery', 'LENS helps people discover places through honest experiences and independent community reviews.'],
      '/help': ['Help and contact | LENS', 'Contact LENS, report a concern or find answers about place discovery and reviews.'],
      '/sign-in': ['Sign in | LENS', 'Sign in to save places, share reviews, and manage your LENS account.'],
      '/sign-up': ['Create an account | LENS', 'Join LENS to save favorite places and share first-hand community experiences.'],
      '/forgot-password': ['Reset password | LENS', 'Request account recovery assistance for your LENS account.'],
      '/reset-password': ['Choose a new password | LENS', 'Securely update your LENS account password.'],
      '/privacy': ['Privacy policy | LENS', 'Read how LENS handles account information, contributions, and privacy under Rwanda Law No. 058/2021.'],
      '/terms': ['Terms of service | LENS', 'Review the terms for using LENS place discovery and community reviews.'],
      '/guidelines': ['Community guidelines | LENS', 'The community rules that make LENS reviews useful, fair and respectful.'],
      '/review-policy': ['Review policy | LENS', 'How LENS reviews are submitted, moderated and used to calculate public ratings.'],
      '/moderation-policy': ['Moderation policy | LENS', 'How reports, moderation decisions and appeals are handled at LENS.'],
      '/listing-corrections': ['Listing correction policy | LENS', 'How factual listing changes and new-place suggestions are reviewed independently.'],
      '/appeals-policy': ['Appeals process | LENS', 'How members can ask for an independent review of eligible moderation decisions.'],
    };
    const pathKey = pathname.replace(/\/+$/, '').toLowerCase() || '/';
    const placeSlug = pathKey.match(/^\/places\/([^/]+)$/)?.[1];
    const matchedPlace = placeSlug ? places.find((item) => item.slug === placeSlug || item.id === placeSlug) : null;
    const placeName = matchedPlace?.name || (placeSlug && (
      document.querySelector('.detail-top h1')?.textContent?.trim()
      || placeSlug.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')
    ));
    const profileHandle = pathKey.match(/^\/profile\/([^/]+)$/)?.[1];
    const isKnownRoute = Boolean(metadata[pathKey])
      || Boolean(placeSlug)
      || Boolean(profileHandle)
      || /^\/collections\/[^/]+$/.test(pathKey)
      || /^\/(admin|moderation|settings|account|notifications|contributions|appeals|saved|write-review|suggest-place|auth\/callback|profile)(\/|$)/.test(pathKey)
      || /^\/places\/[^/]+\/correct$/.test(pathKey);
    const isPrivate = !isKnownRoute
      || /^\/(admin|moderation|settings|account|notifications|contributions|appeals|saved|write-review|suggest-place|sign-in|sign-up|forgot-password|reset-password|auth\/callback)(\/|$)/.test(pathKey)
      || pathKey === '/profile'
      || /^\/places\/[^/]+\/correct$/.test(pathKey);

    let title;
    let description;
    if (matchedPlace || placeName) {
      title = `${placeName} — Place details | LENS`;
      description = matchedPlace?.description
        ? `${matchedPlace.description.slice(0, 145)}${matchedPlace.description.length > 145 ? '…' : ''}`
        : `Explore ${placeName}, read community experiences and plan a visit with LENS.`;
    } else if (profileHandle) {
      title = `@${profileHandle} — Contributor profile | LENS`;
      description = `View public places reviewed and collections shared by @${profileHandle} on LENS.`;
    } else if (metadata[pathKey]) {
      [title, description] = metadata[pathKey];
    } else if (!isKnownRoute) {
      title = 'Page not found | LENS';
      description = 'The requested page could not be found on LENS.';
    } else {
      title = 'LENS — See. Review. Discover.';
      description = 'Discover places through real community experiences.';
    }

    const origin = window.location.origin;
    const canonicalUrl = `${origin}${pathname}`;
    const ogImage = matchedPlace?.coverImageUrl
      ? (matchedPlace.coverImageUrl.startsWith('http') ? matchedPlace.coverImageUrl : `${origin}${matchedPlace.coverImageUrl}`)
      : `${origin}/assets/og-image.jpg`;

    document.title = title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', description);
    document.querySelector('meta[property="og:title"]')?.setAttribute('content', title);
    document.querySelector('meta[property="og:description"]')?.setAttribute('content', description);
    document.querySelector('meta[property="og:url"]')?.setAttribute('content', canonicalUrl);
    document.querySelector('meta[property="og:image"]')?.setAttribute('content', ogImage);
    document.querySelector('meta[name="twitter:title"]')?.setAttribute('content', title);
    document.querySelector('meta[name="twitter:description"]')?.setAttribute('content', description);
    document.querySelector('meta[name="twitter:image"]')?.setAttribute('content', ogImage);
    document.querySelector('link[rel="canonical"]')?.setAttribute('href', canonicalUrl);
    document.querySelector('meta[name="robots"]')?.setAttribute('content', isPrivate ? 'noindex,nofollow' : 'index,follow');

    const jsonLdId = 'lens-place-jsonld';
    document.getElementById(jsonLdId)?.remove();
    if (matchedPlace) {
      const schema = {
        '@context': 'https://schema.org',
        '@type': 'LocalBusiness',
        name: matchedPlace.name,
        description: matchedPlace.description,
        url: canonicalUrl,
        image: ogImage,
        ...(matchedPlace.address ? { address: { '@type': 'PostalAddress', streetAddress: matchedPlace.address, addressCountry: 'RW' } } : {}),
        ...(matchedPlace.phone ? { telephone: matchedPlace.phone } : {}),
        ...(matchedPlace.latitude != null && matchedPlace.longitude != null ? { geo: { '@type': 'GeoCoordinates', latitude: matchedPlace.latitude, longitude: matchedPlace.longitude } } : {}),
        ...(matchedPlace.reviewCount > 0 && matchedPlace.averageRating != null ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: matchedPlace.averageRating, reviewCount: matchedPlace.reviewCount } } : {}),
      };
      const script = document.createElement('script');
      script.type = 'application/ld+json';
      script.id = jsonLdId;
      script.textContent = JSON.stringify(schema);
      document.head.appendChild(script);
    }
    return () => {
      document.getElementById(jsonLdId)?.remove();
    };
  }, [pathname, places]);
  return null;
}

function App() {
  const location = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [location.pathname, location.search]);
  return <><PageMetadata /><Routes>
    <Route path="/" element={<Home />} />
    <Route path="/explore" element={<Explore />} />
    <Route path="/community" element={<Community />} />
    <Route path="/places/:id" element={<PlaceDetails />} />
    <Route path="/places/:id/correct" element={<ProtectedRoute><Layout><PlaceSubmissions mode="correction" /></Layout></ProtectedRoute>} />
    <Route path="/suggest-place" element={<ContributionRoute><PlaceSubmissions /></ContributionRoute>} />
    <Route path="/write-review" element={<ContributionRoute><Suspense fallback={<div className="page-shell"><p role="status">Loading review form…</p></div>}><WriteReview /></Suspense></ContributionRoute>} />
    <Route path="/saved" element={<SavedRoute />} />
    <Route path="/collections/:collectionId" element={<Layout><PublicCollectionPage /></Layout>} />
    <Route path="/profile" element={<ProtectedRoute><Layout><ContributorProfile /></Layout></ProtectedRoute>} />
    <Route path="/profile/:username" element={<Layout><ContributorProfile /></Layout>} />
    <Route path="/settings" element={<ProtectedRoute><Layout><AccountSettings /></Layout></ProtectedRoute>} />
    <Route path="/account" element={<ProtectedRoute><Layout><AccountManagement /></Layout></ProtectedRoute>} />
    <Route path="/notifications" element={<ProtectedRoute><Layout><NotificationsPage /></Layout></ProtectedRoute>} />
    <Route path="/contributions" element={<ProtectedRoute><Layout><ContributionHistory /></Layout></ProtectedRoute>} />
    <Route path="/staff" element={<ProtectedRoute roles={['staff', 'administrator', 'moderator']}><Layout><Suspense fallback={<div className="page-shell"><p role="status">Loading place tools…</p></div>}><StaffPlacesPage /></Suspense></Layout></ProtectedRoute>} />
    <Route path="/moderation" element={<ProtectedRoute roles={['moderator', 'administrator']}><Layout><Suspense fallback={<div className="page-shell"><p role="status">Loading moderation tools…</p></div>}><ModeratorDashboard /></Suspense></Layout></ProtectedRoute>} />
    <Route path="/admin" element={<ProtectedRoute roles={['administrator']}><Layout><Suspense fallback={<div className="page-shell"><p role="status">Loading administration tools…</p></div>}><AdminDashboard /></Suspense></Layout></ProtectedRoute>} />
    <Route path="/appeals" element={<ProtectedRoute><Layout><Suspense fallback={<div className="page-shell"><p role="status">Loading appeals…</p></div>}><AppealsPage /></Suspense></Layout></ProtectedRoute>} />
    <Route path="/about" element={<About />} />
    <Route path="/help" element={<Help />} />
    <Route path="/sign-in" element={<SignedInRedirect><RealAuthPage mode="sign-in" /></SignedInRedirect>} />
    <Route path="/sign-up" element={<SignedInRedirect><RealAuthPage mode="sign-up" /></SignedInRedirect>} />
    <Route path="/forgot-password" element={<ForgotPassword />} />
    <Route path="/reset-password" element={<ResetPassword />} />
    <Route path="/auth/callback" element={<AuthCallback />} />
    <Route path="/privacy" element={<PolicyPage type="privacy" />} />
    <Route path="/terms" element={<PolicyPage type="terms" />} />
    <Route path="/guidelines" element={<PolicyPage type="guidelines" />} />
    <Route path="/review-policy" element={<PolicyPage type="review-policy" />} />
    <Route path="/moderation-policy" element={<PolicyPage type="moderation-policy" />} />
    <Route path="/listing-corrections" element={<PolicyPage type="listing-corrections" />} />
    <Route path="/appeals-policy" element={<PolicyPage type="appeals-policy" />} />
    <Route path="*" element={<NotFound />} />
  </Routes></>;
}

export default App;

