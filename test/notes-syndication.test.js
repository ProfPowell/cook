import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSyndicatedUris } from '../scripts/social/notes/syndication.js';
import { syncNotes } from '../scripts/social/notes/bluesky.js';
import { readNotes, writeNotes } from '../scripts/social/notes/store.js';

const DID = 'did:plc:me';
const account = { service: 'bluesky', handle: 'me.bsky.social', did: DID, archive: true };
const uri = (k) => `at://${DID}/app.bsky.feed.post/${k}`;
const entry = (k) => ({
  post: { uri: uri(k), cid: `cid-${k}`, author: { did: DID, handle: 'me.bsky.social' }, record: { text: `post ${k}`, createdAt: '2024-03-10T10:00:00.000Z' } },
});
// stand-in fetch: one page, never touches the network
const oneFetch = (...entries) => async () => ({ ok: true, status: 200, json: async () => ({ feed: entries }) });
const site = (notes = [], syndication) => {
  const dir = mkdtempSync(join(tmpdir(), 'cook-syn-'));
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config/social.json'), JSON.stringify({ accounts: [account] }));
  if (notes.length) writeNotes(dir, notes);
  if (syndication !== undefined) {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data/syndication.json'), syndication);
  }
  return dir;
};
const list = (...uris) => JSON.stringify({ bluesky: uris.map((u, i) => ({ uri: u, page: `/notes/n-${i}/`, part: 1 })) }, null, 2) + '\n';
const bskyNote = (k) => ({ id: `bluesky:${uri(k)}`, service: 'bluesky', date: '2024-03-01T00:00:00.000Z', text: 'x', links: [], tags: [], url: `https://bsky.app/profile/${DID}/post/${k}`, media: [] });

test('readSyndicatedUris reads every listed uri; a missing file is an empty set', () => {
  const dir = site([], list(uri('a'), uri('b')));
  assert.deepEqual([...readSyndicatedUris(dir)].sort(), [uri('a'), uri('b')]);
  assert.equal(readSyndicatedUris(mkdtempSync(join(tmpdir(), 'cook-syn-'))).size, 0);
});

test('sync leaves out posts listed in data/syndication.json', async () => {
  const dir = site([], list(uri('b')));
  const [r] = await syncNotes(dir, { fetch: oneFetch(entry('a'), entry('b'), entry('c')), env: {} });
  assert.equal(r.added, 2);
  assert.equal(r.skipped, 1);
  assert.equal(r.replaced, 0);
  assert.ok(!readNotes(dir).some((n) => n.id === `bluesky:${uri('b')}`));
});

test('sync removes an archived note whose uri is now listed, outside the removal limit', async () => {
  const dir = site([bskyNote('a'), bskyNote('b')], list(uri('b')));
  const [r] = await syncNotes(dir, { fetch: oneFetch(entry('a'), entry('b')), env: {} });
  assert.equal(r.replaced, 1);
  assert.equal(r.removed, 0);
  assert.deepEqual(readNotes(dir).map((n) => n.id), [`bluesky:${uri('a')}`]);
});

test('a broken syndication file stops the sync without writing', async () => {
  const dir = site([bskyNote('a')], '{ nope');
  const [r] = await syncNotes(dir, { fetch: oneFetch(entry('z')), env: {} });
  assert.match(r.warning, /Could not read data\/syndication\.json/);
  assert.deepEqual(readNotes(dir).map((n) => n.id), [`bluesky:${uri('a')}`]);
  assert.ok(existsSync(join(dir, 'data/syndication.json')));
});
