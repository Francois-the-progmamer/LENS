export default function RwandaPanorama({ className = '' }) {
  return (
    <div className={`rwanda-panorama ${className}`.trim()}>
      <img
        src="/assets/places/kigali-hero-panorama.jpg"
        alt="Golden hour panoramic view of Kigali skyline and rolling green hills in Rwanda."
        decoding="async"
      />
    </div>
  );
}
