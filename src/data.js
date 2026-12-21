export const categories = [
  { name: 'Eat & drink', icon: 'Utensils', color: 'rose', image: '/assets/places/heaven-restaurant.jpg' },
  { name: 'Stay', icon: 'BedDouble', color: 'blue', image: '/assets/places/kigali-view-hotel.svg' },
  { name: 'Health', icon: 'HeartPulse', color: 'sage', image: '/assets/places/kigali-family-clinic.svg' },
  { name: 'Learn', icon: 'GraduationCap', color: 'amber', image: '/assets/places/kigali-tech-workshop.svg' },
  { name: 'Shop', icon: 'ShoppingBag', color: 'rose', image: '/assets/places/kimironko-market.jpg' },
  { name: 'Explore', icon: 'Compass', color: 'blue', image: '/assets/places/nyandungu-eco-park.jpg' },
  { name: 'Get around', icon: 'Bus', color: 'sage', image: '/assets/places/kigali-central-bus-terminal.svg' },
  { name: 'More places', icon: 'Ellipsis', color: 'amber', image: '/assets/places/kigali-community-library.svg' },
];

export const places = [
  {
    id: 'chez-inzo',
    name: 'Chez Inzo',
    category: 'Eat & drink',
    location: 'Kacyiru, Kigali, Rwanda',
    address: 'KG 7 Avenue, Kacyiru, Gasabo, Kigali, Rwanda',
    description: 'A relaxed Kigali garden cafe known for single-origin Rwandan pour-over coffee, light brunch plates, and calm shaded seating.',
    image: '/assets/places/chez-inzo.jpg',
    imageAlt: 'Shaded garden terrace with Rwandan pour-over coffee at Chez Inzo',
    tags: ['Outdoor seating', 'Wi-Fi', 'Specialty coffee'],
  },
  {
    id: 'nyandungu-eco-park',
    name: 'Nyandungu Eco Park',
    category: 'Explore',
    location: 'Nyandungu, Kigali, Rwanda',
    address: 'KG 35 Avenue, Nyandungu, Gasabo, Kigali, Rwanda',
    description: 'Restored urban wetland sanctuary with boardwalks, cycling paths, native botanical gardens, and birdwatching.',
    image: '/assets/places/nyandungu-eco-park.jpg',
    imageAlt: 'Timber boardwalk crossing calm wetland ponds at Nyandungu Eco Park',
    tags: ['Walking trails', 'Birdwatching', 'Nature'],
  },
  {
    id: 'kigali-community-library',
    name: 'Kigali Community Library',
    category: 'More places',
    location: 'Kacyiru, Kigali, Rwanda',
    address: 'KG 10 Avenue, Kacyiru, Gasabo, Kigali, Rwanda',
    description: 'Welcoming public reading hall and community learning space with books, quiet study tables, and regular cultural events.',
    image: '/assets/places/kigali-community-library.svg',
    imageAlt: 'Illustrated sunlit arches and bookshelves at Kigali Community Library',
    tags: ['Library', 'Learning', 'Community'],
  },
];

export const imageUrl = (id) => {
  if (!id) return '/assets/kigali-buildings.svg';
  if (typeof id === 'string' && (id.startsWith('/assets/') || id.startsWith('/uploads/') || /^https?:\/\//i.test(id))) {
    return id;
  }
  return '/assets/kigali-buildings.svg';
};

export const PREVIEW_DATA_SOURCES = new Set(['preview', 'preview_seed', 'launch_seed']);

export function isPreviewDataSource(dataSource) {
  return PREVIEW_DATA_SOURCES.has(String(dataSource || '').trim().toLowerCase());
}

