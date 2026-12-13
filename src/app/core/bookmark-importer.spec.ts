import { extractSharedUrl, parseNetscapeBookmarksHtml } from './bookmark-importer';

describe('bookmark-importer', () => {
  it('parses Netscape bookmark HTML folders as tags and reads DD descriptions', () => {
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3>Bookmarks Bar</H3>
        <DL><p>
          <DT><H3>Frontend Dev</H3>
          <DL><p>
            <DT><A HREF="https://angular.dev" TAGS="signals,framework">Angular</A>
            <DD>Official Angular docs
            <DT><A HREF="javascript:alert(1)">Unsafe bookmarklet</A>
          </DL><p>
        </DL><p>
      </DL><p>`;

    const result = parseNetscapeBookmarksHtml(html);
    expect(result.length).toBe(1);
    expect(result[0]).toEqual({
      url: 'https://angular.dev/',
      title: 'Angular',
      description: 'Official Angular docs',
      tags: ['frontend-dev', 'signals', 'framework'],
    });
  });

  it('extracts URLs embedded in Android share text when url param is empty', () => {
    const extracted = extractSharedUrl('', 'Check out this guide https://open-props.style/ today!');
    expect(extracted.url).toBe('https://open-props.style/');
    expect(extracted.remainingText).toBe('Check out this guide  today!');
  });
});
