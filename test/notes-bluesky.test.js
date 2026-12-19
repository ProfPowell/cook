import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { blueskyEntryToNote, syncBluesky, syncNotes } from '../scripts/social/notes/bluesky.js';
import { readNotes, writeNotes } from '../scripts/social/notes/store.js';

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cook.js');
const DID = 'did:plc:me';
const OTHER = 'did:plc:other';
const account = { service: 'bluesky', handle: 'me.bsky.social', did: DID, archive: true };
const uri = (k, did = DID) => `at://${did}/app.bsky.feed.post/${k}`;

const entry = (k, text = `post ${k}`, extra = {}) => ({
  post: {
    uri: uri(k), cid: `cid-${k}`, author: { did: DID, handle: 'me.bsky.social' },
    record: { text, createdAt: `2024-03-${String(10 + (k.charCodeAt(0) % 10))}T10:00:00.000Z`, ...(extra.record || {}) },
    ...(extra.post || {}),
  },
  ...(extra.entry || {}),
});
const feed = (...entries) => ({ feed: entries });
const json = (body) => ({ ok: true, status: 200, json: async () => body });
const pagesFetch = (pages, log = []) => async (url, opts) => {
  log.push({ url, opts });
  const cursor = new URL(url).searchParams.get('cursor');
  const i = cursor ? Number(cursor) : 0;
  const p = pages[i];
  if (p instanceof Error) throw p;
  if (typeof p === 'function') return p();
  return json({ ...p, ...(i + 1 < pages.length ? { cursor: String(i + 1) } : {}) });
};
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cook-bsky-'));
  return dir;
};
const twitterNote = { id: 'twitter:1', service: 'twitter', date: '2019-01-01T00:00:00.000Z', text: 'old', links: [], tags: [], url: 'https://x.com/u/status/1', media: [] };
const bskyNote = (k, text = 'x', date = '2024-03-01T00:00:00.000Z') => ({ id: `bluesky:${uri(k)}`, service: 'bluesky', date, text, links: [], tags: [], url: `https://bsky.app/profile/${DID}/post/${k}`, media: [] });
const site = (notes = []) => {
  const dir = tmp();
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config/social.json'), JSON.stringify({ accounts: [account] }));
  if (notes.length) writeNotes(dir, notes);
  return dir;
};
const ids = (dir) => readNotes(dir).map((n) => n.id);

test('entry: basic note shape, id and url', () => {
  const n = blueskyEntryToNote(entry('abc', 'hello'), DID);
  assert.equal(n.id, `bluesky:${uri('abc')}`);
  assert.equal(n.service, 'bluesky');
  assert.equal(n.url, `https://bsky.app/profile/${DID}/post/abc`);
  assert.equal(n.text, 'hello');
  assert.match(n.date, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.deepEqual([n.links, n.tags, n.media], [[], [], []]);
});

test('entry: reposts, replies to others, and posts without a date are null', () => {
  assert.equal(blueskyEntryToNote(entry('a', 't', { entry: { reason: { $type: 'app.bsky.feed.defs#reasonRepost' } } }), DID), null);
  const reply = (parentDid) => entry('b', 't', {
    record: { reply: { parent: { uri: uri('p', parentDid) }, root: { uri: uri('p', parentDid) } } },
    entry: { reply: { parent: { author: { did: parentDid } } } },
  });
  assert.equal(blueskyEntryToNote(reply(OTHER), DID), null);
  assert.ok(blueskyEntryToNote(reply(DID), DID));
  // entry.reply missing: the parent's did comes from the record's parent uri
  const bare = (parentDid) => entry('c', 't', { record: { reply: { parent: { uri: uri('p', parentDid) } } } });
  assert.equal(blueskyEntryToNote(bare(OTHER), DID), null);
  assert.ok(blueskyEntryToNote(bare(DID), DID));
  assert.equal(blueskyEntryToNote(entry('d', 't', { record: { createdAt: 'nope' } }), DID), null);
  assert.equal(blueskyEntryToNote({ post: { author: { did: DID } } }, DID), null);
  assert.equal(blueskyEntryToNote(entry('e', 't', { post: { author: { did: OTHER } } }), DID), null);
});

test('entry: link facet becomes the full URL, byte offsets after an emoji', () => {
  const full = 'https://example.com/a/very/long/path?x=1';
  const shown = 'example.com/a/very...';
  const text = `\u{1F600} hi ${shown} end`;
  const start = Buffer.byteLength('\u{1F600} hi ');
  const n = blueskyEntryToNote(entry('f', text, { record: { facets: [{
    index: { byteStart: start, byteEnd: start + Buffer.byteLength(shown) },
    features: [{ $type: 'app.bsky.richtext.facet#link', uri: full }],
  }] } }), DID);
  assert.equal(n.text, `\u{1F600} hi ${full} end`);
  assert.deepEqual(n.links, [{ url: full, text: shown }]);
});

test('entry: mention facet links to the profile, tag facet to tags', () => {
  const text = 'é @you.bsky.social #webcomponents ok';
  const b = (s) => Buffer.byteLength(s);
  const m0 = b('é ');
  const t0 = b('é @you.bsky.social ');
  const n = blueskyEntryToNote(entry('g', text, { record: { facets: [
    { index: { byteStart: t0, byteEnd: t0 + b('#webcomponents') }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'webcomponents' }] },
    { index: { byteStart: m0, byteEnd: m0 + b('@you.bsky.social') }, features: [{ $type: 'app.bsky.richtext.facet#mention', did: OTHER }] },
  ] } }), DID);
  assert.equal(n.text, text);
  assert.deepEqual(n.links, [{ url: `https://bsky.app/profile/${OTHER}`, text: '@you.bsky.social' }]);
  assert.deepEqual(n.tags, ['webcomponents']);
});

test('entry: a facet outside the text is ignored', () => {
  const n = blueskyEntryToNote(entry('h', 'short', { record: { facets: [{
    index: { byteStart: 3, byteEnd: 99 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://x.test' }],
  }] } }), DID);
  assert.equal(n.text, 'short');
  assert.deepEqual(n.links, []);
});

test('entry: images and video', () => {
  const imgs = blueskyEntryToNote(entry('i', 'pics', {
    record: { embed: { $type: 'app.bsky.embed.images', images: [{ image: { ref: { $link: 'bafy1' } } }, { image: { ref: { $link: 'bafy2' } } }] } },
    post: { embed: { $type: 'app.bsky.embed.images#view', images: [{ fullsize: 'https://cdn/1.jpg', alt: 'one' }, { fullsize: 'https://cdn/2.jpg', alt: '' }] } },
  }), DID);
  assert.deepEqual(imgs.media, [
    { kind: 'photo', cid: 'bafy1', url: 'https://cdn/1.jpg', alt: 'one', file: '' },
    { kind: 'photo', cid: 'bafy2', url: 'https://cdn/2.jpg', alt: '', file: '' },
  ]);
  const vid = blueskyEntryToNote(entry('v', 'clip', {
    post: { embed: { $type: 'app.bsky.embed.video#view', cid: 'bafyv', playlist: 'https://video/x.m3u8', alt: 'a clip' } },
  }), DID);
  assert.deepEqual(vid.media, [{ kind: 'video', cid: 'bafyv', url: 'https://video/x.m3u8', alt: 'a clip', file: '' }]);
  const both = blueskyEntryToNote(entry('w', 'quote', {
    record: { embed: { $type: 'app.bsky.embed.recordWithMedia', media: { $type: 'app.bsky.embed.images', images: [{ image: { ref: { $link: 'bafyq' } } }] } } },
    post: { embed: { $type: 'app.bsky.embed.recordWithMedia#view', media: { $type: 'app.bsky.embed.images#view', images: [{ fullsize: 'https://cdn/q.jpg', alt: 'q' }] } } },
  }), DID);
  assert.deepEqual(both.media, [{ kind: 'photo', cid: 'bafyq', url: 'https://cdn/q.jpg', alt: 'q', file: '' }]);
});

test('sync: two pages, adds, updates, skips; Twitter untouched; request shape', async () => {
  const dir = site([twitterNote, bskyNote('a', 'old text')]);
  try {
    const log = [];
    const repost = entry('r', 'rt', { entry: { reason: { $type: 'app.bsky.feed.defs#reasonRepost' } } });
    const toOther = entry('o', 'hey', { record: { reply: { parent: { uri: uri('z', OTHER) } } }, entry: { reply: { parent: { author: { did: OTHER } } } } });
    const thread = entry('t', 'self reply', { record: { reply: { parent: { uri: uri('a') } } }, entry: { reply: { parent: { author: { did: DID } } } } });
    const f = pagesFetch([feed(entry('a', 'new text'), repost), feed(toOther, thread, entry('b', 'fresh'))], log);
    const r = await syncBluesky(dir, account, { fetch: f });
    assert.deepEqual(r, { added: 2, updated: 1, removed: 0, skipped: 0, replaced: 0, complete: true, warning: null });
    assert.deepEqual(ids(dir).sort(), ['bluesky:' + uri('a'), 'bluesky:' + uri('b'), 'bluesky:' + uri('t'), 'twitter:1'].sort());
    assert.equal(readNotes(dir).find((n) => n.id === 'bluesky:' + uri('a')).text, 'new text');
    assert.equal(log.length, 2);
    const u = new URL(log[0].url);
    assert.equal(u.origin + u.pathname, 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed');
    assert.equal(u.searchParams.get('actor'), DID);
    assert.equal(u.searchParams.get('filter'), 'posts_and_author_threads');
    assert.equal(u.searchParams.get('limit'), '100');
    assert.equal(new URL(log[1].url).searchParams.get('cursor'), '1');
    assert.equal(log[0].opts.headers['User-Agent'], 'cook-ssg');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: a post missing from a complete read is removed, and an emptied year file goes', async () => {
  const dir = site([twitterNote, bskyNote('a'), bskyNote('gone', 'x', '2020-01-01T00:00:00.000Z')]);
  try {
    const r = await syncBluesky(dir, account, { fetch: pagesFetch([feed(entry('a', 'x'))]) });
    assert.equal(r.removed, 1);
    assert.equal(r.complete, true);
    assert.ok(!ids(dir).includes('bluesky:' + uri('gone')));
    assert.throws(() => statSync(join(dir, 'data/notes/2020.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: a Bluesky note of another did is never removed', async () => {
  const foreign = { ...bskyNote('f'), id: `bluesky:${uri('f', OTHER)}` };
  const dir = site([foreign, bskyNote('a')]);
  try {
    const r = await syncBluesky(dir, account, { fetch: pagesFetch([feed(entry('a', 'x'))]) });
    assert.equal(r.removed, 0);
    assert.ok(ids(dir).includes(foreign.id));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: more than maxRemovals missing removes nothing and says so', async () => {
  const gone = Array.from({ length: 11 }, (_, i) => bskyNote(`g${i}`));
  const dir = site([bskyNote('a'), ...gone]);
  try {
    const r = await syncBluesky(dir, account, { fetch: pagesFetch([feed(entry('a', 'x'), entry('n', 'new'))]) });
    assert.equal(r.removed, 0);
    assert.equal(r.complete, false);
    assert.match(r.warning, /11/);
    assert.match(r.warning, /10/);
    assert.equal(ids(dir).length, 13); // 12 kept + 1 new
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, bad] of [
  ['timeout', Object.assign(new Error('aborted'), { name: 'AbortError' })],
  ['HTTP 500', () => ({ ok: false, status: 500, json: async () => ({}) })],
  ['invalid JSON', () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } })],
  ['wrong shape', () => json({ nope: 1 })],
]) {
  test(`sync: page 2 ${name} keeps page 1 additions, removes nothing, warns`, async () => {
    const dir = site([bskyNote('old')]);
    try {
      const r = await syncBluesky(dir, account, { fetch: pagesFetch([feed(entry('a', 'x')), bad, feed()]) });
      assert.equal(r.complete, false);
      assert.equal(r.removed, 0);
      assert.equal(r.added, 1);
      assert.ok(r.warning);
      assert.deepEqual(ids(dir).sort(), ['bluesky:' + uri('a'), 'bluesky:' + uri('old')].sort());
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('sync: a request that never answers is cut off at the timeout', async () => {
  const dir = site([bskyNote('old')]);
  try {
    const hang = () => new Promise(() => {});
    const r = await syncBluesky(dir, account, { fetch: pagesFetch([hang]), timeoutMs: 20 });
    assert.equal(r.complete, false);
    assert.match(r.warning, /Timed out/);
    assert.deepEqual(ids(dir), ['bluesky:' + uri('old')]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: an empty first page with archived notes removes nothing', async () => {
  const dir = site([bskyNote('a')]);
  try {
    const r = await syncBluesky(dir, account, { fetch: pagesFetch([feed()]) });
    assert.equal(r.complete, false);
    assert.equal(r.removed, 0);
    assert.ok(r.warning);
    assert.deepEqual(ids(dir), ['bluesky:' + uri('a')]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: more pages than maxPages is incomplete and removes nothing', async () => {
  const dir = site([bskyNote('old')]);
  try {
    const pages = [feed(entry('a', 'x')), feed(entry('b', 'x')), feed(entry('c', 'x'))];
    const log = [];
    const r = await syncBluesky(dir, account, { fetch: pagesFetch(pages, log), maxPages: 2 });
    assert.equal(log.length, 2);
    assert.equal(r.complete, false);
    assert.equal(r.removed, 0);
    assert.match(r.warning, /2 pages/);
    assert.ok(ids(dir).includes('bluesky:' + uri('old')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: a repeated cursor is a failed read', async () => {
  const dir = site([bskyNote('old')]);
  try {
    const f = async () => json({ feed: [entry('a', 'x')], cursor: 'same' });
    const r = await syncBluesky(dir, account, { fetch: f });
    assert.equal(r.complete, false);
    assert.equal(r.removed, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: the same answer twice writes no file the second time', async () => {
  const dir = site();
  try {
    const f = () => pagesFetch([feed(entry('a', 'x'), entry('b', 'y'))]);
    await syncBluesky(dir, account, { fetch: f() });
    const file = join(dir, 'data/notes/2024.json');
    const before = readFileSync(file, 'utf8');
    const mtime = statSync(file).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    const r = await syncBluesky(dir, account, { fetch: f() });
    assert.deepEqual([r.added, r.updated, r.removed], [0, 0, 0]);
    assert.equal(statSync(file).mtimeMs, mtime);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: an account without a did is not read', async () => {
  const dir = site();
  try {
    let called = false;
    const r = await syncBluesky(dir, { ...account, did: undefined }, { fetch: async () => { called = true; } });
    assert.equal(called, false);
    assert.equal(r.complete, false);
    assert.match(r.warning, /did/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('syncNotes: only archive:true Bluesky accounts; none gives []', async () => {
  const dir = tmp();
  try {
    assert.deepEqual(await syncNotes(dir, { fetch: async () => { throw new Error('no'); }, env: {} }), []);
    mkdirSync(join(dir, 'config'));
    writeFileSync(join(dir, 'config/social.json'), JSON.stringify({ accounts: [
      { service: 'bluesky', handle: 'a.bsky.social', did: DID },
      { service: 'github', handle: 'x', archive: true },
    ] }));
    assert.deepEqual(await syncNotes(dir, { fetch: async () => { throw new Error('no'); }, env: {} }), []);
    writeFileSync(join(dir, 'config/social.json'), JSON.stringify({ accounts: [account] }));
    const res = await syncNotes(dir, { fetch: pagesFetch([feed(entry('a', 'x'))]), env: {} });
    assert.equal(res.length, 1);
    assert.equal(res[0].added, 1);
    assert.equal(res[0].handle, 'me.bsky.social');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('syncNotes: COOK_OFFLINE makes no request', async () => {
  const dir = site();
  try {
    let called = false;
    const res = await syncNotes(dir, { fetch: async () => { called = true; }, env: { COOK_OFFLINE: '1' } });
    assert.equal(called, false);
    assert.equal(res.length, 1);
    assert.equal(res[0].skipped, true);
    assert.match(res[0].warning, /COOK_OFFLINE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cli: notes sync with no archived accounts prints one line and exits 0', () => {
  const dir = tmp();
  try {
    const r = spawnSync(process.execPath, [cli, 'notes', 'sync'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.match(r.stdout, /no .*archive/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cli: notes sync offline exits 0 with a note and writes nothing', () => {
  const dir = site();
  try {
    const r = spawnSync(process.execPath, [cli, 'notes', 'sync'], { cwd: dir, encoding: 'utf8', env: { ...process.env, COOK_OFFLINE: '1' } });
    assert.equal(r.status, 0);
    assert.match(r.stdout + r.stderr, /COOK_OFFLINE/);
    assert.throws(() => statSync(join(dir, 'data')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync: exactly maxRemovals missing from a complete read are all removed', async () => {
  const gone = Array.from({ length: 10 }, (_, i) => bskyNote(`g${i}`));
  const dir = site([bskyNote('a'), ...gone]);
  try {
    const r = await syncBluesky(dir, account, { fetch: pagesFetch([feed(entry('a', 'x'))]) });
    assert.equal(r.removed, 10);
    assert.equal(r.complete, true);
    assert.equal(r.warning, null);
    assert.deepEqual(ids(dir), ['bluesky:' + uri('a')]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cli: notes sync with a failed read exits 0, prints the warning, leaves data/notes alone', () => {
  const dir = site([bskyNote('keep')]);
  const preload = join(dir, 'preload-fail.mjs');
  try {
    writeFileSync(preload, "globalThis.fetch = async () => { throw new Error('network down'); };\n");
    const file = join(dir, 'data/notes/2024.json');
    const before = readFileSync(file, 'utf8');
    const r = spawnSync(process.execPath, ['--import', preload, cli, 'notes', 'sync'], { cwd: dir, encoding: 'utf8', env: { ...process.env, COOK_OFFLINE: '' } });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /network down/);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- link cards, GIFs, quoted posts ----
const ext = (u, title = 'A title') => ({ $type: 'app.bsky.embed.external#view', external: { uri: u, title, description: 'd', thumb: 'https://t/x.jpg' } });
const quote = (did, k) => ({ $type: 'app.bsky.embed.record#view', record: { $type: 'app.bsky.embed.record#viewRecord', uri: `at://${did}/app.bsky.feed.post/${k}` } });
const withEmbed = (embed, text = 'look') => blueskyEntryToNote(entry('x1', text, { post: { embed } }), DID);

test('entry: an external link card keeps its link and puts the URL in the text', () => {
  const n = withEmbed(ext('https://example.com/a', 'Example'));
  assert.deepEqual(n.links, [{ url: 'https://example.com/a', text: 'Example' }]);
  assert.equal(n.text, 'look\nhttps://example.com/a');
  assert.deepEqual(n.media, []);
});

test('entry: a link card whose URL is already in the text is not appended twice or linked twice', () => {
  const full = 'https://example.com/a';
  const n = blueskyEntryToNote(entry('x2', 'see example.com/a', {
    post: { embed: ext(full) },
    record: { facets: [{ index: { byteStart: 4, byteEnd: 17 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: full }] }] },
  }), DID);
  assert.equal(n.text, `see ${full}`);
  assert.equal(n.links.length, 1);
});

test('entry: a GIF host link card also records a gif media item', () => {
  const n = withEmbed(ext('https://media.tenor.com/abc/cat.gif', 'cat'));
  assert.deepEqual(n.media, [{ kind: 'gif', cid: '', url: 'https://media.tenor.com/abc/cat.gif', alt: 'cat', file: '' }]);
  assert.ok(n.text.includes('https://media.tenor.com/abc/cat.gif'));
  assert.equal(withEmbed(ext('https://example.com/x.gif')).media.length, 0);
});

test('entry: a quoted post becomes a link to it', () => {
  const n = withEmbed(quote('did:plc:q', 'k9'));
  assert.deepEqual(n.links, [{ url: 'https://bsky.app/profile/did:plc:q/post/k9', text: 'quoted post' }]);
  assert.equal(n.text, 'look\nhttps://bsky.app/profile/did:plc:q/post/k9');
});

test('entry: recordWithMedia keeps an external link card and a quote', () => {
  const rwm = (media) => ({ $type: 'app.bsky.embed.recordWithMedia#view', media, record: { record: { uri: `at://did:plc:q/app.bsky.feed.post/k8` } } });
  const a = withEmbed(rwm(ext('https://giphy.com/g.gif', 'g')));
  assert.deepEqual(a.links.map((l) => l.url), ['https://giphy.com/g.gif', 'https://bsky.app/profile/did:plc:q/post/k8']);
  assert.equal(a.media[0].kind, 'gif');
  const imgs = withEmbed(rwm({ $type: 'app.bsky.embed.images#view', images: [{ fullsize: 'https://i/1.jpg', alt: 'a' }] }));
  assert.deepEqual(imgs.links.map((l) => l.url), ['https://bsky.app/profile/did:plc:q/post/k8']);
  assert.equal(imgs.media[0].kind, 'photo');
});

test('sync: link cards and quotes are stable on a second identical sync', async () => {
  const dir = site();
  const f = () => pagesFetch([feed(entry('x3', 'hi', { post: { embed: ext('https://example.com/z') } }), entry('x4', 'q', { post: { embed: quote('did:plc:q', 'k1') } }))]);
  const first = await syncBluesky(dir, account, { fetch: f() });
  assert.equal(first.added, 2);
  const second = await syncBluesky(dir, account, { fetch: f() });
  assert.deepEqual([second.added, second.updated, second.removed], [0, 0, 0]);
});
