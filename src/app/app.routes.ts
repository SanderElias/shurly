import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: '',
    title: 'ShURLy — Library',
    loadComponent: () =>
      import('./features/library/library/library').then((m) => m.Library),
  },
  {
    path: 'tags',
    title: 'ShURLy — Tags',
    loadComponent: () => import('./features/tags/tags/tags').then((m) => m.TagsPage),
  },
  {
    path: 'sync',
    title: 'ShURLy — P2P Sync & Sharing',
    loadComponent: () => import('./features/sync/sync/sync').then((m) => m.SyncPage),
  },
  {
    path: 'tools',
    title: 'ShURLy — Tools & Import',
    loadComponent: () => import('./features/tools/tools/tools').then((m) => m.Tools),
  },
  {
    path: 'about',
    title: 'ShURLy — About & Philosophy',
    loadComponent: () => import('./features/about/about/about').then((m) => m.About),
  },
  {
    path: 'share-target',
    title: 'ShURLy — Save Link',
    loadComponent: () =>
      import('./features/share-target/share-target/share-target').then((m) => m.ShareTarget),
  },
  {
    path: '**',
    redirectTo: '',
  },
];
