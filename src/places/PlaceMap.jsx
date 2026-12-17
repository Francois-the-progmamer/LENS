import { Link } from 'react-router-dom';
import { MapContainer, Marker, Popup, TileLayer } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import { ArrowRight } from 'lucide-react';

export default function PlaceMap({ places, center, zoom }) {
  return (
    <MapContainer center={center} zoom={zoom} scrollWheelZoom={false}>
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
      />
      {places.map((place) => (
        <Marker key={place.id} position={[place.latitude, place.longitude]}>
          <Popup>
            <div className="map-popup">
              <b>{place.name}</b>
              <span>{[place.category, place.location].filter(Boolean).join(' · ')}</span>
              <Link to={`/places/${place.slug || place.id}`}>View place <ArrowRight size={13} /></Link>
            </div>
          </Popup>
        </Marker>
      ))}
    </MapContainer>
  );
}
