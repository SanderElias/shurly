import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

interface PriorArtEntry {
  readonly name: string;
  readonly era: string;
  readonly lesson: string;
  readonly takeaway: string;
}

interface DesignPrinciple {
  readonly title: string;
  readonly summary: string;
}

@Component({
  imports: [RouterLink],
  selector: 'app-about',
  styleUrl: './about.css',
  templateUrl: './about.html',
})
export class About {
  protected readonly priorArt: readonly PriorArtEntry[] = [
    {
      name: 'del.icio.us',
      era: '2003',
      lesson:
        'Popularized flat tags (folksonomies) over rigid folder trees and proved how effortless shared tag feeds could make link discovery.',
      takeaway:
        'Also showed the fragility of hosted social tools: acquisitions, pivots, and shutdowns can erase years of curated links.',
    },
    {
      name: 'Pinboard',
      era: '2009',
      lesson:
        'Championed speed, plain web ergonomics, bookmarklets, and portable exports over ad-driven bloat.',
      takeaway:
        'Reinforced that bookmarking should stay fast, focused, and easy to leave with all your data intact.',
    },
    {
      name: 'Pocket, Raindrop.io & Are.na',
      era: '2010s',
      lesson:
        'Demonstrated the value of mobile share sheets, notes, and collaborative collections curated with other people.',
      takeaway:
        'Still rely on central accounts and proprietary servers—and even beloved hosted services can sunset unexpectedly.',
    },
    {
      name: 'Linkding, Wallabag & Karakeep',
      era: 'Self-hosted',
      lesson:
        'Returned full ownership and privacy to individuals through open-source, self-hosted bookmark archives.',
      takeaway:
        'Great for control, but require provisioning, securing, and maintaining a backend server and database.',
    },
  ];

  protected readonly principles: readonly DesignPrinciple[] = [
    {
      title: 'Browser-first & local-first',
      summary:
        'Your collection lives in IndexedDB directly on your device and hydrates into memory for instant search and offline access. No account, no mandatory backend, and no cloud shutdown can take your links away.',
    },
    {
      title: 'Tags first, Collections as living groups',
      summary:
        'Keeping del.icio.us’s best idea, links are never trapped in a single folder. A Collection is simply a named group of tags matching any bookmark carrying at least one of those tags—without silently rewriting your tags.',
    },
    {
      title: 'Direct P2P sharing with strict privacy isolation',
      summary:
        'ShURLy is designed around peer-to-peer sync so you can keep your own devices in sync and share read-only or collaborative collections directly—without exposing the rest of your private library to anyone else.',
    },
    {
      title: 'Web standards & minimal dependencies',
      summary:
        'Built on Angular, Open Props, and native browser APIs (IndexedDB, DOMParser, Web App Manifest Share Target, and WebRTC). Fewer moving parts means a smaller, faster, longer-lived tool.',
    },
  ];
}
