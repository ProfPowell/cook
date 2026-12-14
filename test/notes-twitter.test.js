import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readTwitterExport, tweetToNote, importTwitter } from '../scripts/social/notes/twitter.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures-twitter-export');
const cli = join(here, '..', 'bin', 'cook.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'cook-twitter-'));

const exp = readTwitterExport(fixture);
const owner = { accountId: exp.accountId, username: exp.username };
const byId = (id) => exp.tweets.find((t) => t.id_str === id);
const note = (id) => tweetToNote(byId(id), owner);

test('readTwitterExport reads account and tweets', () => {
  assert.equal(exp.accountId, '111');
  assert.equal(exp.username, 'tester');
  assert.equal(exp.tweets.length, 13);
});

test('retweets and replies to others are not notes; thread replies are', () => {
  assert.equal(note('1002'), null);
  assert.equal(note('1003'), null);
  assert.equal(note('1004').id, 'twitter:1004');
  assert.equal(note('1004').text, '@tester and another thing on that.');
});

test('own post has id, url, service, ISO date', () => {
  const n = note('1001');
  assert.equal(n.id, 'twitter:1001');
  assert.equal(n.service, 'twitter');
  assert.equal(n.url, 'https://x.com/tester/status/1001');
  assert.equal(n.date, '2018-10-10T20:19:24.000Z');
  assert.equal(n.text, 'Just a plain post from me.');
});

test('entities are decoded once', () => {
  assert.equal(note('1006').text, 'Use <b> & <i> for Q&A \u{1F600}');
});

test('double-escaped entities are decoded exactly once', () => {
  assert.equal(note('1011').text, 'Escaped twice &lt;b&gt; &amp;');
});

test('a link repeated in entities is listed once', () => {
  assert.deepEqual(note('1012').links, [{ url: 'https://example.com/dup', text: 'example.com/dup' }]);
  assert.equal(note('1012').text, 'Twice https://example.com/dup https://example.com/dup');
});

test('text links are expanded and listed; unexpanded stay; quote link kept', () => {
  const n = note('1007');
  assert.equal(n.text, 'Read https://example.com/article now');
  assert.deepEqual(n.links, [{ url: 'https://example.com/article', text: 'example.com/article' }]);
  assert.equal(note('1008').text, 'Odd link https://t.co/nope99 here');
  assert.deepEqual(note('1008').links, []);
  assert.deepEqual(note('1005').links, [{ url: 'https://twitter.com/x/status/777', text: 'twitter.com/x/status/777' }]);
});

test('media link is removed and media listed', () => {
  const n = note('1009');
  assert.equal(n.text, 'Look at this');
  assert.deepEqual(n.media, [{ kind: 'photo', file: '1009-AbCdEf.jpg', alt: '' }]);
});

test('tags come from hashtags', () => {
  assert.deepEqual(note('1010').tags, ['webcomponents', 'CSS']);
});

test('a tweet without an id is not a note', () => {
  assert.equal(tweetToNote(exp.tweets.find((t) => !t.id_str), owner), null);
});

test('importTwitter writes year files, reports counts and skips; second run changes nothing', () => {
  const root = tmp();
  const first = importTwitter(root, fixture);
  assert.deepEqual(first.added, { 2018: 10 });
  assert.equal(first.total, 10);
  assert.equal(first.skipped.length, 1);
  assert.match(first.skipped[0].why, /id/);
  const file = join(root, 'data', 'notes', '2018.json');
  const mtime = statSync(file).mtimeMs;
  const body = readFileSync(file, 'utf8');
  const second = importTwitter(root, fixture);
  assert.deepEqual(second.added, {});
  assert.equal(second.total, 10);
  assert.equal(readFileSync(file, 'utf8'), body);
  assert.equal(statSync(file).mtimeMs, mtime);
  assert.deepEqual(readdirSync(join(root, 'data', 'notes')), ['2018.json']);
});

test('cook notes import-twitter prints counts and exits 0', () => {
  const root = tmp();
  const r = spawnSync('node', [cli, 'notes', 'import-twitter', fixture], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2018: 10/);
});

test('cook notes import-twitter with a missing dir exits 1', () => {
  const r = spawnSync('node', [cli, 'notes', 'import-twitter', join(tmp(), 'nope')], { cwd: tmp(), encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not find|No such|missing/i);
});

test('cook notes with no subcommand prints usage', () => {
  const r = spawnSync('node', [cli, 'notes'], { cwd: tmp(), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /import-twitter/);
});
