import { Link } from 'react-router-dom';

export default function Brand({ className = 'brand', variant = 'default' }) {
  const logo = variant === 'light' ? '/assets/lens-logo-light.svg' : '/assets/lens-logo.svg';

  return (
    <Link to="/" className={className} aria-label="LENS home">
      <img src={logo} alt="LENS" />
    </Link>
  );
}
