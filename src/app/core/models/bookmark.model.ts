export interface UsageEvent {
  readonly id: string;
  readonly bookmarkId: string;
  readonly deviceId: string;
  readonly usedAt: number;
}

export interface BookmarkFieldTimestamps {
  readonly url?: number;
  readonly title?: number;
  readonly description?: number;
  readonly descriptionPrevHash?: string;
  readonly imageUrl?: number;
  readonly iconUrl?: number;
}

export interface Bookmark {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly description: string;
  readonly imageUrl?: string;
  readonly iconUrl?: string;
  readonly tagIds: readonly string[];
  readonly removedTagIds: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
  readonly usage: Readonly<Record<string, number>>;
  readonly createdBy?: string;
  readonly fieldUpdatedAt?: BookmarkFieldTimestamps;
  readonly tagUpdatedAt?: Readonly<Record<string, number>>;
}

export interface BookmarkDraft {
  readonly url: string;
  readonly title: string;
  readonly description: string;
  readonly imageUrl?: string;
  readonly iconUrl?: string;
  /** Human-typed tag labels (resolved to existing Tag IDs or auto-created as Tags). */
  readonly tags: readonly string[];
  /** Human-typed collection labels (resolved to existing Collections or auto-created with isCollection=true). */
  readonly collections?: readonly string[];
  /** Explicit Tag/Collection IDs toggled directly. */
  readonly collectionIds?: readonly string[];
}

export interface HumanReadableUrl {
  readonly host: string;
  readonly path: string;
  readonly full: string;
  readonly isPunycode: boolean;
}

export interface UsageSummary {
  readonly byMe: number;
  readonly byOthers: number;
  readonly total: number;
}

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-_./]/g, '');
}

export function normalizeTags(tags: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const tag of tags) {
    const normalized = normalizeTag(tag);
    if (normalized.length > 0) {
      unique.add(normalized);
    }
  }
  return Array.from(unique);
}

export function parseTagsInput(raw: string): string[] {
  return normalizeTags(raw.split(/[,;\n]+/));
}

export function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function extractHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * Formats a URL for human inspection in sync review screens:
 * separates and highlights the real hostname, decodes readable path/query text,
 * and flags Punycode (xn--) domains to expose lookalike spoofing.
 */
export function formatHumanReadableUrl(rawUrl: string): HumanReadableUrl {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname;
    const isPunycode = host.split('.').some((label) => label.toLowerCase().startsWith('xn--'));
    const rawRest = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`;
    let decodedRest = rawRest;
    try {
      decodedRest = decodeURIComponent(rawRest);
    } catch {
      decodedRest = rawRest;
    }
    const cleanHost = host.replace(/^www\./, '');
    return {
      host: cleanHost,
      path: decodedRest,
      full: `${cleanHost}${decodedRest}`,
      isPunycode,
    };
  } catch {
    return {
      host: rawUrl,
      path: '',
      full: rawUrl,
      isPunycode: false,
    };
  }
}

const OPAQUE_SEGMENT_RE =
  /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[A-Za-z0-9_-]{8,})$/;

function isHumanSlugSegment(segment: string): boolean {
  if (segment.length < 3) {
    return false;
  }
  const hasWordSeparators = /[-_]/.test(segment);
  if (hasWordSeparators) {
    const words = segment.split(/[-_]+/).filter(Boolean);
    const letterWords = words.filter((w) => /[a-zA-Z]{2,}/.test(w));
    return letterWords.length >= 1 && !/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(segment);
  }
  if (/[0-9]/.test(segment)) {
    return false;
  }
  if (/^[a-z]+$/.test(segment) || /^[A-Z][a-z]+$/.test(segment)) {
    return segment.length >= 3 && segment.length <= 40;
  }
  return !OPAQUE_SEGMENT_RE.test(segment);
}

/**
 * Derives a clean, human-readable fallback title from a URL when no explicit
 * or fetched page title is available (e.g. "Angular signal forms — angular.dev").
 */
export function deriveTitleFromUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }

  const host = parsed.hostname.replace(/^www\./, '');
  const rawSegments = parsed.pathname.split('/').filter(Boolean);

  for (let i = rawSegments.length - 1; i >= 0; i--) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegments[i]);
    } catch {
      decoded = rawSegments[i];
    }

    const stripped = decoded.replace(/\.(?:html?|php|aspx?|jsp|md|txt)$/i, '').trim();

    if (!stripped || stripped.toLowerCase() === 'index') {
      continue;
    }

    if (isHumanSlugSegment(stripped)) {
      const words = stripped.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
      const readable = words.charAt(0).toUpperCase() + words.slice(1);
      return `${readable} — ${host}`;
    }
  }

  return host;
}

export function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function getUsageSummary(
  bookmark: Bookmark,
  personalDevices: string | ReadonlySet<string>,
  eventCountsByDevice?: ReadonlyMap<string, number>,
): UsageSummary {
  const isPersonal = (peerId: string): boolean =>
    typeof personalDevices === 'string' ? peerId === personalDevices : personalDevices.has(peerId);

  const personalTotals = new Map<string, number>();
  const otherTotals = new Map<string, number>();

  const record = (peerId: string, count: number): void => {
    if (!Number.isFinite(count) || count <= 0) {
      return;
    }
    const target = isPersonal(peerId) ? personalTotals : otherTotals;
    target.set(peerId, Math.max(target.get(peerId) ?? 0, count));
  };

  for (const [peerId, count] of Object.entries(bookmark.usage)) {
    record(peerId, count);
  }

  if (eventCountsByDevice) {
    for (const [peerId, count] of eventCountsByDevice.entries()) {
      record(peerId, count);
    }
  }

  let byMe = 0;
  for (const count of personalTotals.values()) {
    byMe += count;
  }
  let byOthers = 0;
  for (const count of otherTotals.values()) {
    byOthers += count;
  }

  return { byMe, byOthers, total: byMe + byOthers };
}
