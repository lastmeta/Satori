// index.html's head: what a chat shows for the app's link (a picture, a title, one sentence), the sentence the same
// one Setup's card opens on. No og:url or canonical: a chat app would rewrite an invite link to it and drop ?ref=.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { WHAT_IS } from './ui/format.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const meta = Object.fromEntries([...html.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]*)"/g)].map((m) => [m[1], m[2]]));

test("the link's descriptions start with what Satori is", () => {
  expect(WHAT_IS).toBeTruthy();
  for (const k of ['description', 'og:description', 'twitter:description']) expect(meta[k]?.startsWith(WHAT_IS), k).toBe(true);
});

test("the link's picture is there, 1200x630 and under 300 KB", () => {
  expect(meta['og:image']).toBe('https://app.satorinet.io/og.png');
  expect(meta['twitter:image']).toBe(meta['og:image']);
  expect(meta['twitter:card']).toBe('summary_large_image');
  const png = readFileSync(new URL(`../public${new URL(meta['og:image']).pathname}`, import.meta.url));
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]); // the PNG header's width and height
  expect([meta['og:image:width'], meta['og:image:height']]).toEqual(['1200', '630']);
  expect(png.length).toBeLessThan(300_000);
});

test('no og:url and no canonical link, so ?ref= stays in a shared link', () => {
  expect(html).not.toMatch(/<meta[^>]*og:url|<link[^>]*rel=["']?canonical/i); // the tags: the comment names them
});
