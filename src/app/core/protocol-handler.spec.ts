import { parseShurlyProtocolUrl } from './protocol-handler';
import { extractInviteSecret } from './sync/relay-signaling';

describe('parseShurlyProtocolUrl', () => {
  it('parses full web+shurly://add URLs with tags, notes, and collections', () => {
    const parsed = parseShurlyProtocolUrl(
      'web+shurly://add?url=https%3A%2F%2Fangular.dev%2Foverview&title=Angular%20Docs&tags=angular,frontend&notes=Reference%20guide&collection=Work',
    );

    expect(parsed).toEqual({
      kind: 'add',
      url: 'https://angular.dev/overview',
      title: 'Angular Docs',
      description: 'Reference guide',
      tags: ['angular', 'frontend'],
      collectionNames: ['Work'],
    });
  });

  it('supports shorthand web+shurly://https://... links', () => {
    const parsed = parseShurlyProtocolUrl('web+shurly://https://open-props.style/#colors');
    expect(parsed).toEqual({
      kind: 'add',
      url: 'https://open-props.style/#colors',
      title: '',
      description: '',
      tags: [],
      collectionNames: [],
    });
  });

  it('parses web+shurly://sync invite links across hash, query, and path forms', () => {
    const secret = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

    expect(parseShurlyProtocolUrl(`web+shurly://sync#invite=${secret}`)).toEqual({
      kind: 'sync',
      secret,
    });
    expect(parseShurlyProtocolUrl(`web+shurly://sync?invite=${secret}`)).toEqual({
      kind: 'sync',
      secret,
    });
    expect(parseShurlyProtocolUrl(`web+shurly://sync/${secret}`)).toEqual({
      kind: 'sync',
      secret,
    });
  });

  it('returns null for non-shurly schemes or malformed sync links', () => {
    expect(parseShurlyProtocolUrl('https://angular.dev')).toBeNull();
    expect(parseShurlyProtocolUrl('web+shurly://sync#invite=short')).toBeNull();
  });
});

describe('extractInviteSecret', () => {
  const secret = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

  it('extracts invite secrets from any domain URL, hash fragment, or raw code', () => {
    expect(extractInviteSecret(secret)).toBe(secret);
    expect(extractInviteSecret(`#invite=${secret}`)).toBe(secret);
    expect(extractInviteSecret(`http://localhost:4200/sync#invite=${secret}`)).toBe(secret);
    expect(extractInviteSecret(`https://shurly.selias.dev/sync#invite=${secret}`)).toBe(secret);
    expect(extractInviteSecret(`web+shurly://sync?invite=${secret}`)).toBe(secret);
    expect(extractInviteSecret('not-a-valid-invite')).toBeNull();
  });
});
