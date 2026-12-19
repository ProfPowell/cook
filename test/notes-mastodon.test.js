import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readMastodonExport, statusToNote, importMastodon } from '../scripts/social/notes/mastodon.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures-mastodon-export');
const cli = join(here, '..', 'bin', 'cook.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'cook-mastodon-'));

const exp = readMastodonExport(fixture);
const byId = (n) => exp.activities.find((a) => a.object?.id?.endsWith(`/statuses/${n}`));
const note = (n) => statusToNote(byId(n), exp);

test('readMastodonExport reads the actor and every activity', () => {
  assert.equal(exp.actorId, 'https://social.example/users/me');
  assert.equal(exp.activities.length, 8);
});

test('an own public post: id, service, date, url', () => {
  const n = note(101);
  assert.equal(n.id, 'mastodon:101');
  assert.equal(n.service, 'mastodon');
  assert.equal(n.date, '2023-02-03T04:05:06.000Z');
  assert.equal(n.url, 'https://social.example/@me/101');
});

test('text: paragraphs and line breaks kept, entities decoded once, links written out in full', () => {
  assert.equal(note(101).text,
    'Hello &lt;b&gt; world & https://www.example.com/a/very/long/path #CSS\n\nSecond @friend\nline');
});

test('links: the full address for a web link, the profile for a mention; hashtags are tags, not links', () => {
  assert.deepEqual(note(101).links, [
    { url: 'https://www.example.com/a/very/long/path', text: 'https://www.example.com/a/very/long/path' },
    { url: 'https://other.example/@friend', text: '@friend' },
  ]);
  assert.deepEqual(note(101).tags, ['CSS']);
});

test('media: photos and videos with their file and alt text; link attachments are not media', () => {
  assert.deepEqual(note(101).media, [
    { kind: 'photo', file: 'media_attachments/files/1/original/a.jpg', alt: 'A photo' },
    { kind: 'video', file: 'media_attachments/files/1/original/b.mp4', alt: '' },
  ]);
});

test('a thread continuation is kept; a reply to someone else, a boost, a DM and followers-only are not', () => {
  assert.equal(note(102).id, 'mastodon:102');
  assert.equal(note(103), null);
  assert.equal(statusToNote(exp.activities.find((a) => a.type === 'Announce'), exp), null);
  assert.equal(note(104), null);
  assert.equal(note(105), null);
});

test('an unlisted post is kept, and a content warning becomes its first line', () => {
  assert.equal(note(106).text, 'Content warning: spoilers\n\nUnlisted, behind a warning');
});

test('importMastodon writes year files, skips unreadable posts with a reason, and is safe to run twice', () => {
  const root = tmp();
  const first = importMastodon(root, fixture);
  assert.deepEqual(first.added, { 2023: 2, 2024: 1 });
  assert.equal(first.total, 3);
  assert.deepEqual(first.skipped, [{ id: '107', why: 'no readable date' }]);
  const files = readdirSync(join(root, 'data', 'notes')).sort();
  assert.deepEqual(files, ['2023.json', '2024.json']);
  const before = readFileSync(join(root, 'data', 'notes', '2023.json'), 'utf8');
  const again = importMastodon(root, fixture);
  assert.deepEqual(again.added, {});
  assert.equal(readFileSync(join(root, 'data', 'notes', '2023.json'), 'utf8'), before);
});

test('cook notes import-mastodon prints what it added', () => {
  const root = tmp();
  const r = spawnSync(process.execPath, [cli, 'notes', 'import-mastodon', fixture], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2023: 2 added/);
  assert.match(r.stdout, /3 notes in the archive/);
  assert.match(r.stdout, /107: no readable date/);
});

test('a missing export folder is a clear error', () => {
  assert.throws(() => readMastodonExport(join(tmp(), 'nope')), /Could not find .*outbox\.json/);
});
