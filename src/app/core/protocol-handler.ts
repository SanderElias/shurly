import { extractSharedUrl } from './bookmark-importer';
import { normalizeUrl } from './models/bookmark.model';
import { parseTagLabelsInput } from './models/tag.model';
import { extractInviteSecret } from './sync/relay-signaling';

export const SHURLY_PROTOCOL_SCHEME = 'web+shurly';

export type ParsedShurlyProtocol =
  | {
      readonly kind: 'add';
      readonly url: string;
      readonly title: string;
      readonly description: string;
      readonly tags: readonly string[];
      readonly collectionNames: readonly string[];
    }
  | {
      readonly kind: 'sync';
      readonly secret: string;
    };

/**
 * Parses `web+shurly://` protocol URLs passed to `/share-target?protocol=%s`.
 *
 * Supported forms:
 * - `web+shurly://add?url=https://example.com&title=Example&tags=dev,tools&notes=...&collection=Work`
 * - `web+shurly://https://example.com` (shorthand)
 * - `web+shurly://sync#invite=<secret>` / `web+shurly://sync?invite=<secret>` / `web+shurly://sync/<secret>`
 */
export function parseShurlyProtocolUrl(raw: string): ParsedShurlyProtocol | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^web\+shurly:/i.test(trimmed)) {
    return null;
  }

  const remainder = trimmed.replace(/^web\+shurly:\/*/i, '').trim();
  if (!remainder) {
    return null;
  }

  // Shorthand: web+shurly://https://example.com/path
  if (/^https?:\/\//i.test(remainder)) {
    const normalized = normalizeUrl(remainder);
    return normalized
      ? {
          kind: 'add',
          url: normalized,
          title: '',
          description: '',
          tags: [],
          collectionNames: [],
        }
      : null;
  }

  // Parse as pseudo-URL so query params and hash fragments work uniformly.
  let parsed: URL;
  try {
    parsed = new URL(`https://shurly.local/${remainder}`);
  } catch {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  const action = (segments[0] ?? '').toLowerCase();

  if (action === 'sync') {
    const secret =
      extractInviteSecret(parsed.hash) ??
      extractInviteSecret(parsed.searchParams.get('invite') ?? '') ??
      extractInviteSecret(parsed.searchParams.get('code') ?? '') ??
      extractInviteSecret(segments[1] ?? '');

    return secret ? { kind: 'sync', secret } : null;
  }

  if (action === 'add' || action === 'save' || action === '') {
    const rawUrl = (parsed.searchParams.get('url') ?? parsed.searchParams.get('u') ?? '').trim();
    const rawTitle = (
      parsed.searchParams.get('title') ??
      parsed.searchParams.get('t') ??
      ''
    ).trim();
    const rawNotes = (
      parsed.searchParams.get('notes') ??
      parsed.searchParams.get('description') ??
      parsed.searchParams.get('text') ??
      ''
    ).trim();
    const rawTags = parsed.searchParams.get('tags') ?? '';
    const rawCollections =
      parsed.searchParams.get('collections') ?? parsed.searchParams.get('collection') ?? '';

    const { url } = extractSharedUrl(rawUrl, rawNotes);
    return {
      kind: 'add',
      url,
      title: rawTitle,
      description: rawUrl ? rawNotes : '',
      tags: parseTagLabelsInput(rawTags),
      collectionNames: parseTagLabelsInput(rawCollections),
    };
  }

  return null;
}
