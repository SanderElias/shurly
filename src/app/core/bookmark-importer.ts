import {
  BookmarkDraft,
  normalizeTags,
  normalizeUrl,
  parseTagsInput,
} from './models/bookmark.model';

const IGNORED_FOLDER_NAMES = new Set([
  'bookmarks',
  'bookmarks bar',
  'bookmarks menu',
  'bookmarks toolbar',
  'other bookmarks',
  'mobile bookmarks',
  'favorites',
  'favorites bar',
  'imported',
]);

/**
 * Parses standard Netscape Bookmark HTML exports (Chrome, Firefox, Edge, Safari)
 * using the browser-native DOMParser. Folder hierarchies become tags automatically.
 */
export function parseNetscapeBookmarksHtml(html: string): BookmarkDraft[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const results: BookmarkDraft[] = [];
  const seenUrls = new Set<string>();

  const walk = (container: Element, folderTags: readonly string[]): void => {
    const children = Array.from(container.children);
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      const tagName = el.tagName.toUpperCase();

      if (tagName === 'DT') {
        const heading = el.querySelector(':scope > h3');
        const nestedList =
          el.querySelector(':scope > dl') ??
          (children[i + 1]?.tagName.toUpperCase() === 'DL' ? children[i + 1] : null);

        if (heading && nestedList) {
          const folderName = heading.textContent?.trim() ?? '';
          const nextTags =
            folderName && !IGNORED_FOLDER_NAMES.has(folderName.toLowerCase())
              ? [...folderTags, folderName]
              : folderTags;
          walk(nestedList, nextTags);
          continue;
        }

        const anchor = el.querySelector(':scope > a[href]');
        if (anchor) {
          const href = anchor.getAttribute('href') ?? '';
          const normalized = normalizeUrl(href);
          if (!normalized || seenUrls.has(normalized)) {
            continue;
          }
          seenUrls.add(normalized);

          const rawAttrTags = anchor.getAttribute('tags') ?? '';
          const attrTags = rawAttrTags ? parseTagsInput(rawAttrTags) : [];
          const tags = normalizeTags([...folderTags, ...attrTags]);

          let description = '';
          const nextEl = children[i + 1];
          if (nextEl && nextEl.tagName.toUpperCase() === 'DD') {
            description = nextEl.textContent?.trim() ?? '';
          }

          results.push({
            url: normalized,
            title: anchor.textContent?.trim() || normalized,
            description,
            tags,
          });
        }
      } else if (tagName === 'DL' || tagName === 'BODY' || tagName === 'DIV') {
        walk(el, folderTags);
      }
    }
  };

  if (doc.body) {
    walk(doc.body, []);
  }

  return results;
}

/**
 * Extracts a usable URL from Web Share Target query params.
 * Android apps often put the URL inside `text` rather than `url`.
 */
export function extractSharedUrl(
  urlParam: string,
  textParam: string,
): {
  url: string;
  remainingText: string;
} {
  const direct = normalizeUrl(urlParam);
  if (direct) {
    return { url: direct, remainingText: textParam.trim() };
  }

  const urlMatch = textParam.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/i);
  if (urlMatch) {
    const matched = normalizeUrl(urlMatch[0]);
    if (matched) {
      const remainingText = textParam.replace(urlMatch[0], '').trim();
      return { url: matched, remainingText };
    }
  }

  return { url: urlParam.trim(), remainingText: textParam.trim() };
}
