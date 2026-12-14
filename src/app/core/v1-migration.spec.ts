import { LegacyV1Bookmark, LegacyV1Collection, migrateV1Data } from './v1-migration';

describe('migrateV1Data', () => {
  it('migrates v1 string-tagged bookmarks and tag-matched collections into v2 unified tags', () => {
    const v1Collections: LegacyV1Collection[] = [
      {
        id: 'col-fe',
        name: 'Frontend',
        description: 'Web dev links',
        tags: ['angular', 'css'],
        createdAt: 1000,
        updatedAt: 1000,
        deletedAt: null,
      },
    ];

    const v1Bookmarks: LegacyV1Bookmark[] = [
      {
        id: 'bm-1',
        url: 'https://angular.dev/',
        title: 'Angular',
        description: 'Docs',
        tags: ['angular', 'docs'],
        createdAt: 1100,
        updatedAt: 1200,
        deletedAt: null,
        usage: { 'dev-a': 3 },
      },
      {
        id: 'bm-2',
        url: 'https://bank.example/',
        title: 'Bank',
        description: '',
        tags: ['personal'],
        createdAt: 1300,
        updatedAt: 1300,
        deletedAt: null,
        usage: {},
      },
    ];

    const result = migrateV1Data(v1Bookmarks, v1Collections);

    expect(result.migratedCollectionCount).toBe(1);
    expect(result.migratedBookmarkCount).toBe(2);

    const colTag = result.tags.find((t) => t.id === 'col-fe');
    expect(colTag).toMatchObject({
      id: 'col-fe',
      label: 'Frontend',
      description: 'Web dev links',
      isCollection: true,
    });

    const angularTag = result.tags.find((t) => !t.isCollection && t.label === 'angular');
    const docsTag = result.tags.find((t) => !t.isCollection && t.label === 'docs');
    const personalTag = result.tags.find((t) => !t.isCollection && t.label === 'personal');
    expect(angularTag).toBeTruthy();
    expect(docsTag).toBeTruthy();
    expect(personalTag).toBeTruthy();

    // bm-1 matched Frontend via 'angular', so it gets angular, docs, AND col-fe!
    const bm1 = result.bookmarks.find((b) => b.id === 'bm-1')!;
    expect(bm1.tagIds).toEqual(expect.arrayContaining([angularTag!.id, docsTag!.id, 'col-fe']));
    expect(bm1.removedTagIds).toEqual([]);
    expect(bm1.usage).toEqual({ 'dev-a': 3 });
    expect('tags' in bm1).toBe(false);

    // bm-2 did NOT match Frontend, so it only gets personal.
    const bm2 = result.bookmarks.find((b) => b.id === 'bm-2')!;
    expect(bm2.tagIds).toEqual([personalTag!.id]);
  });

  it('is idempotent and leaves already-migrated v2 records untouched', () => {
    const first = migrateV1Data(
      [
        {
          id: 'bm-1',
          url: 'https://open-props.style/',
          title: 'Open Props',
          tags: ['css'],
          createdAt: 1000,
          updatedAt: 1000,
          deletedAt: null,
        },
      ],
      [],
    );

    const second = migrateV1Data(first.bookmarks, [], first.tags);
    expect(second.migratedBookmarkCount).toBe(0);
    expect(second.migratedCollectionCount).toBe(0);
    expect(second.bookmarks).toEqual(first.bookmarks);
    expect(second.tags).toEqual(first.tags);
  });
});
