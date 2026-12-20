import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, statSync, utimesSync, existsSync, truncateSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectNotesMedia, uploadNotesMedia, mediaKey, MEDIA_DIR } from '../scripts/social/notes/media.js';
import { readNotes, writeNotes } from '../scripts/social/notes/store.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures-notes-media');
const mastodon = join(fixtures, 'mastodon');
const twitter = join(fixtures, 'twitter');
const PHOTO = 'media_attachments/files/111/original/photo.jpg';
const CLIP = 'media_attachments/files/222/original/clip.mp4';
const JPEG = readFileSync(join(mastodon, PHOTO));
const GIF = Uint8Array.from([...Buffer.from('GIF89a'), 7, 0, 5, 0, 0, 0, 0, 0x3b]);
const KEY = /^notes\/[0-9a-f]{16}\.(jpg|png|gif|mp4)$/;
const silent = () => {};

let seq = 0;
const note = (service, media, extra = {}) => ({
  id: `${service}:${++seq}`, service, date: '2023-05-06T07:08:09.000Z', text: 'hi', media, ...extra,
});

function site(notes) {
  const root = mkdtempSync(join(tmpdir(), 'cook-notes-media-'));
  writeNotes(root, notes);
  return root;
}
const stored = (root, key) => readFileSync(join(root, MEDIA_DIR, key));
const stagedFiles = (root) => {
  const dir = join(root, MEDIA_DIR, 'notes');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};
const entryOf = (root, id) => readNotes(root).find((n) => n.id === id).media[0];

/** Fake ffmpeg: writes a tiny JPEG for a still frame, the fixture clip for a copy. Records its calls. */
function fakeTools({ probe = { width: 320, height: 240 } } = {}) {
  const calls = [];
  const options = [];
  return {
    calls,
    options,
    ffmpeg: async (args, opts) => {
      calls.push(args);
      options.push(opts);
      const out = args[args.length - 1];
      writeFileSync(out, args.includes('-frames:v') ? JPEG : readFileSync(join(mastodon, CLIP)));
      return { code: 0 };
    },
    ffprobe: async (file) => (file.endsWith('.mp4') ? probe : null),
  };
}

/** A fetch that answers every URL with `make()` and records what it was asked. */
function fakeFetch(make) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return make(url); };
  fn.calls = calls;
  return fn;
}
const image = (bytes, type) => new Response(bytes, { headers: { 'content-type': type } });

test('mediaKey: notes/ + the first 16 hex of the SHA-256 + the extension', () => {
  // SHA-256("abc") = ba7816bf8f01cfea414140de5dae2223...
  assert.equal(mediaKey(Buffer.from('abc'), 'jpg'), 'notes/ba7816bf8f01cfea.jpg');
  assert.equal(MEDIA_DIR, '.notes-media');
});

test('collects a Mastodon photo without its GPS', async () => {
  const n = note('mastodon', [{ kind: 'photo', file: PHOTO, alt: 'A photo' }]);
  const root = site([n]);
  const result = await collectNotesMedia(root, { mastodon, tools: {}, log: silent });
  assert.deepEqual(result, { added: 1, skipped: [] });
  const entry = entryOf(root, n.id);
  assert.match(entry.key, KEY);
  assert.ok(entry.key.endsWith('.jpg'));
  assert.equal(entry.type, 'image/jpeg');
  assert.equal(entry.width, 40);
  assert.equal(entry.height, 30);
  assert.equal(entry.alt, 'A photo');
  assert.equal(entry.poster, undefined);
  const bytes = stored(root, entry.key);
  assert.equal(bytes.includes('GPSLatitude'), false, 'location removed');
  assert.equal(JPEG.includes('GPSLatitude'), true, 'the fixture has a location');
  assert.equal(entry.key, mediaKey(bytes, 'jpg'), 'keyed by the stripped bytes');
});

test('a Mastodon video is stored without its place, with a still frame and ffprobe size', async () => {
  const n = note('mastodon', [{ kind: 'video', file: CLIP, alt: '' }]);
  const root = site([n]);
  const tools = fakeTools();
  await collectNotesMedia(root, { mastodon, tools, log: silent });
  const entry = entryOf(root, n.id);
  assert.equal(entry.type, 'video/mp4');
  assert.equal(stored(root, entry.key).includes('+40.7'), false);
  assert.equal(entry.poster, entry.key.replace('.mp4', '.poster.jpg'));
  assert.ok(existsSync(join(root, MEDIA_DIR, entry.poster)));
  assert.equal(entry.width, 320);
  assert.equal(entry.height, 240);
});

test('uses the MP4 clip for a Twitter GIF', async () => {
  const gif = note('twitter', [{ kind: 'gif', file: '200-BBBgif.jpg', alt: '' }]);
  const photo = note('twitter', [{ kind: 'photo', file: '100-AAAphoto.png', alt: '' }]);
  const root = site([gif, photo]);
  const tools = fakeTools();
  const result = await collectNotesMedia(root, { twitter, tools, log: silent });
  assert.deepEqual(result, { added: 2, skipped: [] });
  const clip = entryOf(root, gif.id);
  assert.equal(clip.type, 'video/mp4');
  assert.ok(clip.key.endsWith('.mp4'));
  assert.equal(clip.poster, `${clip.key.slice(0, -4)}.poster.jpg`);
  assert.ok(existsSync(join(root, MEDIA_DIR, clip.poster)));
  const still = tools.calls.find((a) => a.includes('-frames:v'));
  assert.deepEqual(still.slice(0, 4), ['-i', join(root, MEDIA_DIR, clip.key), '-frames:v', '1']);
  const png = entryOf(root, photo.id);
  assert.equal(png.type, 'image/png');
  assert.equal(png.width, 4);
  assert.equal(png.height, 3);
});

test('a Twitter folder may be the tweets_media folder itself; no ffmpeg means no still frame', async () => {
  const gif = note('twitter', [{ kind: 'gif', file: '200-BBBgif.jpg', alt: '' }]);
  const root = site([gif]);
  const result = await collectNotesMedia(root, { twitter: join(twitter, 'data', 'tweets_media'), tools: {}, log: silent });
  assert.equal(result.added, 1);
  const clip = entryOf(root, gif.id);
  assert.equal(clip.type, 'video/mp4');
  assert.equal(clip.poster, undefined);
  assert.equal(clip.width, undefined);
  assert.equal(clip.height, undefined);
});

test('fetches a Bluesky photo with an injected fetch', async () => {
  const photo = note('bluesky', [{ kind: 'photo', cid: 'bafy1', url: 'https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:x/bafy1', alt: '', file: '' }]);
  const gif = note('bluesky', [{ kind: 'gif', cid: '', url: 'https://media.tenor.com/abc/x.gif?hh=1&ww=2', alt: '', file: '' }]);
  const root = site([photo, gif]);
  const fetch = fakeFetch((url) => (url.includes('tenor') ? image(GIF, 'image/gif') : image(JPEG, 'image/jpeg')));
  const result = await collectNotesMedia(root, { fetch, tools: {}, log: silent });
  assert.deepEqual(result, { added: 2, skipped: [] });
  assert.equal(fetch.calls.length, 2);
  for (const { init } of fetch.calls) {
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
  }
  const p = entryOf(root, photo.id);
  assert.equal(p.type, 'image/jpeg');
  assert.equal(stored(root, p.key).includes('GPSLatitude'), false);
  const g = entryOf(root, gif.id);
  assert.equal(g.type, 'image/gif');
  assert.ok(g.key.endsWith('.gif'));
  assert.deepEqual([g.width, g.height], [7, 5]);
  assert.deepEqual(new Uint8Array(stored(root, g.key)), GIF, 'a GIF is stored as it came');
});

test('skips a missing file and keeps going', async () => {
  const lost = note('mastodon', [{ kind: 'photo', file: 'media_attachments/nope.jpg', alt: '' }]);
  const kept = note('mastodon', [{ kind: 'photo', file: PHOTO, alt: '' }]);
  const tweet = note('twitter', [{ kind: 'photo', file: '100-AAAphoto.png', alt: '' }]);
  const root = site([lost, kept, tweet]);
  const lines = [];
  const result = await collectNotesMedia(root, { mastodon, tools: {}, log: (l) => lines.push(l) });
  assert.equal(result.added, 1);
  assert.deepEqual(result.skipped.map((s) => s.id).sort(), [lost.id, tweet.id].sort());
  assert.match(result.skipped.find((s) => s.id === lost.id).reason, /not found/);
  assert.equal(result.skipped.find((s) => s.id === tweet.id).reason, 'no export folder given');
  assert.equal(lines.length, 2, 'one line a skip');
  assert.equal(entryOf(root, lost.id).key, undefined);
  assert.match(entryOf(root, kept.id).key, KEY);
});

test('skips a Bluesky reply that is HTML, a redirect, or too big', async () => {
  const BIG = 101 * 1024 * 1024;
  const chunk = new Uint8Array(8 * 1024 * 1024);
  const answers = {
    html: () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    redirect: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x.jpg' } }),
    missing: () => new Response('gone', { status: 404, headers: { 'content-type': 'text/plain' } }),
    said: () => new Response(JPEG, { headers: { 'content-type': 'image/jpeg', 'content-length': String(BIG) } }),
    streamed: () => {
      let sent = 0;
      const body = new ReadableStream({
        pull(c) { if (sent >= BIG) c.close(); else { sent += chunk.length; c.enqueue(chunk); } },
      });
      return new Response(body, { headers: { 'content-type': 'image/jpeg' } });
    },
  };
  const notes = Object.keys(answers).map((k) => note('bluesky', [{ kind: 'photo', url: `https://cdn.bsky.app/img/${k}`, alt: '', file: '' }]));
  const http = note('bluesky', [{ kind: 'photo', url: 'http://cdn.bsky.app/img/plain', alt: '', file: '' }]);
  const other = note('bluesky', [{ kind: 'photo', url: 'https://evil.example/img.jpg', alt: '', file: '' }]);
  const root = site([...notes, http, other]);
  const fetch = fakeFetch((url) => answers[url.split('/').pop()]());
  const result = await collectNotesMedia(root, { fetch, tools: {}, log: silent });
  assert.equal(result.added, 0);
  assert.equal(result.skipped.length, 7);
  const why = (n) => result.skipped.find((s) => s.id === n.id).reason;
  assert.match(why(notes[0]), /not an image/);
  assert.match(why(notes[1]), /redirect/);
  assert.match(why(notes[2]), /404/);
  assert.match(why(notes[3]), /too big/);
  assert.match(why(notes[4]), /too big/);
  assert.match(why(http), /https/);
  assert.match(why(other), /not an allowed host/);
  assert.equal(fetch.calls.length, 5, 'http and other hosts are never fetched');
  assert.deepEqual(stagedFiles(root), []);
  for (const n of readNotes(root)) assert.equal(n.media[0].key, undefined);
});

test('the Bluesky video needs ffmpeg', async () => {
  const url = 'https://video.bsky.app/watch/did%3Aplc%3Ax/bafyv/playlist.m3u8';
  const video = note('bluesky', [{ kind: 'video', cid: 'bafyv', url, alt: '', file: '' }]);
  const root = site([video]);
  const fetch = fakeFetch(() => { throw new Error('the video is not fetched'); });
  const without = await collectNotesMedia(root, { fetch, tools: {}, log: silent });
  assert.deepEqual(without, { added: 0, skipped: [{ id: video.id, reason: 'needs ffmpeg' }] });
  const unavailable = await collectNotesMedia(root, { fetch, tools: { ffmpeg: async () => ({ code: null }) }, log: silent });
  assert.deepEqual(unavailable.skipped, [{ id: video.id, reason: 'needs ffmpeg' }]);

  const big = await collectNotesMedia(root, {
    fetch, log: silent,
    tools: {
      ffmpeg: async (args) => {
        const out = args[args.length - 1];
        writeFileSync(out, '');
        truncateSync(out, 100 * 1024 * 1024); // sparse: what ffmpeg -fs leaves at the cap
        return { code: 0 };
      },
    },
  });
  assert.equal(big.added, 0);
  assert.match(big.skipped[0].reason, /too big/);

  const tools = fakeTools();
  const result = await collectNotesMedia(root, { fetch, tools, log: silent });
  assert.deepEqual(result, { added: 1, skipped: [] });
  const [copy, out] = [tools.calls[0].slice(0, -1), tools.calls[0].at(-1)];
  assert.deepEqual(copy, ['-rw_timeout', '30000000', '-protocol_whitelist', 'https,tls,tcp,hls,crypto',
    '-i', url, '-c', 'copy', '-fs', '104857600']);
  assert.ok(out.endsWith('.mp4'));
  assert.equal(tools.options[0].timeoutMs, 3 * 60 * 1000, 'the download is killed after 3 minutes (inside the site build\'s 4-minute limit)');
  const entry = entryOf(root, video.id);
  assert.equal(entry.type, 'video/mp4');
  assert.ok(entry.poster);
  assert.equal(fetch.calls.length, 0);
});

test('a second run changes nothing', async () => {
  const notes = [
    note('mastodon', [{ kind: 'photo', file: PHOTO, alt: '' }]),
    note('twitter', [{ kind: 'gif', file: '200-BBBgif.jpg', alt: '' }]),
    note('mastodon', [{ kind: 'photo', file: 'media_attachments/nope.jpg', alt: '' }]),
  ];
  const root = site(notes);
  const tools = fakeTools();
  const first = await collectNotesMedia(root, { mastodon, twitter, tools, log: silent });
  assert.equal(first.added, 2);
  const files = [join(root, 'data', 'notes', '2023.json'), ...stagedFiles(root).map((f) => join(root, MEDIA_DIR, 'notes', f))];
  assert.equal(files.length, 4, 'year file, photo, clip, still frame');
  const past = new Date('2020-01-01T00:00:00Z');
  for (const f of files) utimesSync(f, past, past);
  tools.calls.length = 0;
  const second = await collectNotesMedia(root, { mastodon, twitter, tools, log: silent });
  assert.equal(second.added, 0);
  assert.equal(second.skipped.length, 1);
  for (const f of files) assert.equal(statSync(f).mtimeMs, past.getTime(), f);
  assert.deepEqual(tools.calls, []);
});

test('the same photo in two notes is stored once', async () => {
  const a = note('mastodon', [{ kind: 'photo', file: PHOTO, alt: 'one' }]);
  const b = note('bluesky', [{ kind: 'photo', url: 'https://cdn.bsky.app/img/same', alt: 'two', file: '' }]);
  const root = site([a, b]);
  const fetch = fakeFetch(() => image(JPEG, 'image/jpeg'));
  const result = await collectNotesMedia(root, { mastodon, fetch, tools: {}, log: silent });
  assert.equal(result.added, 2);
  assert.equal(entryOf(root, a.id).key, entryOf(root, b.id).key);
  assert.equal(stagedFiles(root).length, 1);
});

test('a Bluesky photo or GIF that turns out to be a video or AVIF is skipped', async () => {
  const ftyp = (brand) => Uint8Array.from([0, 0, 0, 16, ...Buffer.from('ftyp'), ...Buffer.from(brand), 0, 0, 2, 0]);
  const bodies = { video: readFileSync(join(mastodon, CLIP)), avif: ftyp('avif'), heic: ftyp('heic') };
  const notes = Object.keys(bodies).map((k) => note('bluesky', [{ kind: 'photo', url: `https://cdn.bsky.app/img/${k}`, alt: '', file: '' }]));
  const root = site(notes);
  const fetch = fakeFetch((url) => image(bodies[url.split('/').pop()], 'image/jpeg'));
  const result = await collectNotesMedia(root, { fetch, tools: {}, log: silent });
  assert.equal(result.added, 0);
  assert.match(result.skipped.find((s) => s.id === notes[0].id).reason, /not a photo or GIF/);
  for (const n of notes.slice(1)) assert.match(result.skipped.find((s) => s.id === n.id).reason, /not a JPEG/);
  assert.deepEqual(stagedFiles(root), []);
});

test('by default each skip is one console.warn line', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const root = site([note('twitter', [{ kind: 'photo', file: '100-AAAphoto.png', alt: '' }])]);
  await collectNotesMedia(root, { tools: {} });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /no export folder given/);
});

// ---- upload ----

const K1 = 'notes/aaaaaaaaaaaaaaaa.jpg';
const K2 = 'notes/bbbbbbbbbbbbbbbb.mp4';
const K2P = 'notes/bbbbbbbbbbbbbbbb.poster.jpg';
const K3 = 'notes/cccccccccccccccc.png';

function stagedSite(keys, entries, uploaded) {
  const root = site([note('mastodon', entries)]);
  for (const k of keys) {
    mkdirSync(join(root, MEDIA_DIR, 'notes'), { recursive: true });
    writeFileSync(join(root, MEDIA_DIR, k), 'bytes');
  }
  if (uploaded) {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'notes-media.json'), JSON.stringify({ uploaded }));
  }
  return root;
}
const listOf = (root) => readFileSync(join(root, 'data', 'notes-media.json'), 'utf8');

test('uploads only what the list does not have', async () => {
  const root = stagedSite([K1, K2, K2P, K3, 'notes/dddddddddddddddd.jpg', 'notes/eeeeeeeeeeeeeeee.jpg.part'], [
    { kind: 'photo', key: K1 }, { kind: 'video', key: K2, poster: K2P }, { kind: 'photo', key: K3 },
  ], [K3]);
  const calls = [];
  const run = async (args) => { calls.push(args); return { code: 0, stderr: '' }; };
  const r = await uploadNotesMedia(root, { bucket: 'b', run, log: silent });
  assert.deepEqual(calls, [
    ['r2', 'object', 'put', `b/${K1}`, '--file', join(root, MEDIA_DIR, K1), '--content-type', 'image/jpeg', '--remote'],
    ['r2', 'object', 'put', `b/${K2}`, '--file', join(root, MEDIA_DIR, K2), '--content-type', 'video/mp4', '--remote'],
    ['r2', 'object', 'put', `b/${K2P}`, '--file', join(root, MEDIA_DIR, K2P), '--content-type', 'image/jpeg', '--remote'],
  ]);
  assert.deepEqual(r, { uploaded: [K1, K2, K2P], failed: [] });
  assert.equal(listOf(root), JSON.stringify({ uploaded: [K1, K2, K2P, K3] }, null, 2) + '\n');
});

test('a failed put is reported and not listed', async () => {
  const root = stagedSite([K1, K3], [{ kind: 'photo', key: K1 }, { kind: 'photo', key: K3 }]);
  const run = async (args) => (args[3].endsWith(K1) ? { code: 1, stderr: 'bucket not found' } : { code: 0, stderr: '' });
  const r = await uploadNotesMedia(root, { bucket: 'b', run, log: silent });
  assert.deepEqual(r.uploaded, [K3]);
  assert.deepEqual(r.failed, [{ key: K1, reason: 'bucket not found' }]);
  assert.equal(listOf(root), JSON.stringify({ uploaded: [K3] }, null, 2) + '\n');
});

test('the list is written after each put, so an interrupted run keeps its progress', async () => {
  const root = stagedSite([K1, K2, K3], [{ kind: 'photo', key: K1 }, { kind: 'video', key: K2 }, { kind: 'photo', key: K3 }]);
  const seen = [];
  const lines = [];
  const run = async (args) => {
    if (args[3].endsWith(K1)) return { code: 0, stderr: '' };
    seen.push(listOf(root));
    throw new Error('killed');
  };
  const r = await uploadNotesMedia(root, { bucket: 'b', run, log: (l) => lines.push(l) });
  assert.deepEqual(seen, [JSON.stringify({ uploaded: [K1] }, null, 2) + '\n'], 'K1 is listed before the next put starts');
  assert.deepEqual(r.uploaded, [K1]);
  assert.deepEqual(r.failed, [{ key: K2, reason: 'killed' }, { key: K3, reason: 'not tried' }], 'a put that could not run stops the loop');
  assert.ok(lines.includes('[notes] stopping upload: killed; 1 not tried'), lines.join('\n'));
  assert.equal(listOf(root), JSON.stringify({ uploaded: [K1] }, null, 2) + '\n');
});

test('wrangler that cannot start (code null) stops the loop at once', async () => {
  const root = stagedSite([K1, K2, K3], [{ kind: 'photo', key: K1 }, { kind: 'video', key: K2 }, { kind: 'photo', key: K3 }]);
  const calls = [];
  const lines = [];
  const run = async (args) => { calls.push(args[3]); return { code: null, stderr: 'spawn npx ENOENT' }; };
  const r = await uploadNotesMedia(root, { bucket: 'b', run, log: (l) => lines.push(l) });
  assert.equal(calls.length, 1);
  assert.deepEqual(r.failed.map((f) => f.reason), ['spawn npx ENOENT', 'not tried', 'not tried']);
  assert.ok(lines.includes('[notes] stopping upload: spawn npx ENOENT; 2 not tried'), lines.join('\n'));
  assert.equal(existsSync(join(root, 'data', 'notes-media.json')), false);
});

test('three failures in a row with the same error stop the loop', async () => {
  const K4 = 'notes/dddddddddddddddd.jpg';
  const K5 = 'notes/eeeeeeeeeeeeeeee.jpg';
  const keys = [K1, K2, K3, K4, K5];
  const root = stagedSite(keys, keys.map((key) => ({ kind: 'photo', key })));
  const calls = [];
  const lines = [];
  const run = async (args) => { calls.push(args[3]); return { code: 1, stderr: 'Authentication error\n' }; };
  const r = await uploadNotesMedia(root, { bucket: 'b', run, log: (l) => lines.push(l) });
  assert.equal(calls.length, 3);
  assert.deepEqual(r.uploaded, []);
  assert.deepEqual(r.failed.map((f) => f.reason), ['Authentication error', 'Authentication error', 'Authentication error', 'not tried', 'not tried']);
  assert.deepEqual(r.failed.map((f) => f.key), [K1, K2, K3, K4, K5]);
  assert.ok(lines.includes('[notes] stopping upload: Authentication error (3 times in a row); 2 not tried'), lines.join('\n'));
});

test('different errors, or a success between them, do not stop the loop', async () => {
  const K4 = 'notes/dddddddddddddddd.jpg';
  const keys = [K1, K2, K3, K4];
  const root = stagedSite(keys, keys.map((key) => ({ kind: 'photo', key })));
  const replies = [{ code: 1, stderr: 'x' }, { code: 1, stderr: 'x' }, { code: 0, stderr: '' }, { code: 1, stderr: 'x' }];
  const r = await uploadNotesMedia(root, { bucket: 'b', run: async () => replies.shift(), log: silent });
  assert.deepEqual(r.uploaded, [K3]);
  assert.equal(r.failed.length, 3);
  assert.ok(r.failed.every((f) => f.reason === 'x'));
});

test('nothing staged sends nothing and writes no list', async () => {
  const root = stagedSite([], [{ kind: 'photo', key: K1 }]);
  const lines = [];
  const run = async () => assert.fail('run called');
  const r = await uploadNotesMedia(root, { bucket: 'b', run, log: (l) => lines.push(l) });
  assert.deepEqual(r, { uploaded: [], failed: [] });
  assert.equal(existsSync(join(root, 'data', 'notes-media.json')), false);
  assert.equal(lines.length, 1);
});

test('a run that sends nothing leaves the list file alone', async () => {
  const root = stagedSite([K1], [{ kind: 'photo', key: K1 }], [K1]);
  const before = statSync(join(root, 'data', 'notes-media.json')).mtimeMs;
  await uploadNotesMedia(root, { bucket: 'b', run: async () => assert.fail('run called'), log: silent });
  assert.equal(statSync(join(root, 'data', 'notes-media.json')).mtimeMs, before);
});

test('cook notes media upload without --bucket prints usage and exits 1', () => {
  const root = mkdtempSync(join(tmpdir(), 'cook-notes-media-cli-'));
  const r = spawnSync(process.execPath, [join(here, '..', 'bin', 'cook.js'), 'notes', 'media', 'upload'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: cook notes media upload --bucket <name>/);
});
