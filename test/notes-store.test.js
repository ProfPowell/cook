import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noteYear, readNotes, writeNotes, mergeNotes } from '../scripts/social/notes/store.js';

const note = (id, date, text = 't') => ({
  id, service: 'twitter', date, text, links: [], tags: [], url: `https://x.com/u/status/${id}`, media: [],
});

const tmp = () => mkdtempSync(join(tmpdir(), 'cook-notes-'));

test('noteYear is the UTC year of the date', () => {
  assert.equal(noteYear({ date: '2022-01-01T03:00:00.000Z' }), '2022');
  assert.equal(noteYear({ date: '2021-12-31T23:59:59.000Z' }), '2021');
});

test('writeNotes writes one file per year, newest first, pretty JSON with newline', () => {
  const dir = tmp();
  try {
    const a = note('1', '2021-05-01T00:00:00.000Z');
    const b = note('2', '2022-01-01T03:00:00.000Z');
    const c = note('3', '2022-06-01T00:00:00.000Z');
    const { written } = writeNotes(dir, [a, b, c]);
    assert.deepEqual(written.sort(), [join(dir, 'data/notes/2021.json'), join(dir, 'data/notes/2022.json')]);
    assert.equal(readFileSync(join(dir, 'data/notes/2021.json'), 'utf8'), `${JSON.stringify({ notes: [a] }, null, 2)}\n`);
    assert.equal(readFileSync(join(dir, 'data/notes/2022.json'), 'utf8'), `${JSON.stringify({ notes: [c, b] }, null, 2)}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('writeNotes breaks date ties by id', () => {
  const dir = tmp();
  try {
    const d = '2022-01-01T00:00:00.000Z';
    writeNotes(dir, [note('b', d), note('a', d)]);
    const got = JSON.parse(readFileSync(join(dir, 'data/notes/2022.json'), 'utf8')).notes.map((n) => n.id);
    assert.deepEqual(got, ['a', 'b']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('writing the same notes again writes nothing and leaves mtimes alone', () => {
  const dir = tmp();
  try {
    const notes = [note('1', '2021-05-01T00:00:00.000Z'), note('2', '2022-01-01T00:00:00.000Z')];
    writeNotes(dir, notes);
    const file = join(dir, 'data/notes/2021.json');
    const old = new Date('2020-01-01T00:00:00Z');
    utimesSync(file, old, old);
    const again = writeNotes(dir, notes);
    assert.deepEqual(again.written, []);
    assert.equal(statSync(file).mtimeMs, old.getTime());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readNotes reads year files newest first and ignores other files', () => {
  const dir = tmp();
  try {
    writeNotes(dir, [note('1', '2021-05-01T00:00:00.000Z'), note('2', '2022-01-01T00:00:00.000Z')]);
    writeFileSync(join(dir, 'data/notes/notes.json'), 'not json');
    writeFileSync(join(dir, 'data/notes/2022.json.bak'), 'not json');
    assert.deepEqual(readNotes(dir).map((n) => n.id), ['2', '1']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readNotes on a site with no notes folder is []', () => {
  const dir = tmp();
  try {
    assert.deepEqual(readNotes(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readNotes throws naming the file when one is unreadable', () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, 'data/notes'), { recursive: true });
    writeFileSync(join(dir, 'data/notes/2020.json'), '{oops');
    assert.throws(() => readNotes(dir), /2020\.json/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mergeNotes replaces by id, keeps the rest, newest first', () => {
  const old1 = note('1', '2021-01-01T00:00:00.000Z', 'old');
  const keep = note('2', '2022-01-01T00:00:00.000Z');
  const new1 = note('1', '2021-01-01T00:00:00.000Z', 'new');
  const added = note('3', '2023-01-01T00:00:00.000Z');
  const out = mergeNotes([old1, keep], [new1, added]);
  assert.deepEqual(out.map((n) => n.id), ['3', '2', '1']);
  assert.equal(out[2].text, 'new');
});

test('writeNotes deletes a year file whose year has no notes left, and only year files', () => {
  const dir = tmp();
  try {
    writeNotes(dir, [note('1', '2021-05-01T00:00:00.000Z'), note('2', '2022-05-01T00:00:00.000Z')]);
    writeFileSync(join(dir, 'data/notes/readme.json'), '{}');
    writeFileSync(join(dir, 'data/notes/2022.json.bak'), 'x');
    writeNotes(dir, [note('2', '2022-05-01T00:00:00.000Z')]);
    assert.throws(() => statSync(join(dir, 'data/notes/2021.json')));
    assert.ok(statSync(join(dir, 'data/notes/2022.json')));
    assert.ok(statSync(join(dir, 'data/notes/readme.json')));
    assert.ok(statSync(join(dir, 'data/notes/2022.json.bak')));
    assert.deepEqual(readNotes(dir).map((n) => n.id), ['2']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('writeNotes throws, naming the note, for an invalid date, and writes nothing', () => {
  const dir = tmp();
  try {
    assert.throws(
      () => writeNotes(dir, [note('ok', '2021-05-01T00:00:00.000Z'), note('bad-1', 'not a date')]),
      /bad-1/,
    );
    assert.throws(() => statSync(join(dir, 'data/notes/2021.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
