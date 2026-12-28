import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { categories as previewCategories, imageUrl, isPreviewDataSource, places as previewPlaces } from '../data';
import { supabase } from '../lib/supabase';

const PlaceDataContext = createContext(null);
const categoryByName = new Map(previewCategories.map((category) => [category.name, category]));

function dedupeParts(parts) {
  const seen = new Set();
  return parts.filter(Boolean).filter((part) => {
    const key = String(part).trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function toPlace(row) {
  const category = Array.isArray(row.category) ? row.category[0] : row.category;
  const subcategory = Array.isArray(row.subcategory) ? row.subcategory[0] : row.subcategory;
  const address = Array.isArray(row.address) ? row.address[0] : row.address;
  const contacts = (row.contacts || []).filter((contact) => contact.is_public);
  const placePhoto = (row.photos || []).find((photo) => photo.is_cover) || (row.photos || [])[0];
  const phone = contacts.find((contact) => contact.kind === 'phone')?.value || '';
  const website = contacts.find((contact) => contact.kind === 'website')?.value || row.website_url || '';
  const localCategory = categoryByName.get(category?.name);
  const photoUrl = placePhoto?.source_url
    || (placePhoto?.object_path?.startsWith('/') ? placePhoto.object_path : '')
    || (placePhoto?.object_path ? supabase.storage.from('place-media').getPublicUrl(placePhoto.object_path).data.publicUrl : '');
  const coverImageUrl = row.cover_image_url || photoUrl;
  const addressParts = address
    ? dedupeParts([
      address.address_line1 || address.addressLine1,
      address.address_line2 || address.addressLine2,
      address.neighbourhood,
      address.locality,
      address.district,
      address.region,
      address.country_name || address.countryName || address.country_code || address.countryCode,
    ])
    : [];
  const locationParts = address
    ? dedupeParts([
      address.neighbourhood,
      address.locality,
      address.region,
      address.country_name || address.countryName || address.country_code || address.countryCode,
    ])
    : [];
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const allDayEveryday = Array.isArray(row.opening_hours)
    && row.opening_hours.length === 7
    && row.opening_hours.every((item) => item.all_day && !item.is_closed);
  const hours = row.opening_hours_verified_at && Array.isArray(row.opening_hours) && row.opening_hours.length
    ? (allDayEveryday
      ? 'Open 24 hours daily'
      : row.opening_hours.map((item) => {
        const day = weekdays[item.weekday] || '';
        if (item.is_closed) return `${day}: Closed`;
        if (item.all_day) return `${day}: 24h`;
        return `${day}: ${item.opens_at?.slice(0, 5) || ''}–${item.closes_at?.slice(0, 5) || ''}${item.closes_next_day ? ' (+1)' : ''}`;
      }).join(' · '))
    : '';
  const isPreviewRow = row.is_preview === true || isPreviewDataSource(row.data_source);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    categoryId: row.category_id,
    category: category?.name || 'Other places',
    subcategory: subcategory?.name || '',
    location: locationParts.join(', '),
    address: addressParts.join(', '),
    description: row.description || '',
    image: localCategory?.image || previewCategories[7].image,
    coverImageUrl,
    imageAlt: placePhoto?.alt_text || row.name,
    imageIsRepresentative: !coverImageUrl,
    tags: row.features || [],
    hours: isPreviewRow ? '' : hours,
    phone,
    website,
    latitude: address?.latitude ?? null,
    longitude: address?.longitude ?? null,
    averageRating: row.averageRating ?? null,
    reviewCount: Number(row.reviewCount || 0),
    ratingDistribution: {},
    priceLevel: row.price_level ?? null,
    features: row.features || [],
    operatingStatus: row.operating_status || 'unknown',
    verificationStatus: isPreviewRow ? 'unverified' : (row.verification_status || 'unverified'),
    dataSource: row.data_source || 'unverified',
    dataSourceUrl: row.data_source_url || '',
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    isPreview: isPreviewRow,
  };
}

export function placeImage(place, width = 900) {
  return place.coverImageUrl || imageUrl(place.image, width);
}

export function PlaceDataProvider({ children }) {
  const allowStaticPreview = !supabase && !import.meta.env.PROD;
  const [places, setPlaces] = useState(allowStaticPreview ? previewPlaces.map((place) => ({ ...place, verificationStatus: 'unverified', dataSource: 'preview', isPreview: true })) : []);
  const [categories, setCategories] = useState(allowStaticPreview ? previewCategories : []);
  const [subcategories, setSubcategories] = useState([]);
  const [loading, setLoading] = useState(Boolean(supabase));
  const [error, setError] = useState('');

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return undefined;
    }
    let active = true;
    let loadVersion = 0;
    const loadPlaces = async () => {
      const currentVersion = ++loadVersion;
      setLoading(true);
      try {
        const [categoryResult, placeResult] = await Promise.all([
          supabase.from('place_categories').select('id,parent_id,slug,name,icon_key,theme_key,sort_order').eq('is_active', true).order('sort_order'),
          supabase.from('places')
            .select('id,slug,name,description,website_url,data_source,data_source_url,created_at,updated_at,cover_image_url,price_level,features,operating_status,verification_status,opening_hours_verified_at,category_id,category:place_categories!places_category_id_fkey(id,name,slug,icon_key,theme_key),subcategory:place_categories!places_subcategory_id_fkey(name,slug),address:place_addresses!place_addresses_place_id_fkey(address_line1,address_line2,neighbourhood,locality,district,region,country_code,country_name,latitude,longitude),contacts:place_contacts!place_contacts_place_id_fkey(kind,value,is_public),opening_hours:place_opening_hours!place_opening_hours_place_id_fkey(weekday,is_closed,all_day,opens_at,closes_at,closes_next_day),photos:place_media!place_media_place_id_fkey(object_path,alt_text,source_url,is_cover)')
            .eq('status', 'published')
            .order('name'),
        ]);
        if (categoryResult.error) throw categoryResult.error;
        if (placeResult.error) throw placeResult.error;
        if (!active || currentVersion !== loadVersion) return;

        const normalizedCategories = categoryResult.data.filter((item) => !item.parent_id).map((item) => {
          const local = categoryByName.get(item.name);
          return { ...local, id: item.id, name: item.name, slug: item.slug, icon: item.icon_key || local?.icon || 'Ellipsis', color: item.theme_key || local?.color || 'blue' };
        });
        const activeRootIds = new Set(normalizedCategories.map((item) => item.id));
        setSubcategories(categoryResult.data.filter((item) => item.parent_id && activeRootIds.has(item.parent_id)).map((item) => ({
          id: item.id,
          parentId: item.parent_id,
          name: item.name,
          slug: item.slug,
        })));
        setCategories(normalizedCategories);
        setPlaces(placeResult.data.map(toPlace));
        setError('');
      } catch (loadError) {
        if (active && currentVersion === loadVersion) {
          setPlaces([]);
          setCategories([]);
          setSubcategories([]);
          setError(loadError.message || 'Published place data could not be loaded.');
        }
      } finally {
        if (active && currentVersion === loadVersion) setLoading(false);
      }
    };
    void loadPlaces();
    window.addEventListener('lens:places-updated', loadPlaces);
    const refreshInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadPlaces();
    }, 60000);
    return () => {
      active = false;
      window.clearInterval(refreshInterval);
      window.removeEventListener('lens:places-updated', loadPlaces);
    };
  }, []);

  const value = useMemo(() => {
    const hasPreviewPlaces = !supabase || places.some((place) => place.isPreview);
    return {
      places,
      categories,
      subcategories,
      loading,
      error,
      isPreview: !supabase,
      hasPreviewPlaces,
    };
  }, [places, categories, subcategories, loading, error]);
  return <PlaceDataContext.Provider value={value}>{children}</PlaceDataContext.Provider>;
}

export function usePlaceData() {
  const context = useContext(PlaceDataContext);
  if (!context) throw new Error('usePlaceData must be used within PlaceDataProvider.');
  return context;
}
