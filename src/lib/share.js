function isNonPublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.test') || host.endsWith('.example') || host.endsWith('.invalid')) return true;
  if (host.includes(':') && (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:'))) return true;

  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [first, second] = octets;
  return first === 0 || first === 10 || first === 127
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 100 && second >= 64 && second <= 127);
}

export function getReviewShareUrl({
  pathname,
  reviewId,
  siteUrl = import.meta.env?.VITE_PUBLIC_SITE_URL,
  currentOrigin = typeof window === 'undefined' ? '' : window.location.origin,
}) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/places/') || !reviewId) return null;
  const candidate = siteUrl?.trim() || currentOrigin;
  if (!candidate) return null;

  try {
    const origin = new URL(candidate);
    if (origin.protocol !== 'https:' || isNonPublicHost(origin.hostname)) return null;
    const reviewUrl = new URL(pathname, origin.origin);
    reviewUrl.hash = `review-${encodeURIComponent(reviewId)}`;
    return reviewUrl.toString();
  } catch {
    return null;
  }
}

export function getSocialShareUrl(platform, { text, url }) {
  if (platform === 'whatsapp') {
    return `https://wa.me/?text=${encodeURIComponent(`${text}\n${url}`)}`;
  }
  if (platform === 'telegram') {
    return `https://t.me/share/url?${new URLSearchParams({ url, text })}`;
  }
  if (platform === 'x') {
    return `https://twitter.com/intent/tweet?${new URLSearchParams({ text, url })}`;
  }
  throw new Error(`Unsupported share destination: ${platform}`);
}

export async function copyShareLink(url) {
  let clipboardError = null;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(url);
      return;
    } catch (error) {
      clipboardError = error;
    }
  }

  if (typeof document !== 'undefined' && document.execCommand) {
    const field = document.createElement('textarea');
    field.value = url;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } finally {
      field.remove();
    }
    if (copied) return;
  }

  if (clipboardError) {
    throw new Error('Clipboard access was denied. Select and copy the review link shown in the share menu.');
  }
  throw new Error('Copying is unavailable. Select and copy the review link shown in the share menu.');
}

export async function shareLink({ title, text, url }) {
  if (typeof navigator !== 'undefined' && navigator.share) {
    try {
      await navigator.share({ title, text, url });
      return 'shared';
    } catch (error) {
      if (error?.name === 'AbortError') return 'cancelled';
      throw error;
    }
  }
  await copyShareLink(url);
  return 'copied';
}
