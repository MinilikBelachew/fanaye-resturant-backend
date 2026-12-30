import { BadRequestException } from '@nestjs/common';

export const HELP_VIDEO_CATEGORIES = [
  'OVERVIEW_REPORTS',
  'WAITER_FLOOR',
  'CASHIER_CUSTODY',
  'KITCHEN_BAR',
  'MENU_PRICING',
  'HR_SHIFTS',
  'INVENTORY_FLEET',
  'SETTINGS_WEB',
] as const;

export const ALLOWED_HELP_TARGET_ROLES = [
  'ALL',
  'OWNER_ADMIN',
  'MANAGER',
  'FNB_MANAGER',
  'SUPERVISOR',
  'WAITER',
  'CASHIER',
  'CHEF',
  'BUTCHER',
  'STATION_OPERATOR',
  'STORE_MANAGER',
  'PURCHASER',
  'RECEPTIONIST',
  'DISPATCHER',
  'DRIVER',
] as const;

const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

/**
 * Extracts an 11-character YouTube video ID from standard watch, short, embed, shorts, or raw ID inputs.
 */
export function extractYoutubeVideoId(input: string): string {
  const raw = String(input || '').trim();
  if (!raw) {
    throw new BadRequestException('YouTube URL or video ID is required.');
  }

  if (YOUTUBE_ID_RE.test(raw)) {
    return raw;
  }

  try {
    const parsed = new URL(
      raw.startsWith('http://') || raw.startsWith('https://')
        ? raw
        : `https://${raw}`,
    );
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

    if (host === 'youtu.be') {
      const candidate = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
      if (YOUTUBE_ID_RE.test(candidate)) return candidate;
    }

    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const vParam = parsed.searchParams.get('v')?.trim() ?? '';
      if (YOUTUBE_ID_RE.test(vParam)) return vParam;

      const segments = parsed.pathname.split('/').filter(Boolean);
      const markerIdx = segments.findIndex((s) =>
        ['embed', 'shorts', 'live', 'v'].includes(s),
      );
      if (markerIdx !== -1 && segments[markerIdx + 1]) {
        const candidate = segments[markerIdx + 1];
        if (YOUTUBE_ID_RE.test(candidate)) return candidate;
      }
    }
  } catch {
    // Fall through to regex extraction or error
  }

  const fallback = raw.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([a-zA-Z0-9_-]{11})/);
  if (fallback && YOUTUBE_ID_RE.test(fallback[1])) {
    return fallback[1];
  }

  throw new BadRequestException(
    'Could not recognize a valid 11-character YouTube video ID from the provided URL.',
  );
}

export function canonicalYoutubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function normalizeTargetRoles(roles: string[] | undefined): string[] {
  const cleaned = Array.from(
    new Set(
      (roles ?? [])
        .map((r) => String(r || '').trim().toUpperCase())
        .filter(Boolean),
    ),
  );
  if (cleaned.length === 0) {
    return ['OWNER_ADMIN', 'MANAGER'];
  }
  return cleaned;
}

export function canRoleViewHelpVideo(
  video: { isActive: boolean; targetRoles: string[] },
  roleCode: string,
): boolean {
  if (!video.isActive) return false;
  const normalizedRole = String(roleCode || '').trim().toUpperCase();
  if (!normalizedRole || normalizedRole === 'NONE') return false;
  if (normalizedRole === 'PLATFORM_SUPER_ADMIN') return true;
  if (video.targetRoles.includes('ALL')) return true;
  return video.targetRoles.includes(normalizedRole);
}
