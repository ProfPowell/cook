/**
 * @file store.js
 * @description Year-file store for the notes archive at data/notes/<year>.json,
 * each `{ "notes": [Note, ...] }`, newest first. Node only.
 */

import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const YEAR_FILE = /^(\d{4})\.json$/;

const notesDir = (rootDir) => join(rootDir, 'data', 'notes');

/** Newest first, then by id. */
const byNewest = (a, b) => {
  const ta = Date.parse(a.date);
  const tb = Date.parse(b.date);
  if (ta !== tb) return tb - ta;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** @returns {string} the UTC year of note.date, e.g. '2022' */
export function noteYear(note) {
  return String(new Date(note.date).getUTCFullYear());
}

/** @returns {object[]} every note in data/notes/<year>.json, newest first; [] when the folder is missing */
export function readNotes(rootDir) {
  let names;
  try {
    names = readdirSync(notesDir(rootDir));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Could not read ${notesDir(rootDir)}: ${err.message}`);
  }
  const notes = [];
  for (const name of names.filter((n) => YEAR_FILE.test(n)).sort()) {
    const file = join(notesDir(rootDir), name);
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || !Array.isArray(data.notes)) throw new Error('no "notes" array');
      notes.push(...data.notes);
    } catch (err) {
      throw new Error(`Could not read ${file}: ${err.message}`);
    }
  }
  return notes.sort(byNewest);
}

/**
 * Group by year and write each year file, only when its content changes.
 * A year file whose year has no notes left is deleted; nothing else is removed.
 * Throws, naming the note, for a note whose date is not a valid date.
 * @returns {{written: string[]}} paths of the files written
 */
export function writeNotes(rootDir, notes) {
  const years = new Map();
  for (const note of notes) {
    if (Number.isNaN(Date.parse(note && note.date))) {
      throw new Error(`Note ${note && note.id} has no valid date: ${JSON.stringify(note && note.date)}`);
    }
    const year = noteYear(note);
    if (!years.has(year)) years.set(year, []);
    years.get(year).push(note);
  }
  const written = [];
  mkdirSync(notesDir(rootDir), { recursive: true });
  for (const [year, list] of years) {
    const file = join(notesDir(rootDir), `${year}.json`);
    const body = `${JSON.stringify({ notes: list.sort(byNewest) }, null, 2)}\n`;
    let current = null;
    try { current = readFileSync(file, 'utf8'); } catch { /* new file */ }
    if (current === body) continue;
    writeFileSync(file, body);
    written.push(file);
  }
  for (const name of readdirSync(notesDir(rootDir))) {
    const m = YEAR_FILE.exec(name);
    if (m && !years.has(m[1])) rmSync(join(notesDir(rootDir), name));
  }
  return { written };
}

/** @returns {object[]} existing and incoming joined by id (incoming wins), newest first */
export function mergeNotes(existing, incoming) {
  const byId = new Map();
  for (const note of existing) byId.set(note.id, note);
  for (const note of incoming) byId.set(note.id, keepCopies(note, byId.get(note.id)));
  return [...byId.values()].sort(byNewest);
}

const COPY_FIELDS = ['key', 'type', 'width', 'height', 'poster'];

/** The old media entry for the same source: same cid, else same url, else same file (non-empty only). */
function sameSource(entry, olds) {
  for (const field of ['cid', 'url', 'file']) {
    if (!entry[field]) continue;
    const hit = olds.find((o) => o && o[field] === entry[field]);
    if (hit) return hit;
  }
  return null;
}

/** Carry the R2 copy fields of the existing note's media over to the incoming note's media. */
function keepCopies(note, previous) {
  if (!previous || !Array.isArray(note.media) || !Array.isArray(previous.media)) return note;
  const media = note.media.map((entry) => {
    if (!entry || entry.key) return entry;
    const old = sameSource(entry, previous.media);
    if (!old || !old.key) return entry;
    const out = { ...entry };
    for (const f of COPY_FIELDS) if (old[f] !== undefined) out[f] = old[f];
    return out;
  });
  return { ...note, media };
}
