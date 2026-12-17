export const categories = [
  { name: 'Eat & drink', icon: 'Utensils', color: 'rose', image: 'photo-1517248135467-4c7edcad34c4' },
  { name: 'Stay', icon: 'BedDouble', color: 'blue', image: 'photo-1600607687939-ce8a6c25118c' },
  { name: 'Health', icon: 'HeartPulse', color: 'sage', image: 'photo-1486406146926-c627a92ad1ab' },
  { name: 'Learn', icon: 'GraduationCap', color: 'amber', image: 'photo-1562774053-701939374585' },
  { name: 'Shop', icon: 'ShoppingBag', color: 'rose', image: 'photo-1441986300917-64674bd600d8' },
  { name: 'Explore', icon: 'Compass', color: 'blue', image: 'photo-1511818966892-d7d671e672a2' },
  { name: 'Get around', icon: 'Bus', color: 'sage', image: 'photo-1511818966892-d7d671e672a2' },
  { name: 'More places', icon: 'Ellipsis', color: 'amber', image: 'photo-1497366754035-f200968a6e72' },
];

export const places = [
  {
    id: 'question-coffee',
    name: 'Question Coffee',
    category: 'Eat & drink',
    location: 'Development sample',
    address: '',
    description: 'A coffee shop with a story rooted in Rwanda’s women coffee farmers. Come for a thoughtful cup, stay for the calm courtyard.',
    image: 'photo-1445116572660-236099ec97a0',
    imageAlt: 'Representative photograph of a cafe interior; not a verified photo of Question Coffee',
    tags: ['Coffee', 'Brunch', 'Local favorite'],
  },
  {
    id: 'nyandungu-eco-park',
    name: 'Nyandungu Eco-Park',
    category: 'Explore',
    location: 'Development sample',
    address: '',
    description: 'Wetlands, walking trails and restored green space on the edge of the city. A gentler way to spend an afternoon outdoors.',
    image: 'photo-1472396961693-142e6e269027',
    imageAlt: 'Representative photograph of a green natural landscape; not a verified photo of Nyandungu Eco-Park',
    tags: ['Outdoors', 'Walking', 'Nature'],
  },
  {
    id: 'kigali-public-library',
    name: 'Kigali Public Library',
    category: 'Learn',
    location: 'Development sample',
    address: '',
    description: 'A welcoming place to read, learn and work, with collections and spaces for people of all ages.',
    image: 'photo-1507842217343-583bb7270b66',
    imageAlt: 'Representative photograph of a public library; not a verified photo of Kigali Public Library',
    tags: ['Library', 'Learning', 'Community'],
  },
];

export const imageUrl = (id, width = 900) =>
  typeof id === 'string' && id.startsWith('/assets/')
    ? id
    : `https://images.unsplash.com/${id}?auto=format&fit=crop&w=${width}&q=85`;
