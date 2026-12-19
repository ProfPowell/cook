/**
 * @file mastodon.js
 * @description One-time import of a Mastodon account export into the notes
 * archive. Reads outbox.json and actor.json from the unzipped export folder.
 * Keeps the owner's own public and unlisted posts and their thread
 * continuations; leaves out boosts, replies to others, direct and
 * followers-only posts. Node only.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readNotes, writeNotes, mergeNotes, noteYear } from './store.js';

const PUBLIC = new Set(['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public']);
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decode HTML entities once, in a single pass ("&amp;lt;" becomes "&lt;"). */
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') {
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  }
  return NAMED[e.toLowerCase()] ?? m;
});

const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decode(m[2] ?? m[3] ?? '') : '';
};

const isHttp = (url) => /^https?:\/\//i.test(url);

function readJson(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Could not find ${file}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Could not read ${file}: ${err.message}`);
  }
}

/** @returns {{actorId: string, activities: object[]}} */
export function readMastodonExport(dir) {
  const outbox = readJson(join(dir, 'outbox.json'));
  const actor = readJson(join(dir, 'actor.json'));
  if (!actor?.id) throw new Error(`Could not read ${join(dir, 'actor.json')}: no id`);
  const activities = Array.isArray(outbox?.orderedItems) ? outbox.orderedItems : null;
  if (!activities) throw new Error(`Could not read ${join(dir, 'outbox.json')}: no orderedItems list`);
  return { actorId: String(actor.id), activities };
}

/**
 * A post's HTML as plain text plus its links. Web links are written out in
 * full; mentions keep their @name and link to the profile; hashtags stay as
 * text (they are the note's tags).
 * @returns {{text: string, links: {url: string, text: string}[]}}
 */
export function htmlToText(html) {
  let out = '';
  const links = [];
  let anchor = null;
  for (const [token] of String(html).matchAll(/<[^>]*>|[^<]+/g)) {
    if (token[0] !== '<') {
      if (anchor) anchor.text += token;
      else out += decode(token);
      continue;
    }
    const name = /^<\/?\s*([a-z0-9]+)/i.exec(token)?.[1]?.toLowerCase();
    const closing = /^<\//.test(token);
    if (name === 'a' && !closing) {
      anchor = { href: attr(token, 'href'), cls: attr(token, 'class'), text: '' };
    } else if (name === 'a' && closing && anchor) {
      const shown = decode(anchor.text).trim();
      const { href, cls } = anchor;
      anchor = null;
      if (/\bhashtag\b/.test(cls) || !isHttp(href)) {
        out += shown;
      } else if (/\bmention\b/.test(cls)) {
        out += shown;
        if (!links.some((l) => l.url === href)) links.push({ url: href, text: shown });
      } else {
        out += href;
        if (!links.some((l) => l.url === href)) links.push({ url: href, text: href });
      }
    } else if (name === 'br') {
      if (anchor) anchor.text += ' ';
      else out += '\n';
    } else if (name === 'p' && closing) {
      out += '\n\n';
    }
  }
  const text = out.replace(/[ \t ]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text, links };
}

const statusId = (object) => String(object?.id ?? '').split('/').pop();

const isPublic = (object) => [].concat(object?.to ?? [], object?.cc ?? []).some((a) => PUBLIC.has(a));

/** @returns {string|null} why the post cannot become a note, or null */
function unreadable(object) {
  if (!/^\d+$/.test(statusId(object))) return 'no status id';
  if (Number.isNaN(Date.parse(object.published))) return 'no readable date';
  if (typeof object.content !== 'string') return 'no text';
  return null;
}

/** True when the activity is a Note the owner wrote (not a boost). */
const isOwnNote = (activity) => activity?.type === 'Create' && activity.object?.type === 'Note';

/**
 * @returns {object|null} a Note, or null when the activity is not one of the
 * owner's own public posts or cannot be read (importMastodon tells them apart)
 */
export function statusToNote(activity, { actorId }) {
  if (!isOwnNote(activity)) return null;
  const object = activity.object;
  if (unreadable(object) || !isPublic(object)) return null;
  if (object.inReplyTo && !String(object.inReplyTo).startsWith(`${actorId}/statuses/`)) return null;
  const { text: body, links } = htmlToText(object.content);
  const warning = typeof object.summary === 'string' && object.summary.trim() ? object.summary.trim() : '';
  const media = [];
  for (const m of Array.isArray(object.attachment) ? object.attachment : []) {
    const type = String(m?.mediaType ?? '');
    if (m?.type === 'Link' || !m?.url || !/^(image|video|audio)\//.test(type)) continue;
    media.push({
      kind: type === 'image/gif' ? 'gif' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'photo',
      file: String(m.url).replace(/^\/+/, ''),
      alt: typeof m.name === 'string' ? m.name : '',
    });
  }
  const tags = (Array.isArray(object.tag) ? object.tag : [])
    .filter((t) => t?.type === 'Hashtag' && typeof t.name === 'string')
    .map((t) => {
      const name = t.name.replace(/^#/, '');
      return body.match(new RegExp(`#(${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\b`, 'i'))?.[1] ?? name;
    });
  return {
    id: `mastodon:${statusId(object)}`,
    service: 'mastodon',
    date: new Date(object.published).toISOString(),
    text: warning ? `Content warning: ${warning}\n\n${body}` : body,
    links,
    tags: [...new Set(tags)],
    url: isHttp(String(object.url ?? '')) ? String(object.url) : '',
    media,
  };
}

/**
 * Import an unzipped Mastodon export into rootDir's data/notes. Safe to run twice.
 * @returns {{added: Object<string, number>, total: number, skipped: {id: string, why: string}[]}}
 */
export function importMastodon(rootDir, exportDir) {
  const { actorId, activities } = readMastodonExport(exportDir);
  const incoming = [];
  const skipped = [];
  for (const activity of activities) {
    if (!isOwnNote(activity)) continue;
    const why = unreadable(activity.object);
    if (why) {
      skipped.push({ id: statusId(activity.object) || '(no id)', why });
      continue;
    }
    const note = statusToNote(activity, { actorId });
    if (note) incoming.push(note);
  }
  const existing = readNotes(rootDir);
  const known = new Set(existing.map((n) => n.id));
  const added = {};
  for (const note of incoming) {
    if (known.has(note.id)) continue;
    known.add(note.id);
    const year = noteYear(note);
    added[year] = (added[year] || 0) + 1;
  }
  const merged = mergeNotes(existing, incoming);
  writeNotes(rootDir, merged);
  return { added, total: merged.length, skipped };
}
