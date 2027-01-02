export function isPrivateLanOrigin(requestOrigin: string): boolean {
  try {
    const { protocol, hostname } = new URL(requestOrigin);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.local')
    ) {
      return true;
    }
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isTenantSiteOrigin(
  requestOrigin: string,
  siteRootDomain: string,
): boolean {
  const root = siteRootDomain.trim().toLowerCase();
  if (!root) return false;
  try {
    const { hostname } = new URL(requestOrigin);
    const host = hostname.toLowerCase();
    return host === root || host.endsWith(`.${root}`);
  } catch {
    return false;
  }
}

export function isOriginAllowed(
  requestOrigin: string | undefined,
  options?: {
    frontendDomain?: string;
    siteRootDomain?: string;
    isProd?: boolean;
    allowPrivateLan?: boolean;
  },
): boolean {
  if (!requestOrigin) return true;

  const frontendDomain =
    options?.frontendDomain ??
    process.env.FRONTEND_DOMAIN ??
    'http://localhost:3000';
  const siteRootDomain =
    options?.siteRootDomain ?? process.env.SITE_ROOT_DOMAIN ?? '';
  const isProd =
    options?.isProd ?? (process.env.NODE_ENV || '').trim() === 'production';
  const allowPrivateLan =
    options?.allowPrivateLan ??
    (!isProd || process.env.ALLOW_PRIVATE_LAN_CORS === 'true');

  const origins = frontendDomain
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin && origin !== '*');

  if (origins.includes(requestOrigin)) return true;
  if (isTenantSiteOrigin(requestOrigin, siteRootDomain)) return true;
  if (allowPrivateLan && isPrivateLanOrigin(requestOrigin)) return true;

  return false;
}

export function createCorsOriginCallback(options?: {
  frontendDomain?: string;
  siteRootDomain?: string;
  isProd?: boolean;
  allowPrivateLan?: boolean;
}) {
  return (
    requestOrigin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    if (isOriginAllowed(requestOrigin, options)) {
      callback(null, true);
    } else {
      callback(new Error(`Origin ${requestOrigin} not allowed by CORS`), false);
    }
  };
}
