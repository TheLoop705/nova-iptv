import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { appModule } from './helpers/load-app-module.mjs';

const { searchCatalog } = await appModule('src/services/catalogSearch.ts');
const empty = { channels: [], movies: {}, series: {} };
const movie = (id, name) => ({ id, name, categoryId: '1' });

test('a scoped search never visits other catalog types', async () => {
  for (const scope of ['channel', 'movie', 'series']) {
    const catalog = {};
    for (const [kind, key] of [['channel', 'channels'], ['movie', 'movies'], ['series', 'series']]) {
      Object.defineProperty(catalog, key, { get() {
        assert.equal(kind, scope, 'unselected catalogs must not be scanned');
        return kind === 'channel' ? [movie('1', 'Target')] : { '1': [movie('1', 'Target')] };
      } });
    }
    assert.deepEqual((await searchCatalog('Target', catalog, undefined, scope)).map((hit) => hit.kind), [scope]);
  }
});

test('search ranks late exact matches and bounds results across an entire category', async () => {
  const items = Array.from({ length: 1000 }, (_, i) => movie(String(i), `Target Film ${i}`));
  items.push(movie('exact', 'Target Film'));
  const hits = await searchCatalog('target film', { ...empty, movies: { '1': items } });
  assert.equal(hits.length, 120);
  assert.equal(hits[0].item.id, 'exact');
});

test('movies and series with the same provider id both appear, and category copies are deduplicated', async () => {
  const item = movie('42', 'Channel 4');
  const catalog = {
    ...empty,
    movies: { '1': [item, movie('43', 'Channel 4')], '2': [item] },
    series: { '1': [{ ...item, seriesId: 42 }] },
  };
  const hits = await searchCatalog('channel four', catalog);
  assert.deepEqual(hits.map((hit) => hit.kind), ['movie', 'series']);
});

test('large no-match searches yield to input and can be cancelled before publication', async () => {
  const items = Array.from({ length: 100000 }, (_, i) => movie(String(i), `International Movie ${i} UHD Full HD`));
  let ticks = 0;
  let last = performance.now();
  let maximumGap = 0;
  const heartbeat = setInterval(() => {
    const current = performance.now();
    maximumGap = Math.max(maximumGap, current - last);
    last = current;
    ticks++;
  }, 1);
  try {
    const start = performance.now();
    const hits = await searchCatalog('missing title', { ...empty, movies: { '1': items } });
    assert.deepEqual(hits, []);
    assert.ok(ticks >= 5, `Input only got ${ticks} turns while scanning 100,000 titles`);
    // A generous portable budget; browser/device tests enforce their own latency budgets.
    assert.ok(maximumGap < 250, `Search blocked the event loop for ${maximumGap.toFixed(1)} ms`);
    console.log(JSON.stringify({ workload: 'search 100000 titles', totalMs: performance.now() - start, maximumHeartbeatGapMs: maximumGap, inputTurns: ticks }));
    const controller = new AbortController();
    const pending = searchCatalog('international', { ...empty, movies: { '1': items } }, controller.signal);
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(pending, { name: 'AbortError' });
  } finally {
    clearInterval(heartbeat);
  }
});

test('already aborted searches do no work and changed titles invalidate normalized cache entries', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(searchCatalog('film', empty, controller.signal), { name: 'AbortError' });
  const item = movie('1', 'Old Film');
  const catalog = { ...empty, movies: { '1': [item] } };
  assert.equal((await searchCatalog('old film', catalog)).length, 1);
  item.name = 'New Film';
  assert.equal((await searchCatalog('old film', catalog)).length, 0);
  assert.equal((await searchCatalog('new film', catalog)).length, 1);
});

test('provider-tagged titles rank as exact/prefix matches instead of being cut by the result cap', async () => {
  // 300 plain "contains" matches come first in the catalog; the tagged exact title comes last.
  const items = Array.from({ length: 300 }, (_, i) => movie('f' + i, `EN - Last Star ${i}`));
  items.push(movie('target', 'EN - Star Wars (1977)'), movie('target-de', '|DE| Star Wars (1977)'));
  const hits = await searchCatalog('star', { ...empty, movies: { '1': items } }, undefined, 'movie');
  assert.equal(hits[0].item.id, 'target', 'tagged prefix match must outrank titles that merely contain the query');
  assert.ok(hits.some((hit) => hit.item.id === 'target-de'), 'each language version is its own result');
  // Real titles keep their first word: "Dune: Part Two" is not a provider tag.
  const dune = await searchCatalog('part two', { ...empty, movies: { '1': [movie('d', 'Dune: Part Two')] } }, undefined, 'movie');
  assert.equal(dune.length, 1);
  const exact = await searchCatalog('dune part two', { ...empty, movies: { '1': [movie('x', 'Dune: Part Two (Extended)'), movie('d', 'Dune: Part Two')] } }, undefined, 'movie');
  assert.equal(exact[0].item.id, 'd');
});

test('a reloaded catalog with new objects reuses normalized titles', async () => {
  const names = Array.from({ length: 20000 }, (_, i) => `NF - Reload Title ${i}`);
  const first = { ...empty, movies: { '1': names.map((name, i) => movie('r' + i, name)) } };
  const cold = performance.now();
  await searchCatalog('reload title 19999', first, undefined, 'movie');
  const coldMs = performance.now() - cold;
  const second = { ...empty, movies: { '1': names.map((name, i) => movie('r' + i, name)) } };
  const warm = performance.now();
  const hits = await searchCatalog('reload title 19999', second, undefined, 'movie');
  const warmMs = performance.now() - warm;
  assert.equal(hits[0].item.id, 'r19999');
  console.log(JSON.stringify({ workload: 'search after catalog reload', coldMs, warmMs }));
});
