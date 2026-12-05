import type { Channel, SeriesItem, VodItem } from '../types';
import { compactLead, compactTitle, matchScore, queryWords } from './searchMatch';
import { createCheckpoint, throwIfAborted, yieldToUI } from '../utils/cooperative';

export type SearchHit =
  | { kind: 'channel'; item: Channel }
  | { kind: 'movie'; item: VodItem }
  | { kind: 'series'; item: SeriesItem };

export interface SearchCatalog {
  channels: Channel[];
  movies: Record<string, VodItem[]>;
  series: Record<string, SeriesItem[]>;
}

export type SearchScope = 'all' | SearchHit['kind'];

interface Title { compact: string; lead?: string }
// Keyed by the title text, not the item object: a catalog refresh builds new objects with the same
// names, and must not make the next search redo every title. Bounded so playlist switches can't grow it.
const titles = new Map<string, Title>();
const MAX_TITLES = 400_000;
function titleFor(name: string): Title {
  let title = titles.get(name);
  if (!title) {
    if (titles.size >= MAX_TITLES) titles.clear();
    title = { compact: compactTitle(name), lead: compactLead(name) };
    titles.set(name, title);
  }
  return title;
}

/** Normalize a freshly loaded catalog's titles in the background, so the first search is fast. */
export async function warmSearchTitles(items: readonly { name: string }[], signal?: AbortSignal): Promise<void> {
  const checkpoint = createCheckpoint(signal, SLICE_MS);
  for (let i = 0; i < items.length; i++) {
    titleFor(items[i].name);
    if ((i & 255) === 0) {
      const pause = checkpoint();
      if (pause) await pause;
    }
  }
}

interface Ranked { hit: SearchHit; length: number; order: number }

/** Keep the `limit` shortest titles, ties in catalog order (in place; also returns the bucket). */
function closest(bucket: Ranked[], limit: number): Ranked[] {
  bucket.sort((a, b) => a.length - b.length || a.order - b.order);
  if (bucket.length > limit) bucket.length = limit;
  return bucket;
}

const clock = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
// React Native timers (Android/Fire TV, iOS) only fire on the next display frame (~16.7 ms), so every
// yield costs up to a frame. Longer slices there keep most of each frame for work while input still
// runs every frame; browsers resume immediately and keep short slices.
const NATIVE = typeof navigator !== 'undefined' && navigator.product === 'ReactNative';
const SLICE_MS = NATIVE ? 12 : 4;

/** Search outside React render in short, cancellable slices, keeping only bounded result buckets. */
export async function searchCatalog(query: string, catalog: SearchCatalog, signal?: AbortSignal, scope: SearchScope = 'all'): Promise<SearchHit[]> {
  throwIfAborted(signal);
  const words = queryWords(query.trim());
  if (query.trim().length < 2 || !words.length) return [];
  // Always give the input/remote and React a turn before touching a large library.
  await yieldToUI(signal);
  let sliceStart = clock();
  let scanned = 0;
  const kinds: SearchHit['kind'][] = ['channel', 'movie', 'series'];
  const ranked: { hit: SearchHit; score: number; kind: number }[] = [];
  for (let kind = 0; kind < kinds.length; kind++) {
    if (scope !== 'all' && scope !== kinds[kind]) continue;
    const limit = kind === 0 ? 150 : 120;
    // Per score, the closest matches: a shorter title is nearer to the query ("Star Wars" before
    // "Star Wars: The Clone Wars"). Not simply the first ones in category order, which on a large
    // provider would drop the wanted title behind hundreds of earlier partial matches.
    const buckets: Ranked[][] = [[], [], [], []];
    const ids = new Set<string>();
    const unique = new Set<string>();
    const lists = kind === 0 ? [catalog.channels] : Object.values(kind === 1 ? catalog.movies : catalog.series);
    for (const list of lists) {
      for (const item of list) {
        // Check the clock in batches so the scheduler itself stays inexpensive.
        if ((++scanned & 63) === 0) {
          throwIfAborted(signal);
          if (clock() - sliceStart >= SLICE_MS) {
            await yieldToUI(signal);
            sliceStart = clock();
          }
        }
        if (ids.has(item.id)) continue;
        ids.add(item.id);
        const title = titleFor(item.name);
        const score = matchScore(words, title.compact, title.lead);
        if (!score) continue;
        // Tagged copies ("EN - Dune", "DE - Dune") are different language versions: keep both.
        const dup = title.compact +(kind === 0 ? '' : ':' + (('year' in item && item.year) || ''));
        if (unique.has(dup)) continue;
        unique.add(dup);
        const bucket = buckets[score];
        bucket.push({ hit: { kind: kinds[kind], item } as SearchHit, length: (title.lead ?? title.compact).length, order: bucket.length });
        if (bucket.length >= limit * 2) closest(bucket, limit);
      }
    }
    let added = 0;
    for (let score = 3; score > 0 && added < limit; score--) {
      for (const { hit } of closest(buckets[score], limit)) {
        if (added++ >= limit) break;
        ranked.push({ hit, score, kind });
      }
    }
  }
  throwIfAborted(signal);
  ranked.sort((a, b) => b.score - a.score || a.kind - b.kind);
  return ranked.map((entry) => entry.hit);
}
