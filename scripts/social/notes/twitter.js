/**
 * @file twitter.js
 * @description One-time import of a Twitter export into the notes archive.
 * Reads data/tweets.js and data/account.js from the export folder. Node only.
 */

import { readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { readNotes, writeNotes, mergeNotes, noteYear } from './store.js';

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

/** Decode once, in a single pass, so "&amp;lt;" becomes "&lt;" and not "<". */
const decode = (s) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, (m) => ENTITIES[m]);

/** Parse `window.YTD.<name>.part0 = [...]`. */
function readYtd(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Could not find ${file}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
  }
  const start = raw.indexOf('[');
  if (start === -1) throw new Error(`Could not read ${file}: no list found`);
  try {
    return JSON.parse(raw.slice(start));
  } catch (err) {
    throw new Error(`Could not read ${file}: ${err.message}`);
  }
}

/** @returns {{accountId: string, username: string, tweets: object[]}} */
export function readTwitterExport(dir) {
  const account = readYtd(join(dir, 'data', 'account.js'))[0]?.account;
  if (!account?.accountId || !account?.username) {
    throw new Error(`Could not read ${join(dir, 'data', 'account.js')}: no accountId and username`);
  }
  const tweets = readYtd(join(dir, 'data', 'tweets.js')).map((entry) => entry?.tweet).filter(Boolean);
  return { accountId: String(account.accountId), username: account.username, tweets };
}

/** True for retweets and replies to other accounts. */
function notOwnPost(tweet, accountId) {
  if (tweet.retweeted_status || /^RT @/.test(tweet.full_text || '')) return true;
  return Boolean(tweet.in_reply_to_status_id_str)
    && String(tweet.in_reply_to_user_id_str) !== String(accountId);
}

/** @returns {string|null} why the tweet cannot become a note, or null */
function unreadable(tweet) {
  if (!tweet.id_str || !/^\d+$/.test(String(tweet.id_str))) return 'no tweet id';
  if (Number.isNaN(Date.parse(tweet.created_at))) return 'no readable date';
  if (typeof tweet.full_text !== 'string') return 'no text';
  return null;
}

/**
 * @returns {object|null} a Note, or null when the tweet is not one of the owner's
 * own posts or cannot be read (importTwitter tells the two apart)
 */
export function tweetToNote(tweet, { accountId, username }) {
  if (!tweet || unreadable(tweet) || notOwnPost(tweet, accountId)) return null;
  const id = String(tweet.id_str);
  let text = decode(tweet.full_text);
  const links = [];
  for (const u of tweet.entities?.urls || []) {
    if (!u.url || !u.expanded_url) continue;
    text = text.split(u.url).join(u.expanded_url);
    if (links.some((l) => l.url === u.expanded_url)) continue;
    links.push({ url: u.expanded_url, text: u.display_url || u.expanded_url });
  }
  const media = [];
  for (const m of tweet.extended_entities?.media || []) {
    if (m.url) text = text.split(m.url).join('');
    if (!m.media_url_https) continue;
    media.push({
      kind: m.type === 'animated_gif' ? 'gif' : m.type === 'video' ? 'video' : 'photo',
      file: `${id}-${basename(new URL(m.media_url_https).pathname)}`,
      alt: '',
    });
  }
  for (const m of tweet.entities?.media || []) {
    if (m.url) text = text.split(m.url).join('');
  }
  return {
    id: `twitter:${id}`,
    service: 'twitter',
    date: new Date(tweet.created_at).toISOString(),
    text: text.replace(/[ \t]+$/gm, '').trim(),
    links,
    tags: (tweet.entities?.hashtags || []).map((h) => h.text).filter(Boolean),
    url: `https://x.com/${username}/status/${id}`,
    media,
  };
}

/**
 * Import an export folder into rootDir's data/notes. Safe to run twice.
 * @returns {{added: Object<string, number>, total: number, skipped: {id: string, why: string}[]}}
 */
export function importTwitter(rootDir, exportDir) {
  const { accountId, username, tweets } = readTwitterExport(exportDir);
  const incoming = [];
  const skipped = [];
  for (const tweet of tweets) {
    const why = unreadable(tweet);
    if (why) {
      skipped.push({ id: tweet.id_str ? String(tweet.id_str) : '(no id)', why });
      continue;
    }
    const note = tweetToNote(tweet, { accountId, username });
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
