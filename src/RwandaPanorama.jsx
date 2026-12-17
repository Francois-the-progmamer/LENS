import { imageUrl } from './data';

export default function RwandaPanorama({ className = '' }) {
  return (
    <div className={`rwanda-panorama ${className}`.trim()}>
      <img
        src={imageUrl('photo-1487958449943-2429e8be8625', 1400)}
        alt="Photograph of a contemporary city building."
      />
    </div>
  );
}
