/**
 * @file bluesky.js
 * @description Keep an account's Bluesky posts in the notes archive. Reads the
 * account's whole history (`getAuthorFeed`, by did) through an injected `fetch`,
 * turns the owner's own posts into notes, and merges them into data/notes.
 * Read-only against Bluesky. An archived note is removed only after every page
 * was read, and never more than `maxRemovals` at a time. Node only.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeAccounts } from '../accounts.js';
import { readNotes, writeNotes, mergeNotes } from './store.js';
import { readSyndicatedUris } from './syndication.js';

const FEED = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';
const REPOST = 'app.bsky.feed.defs#reasonRepost';
const str = (v) => (typeof v === 'string' ? v : '');
const didOfUri = (u) => (/^at:\/\/(did:[^/]+)\//.exec(str(u)) || [])[1] || '';

/** Cut the text into spans by UTF-8 byte offsets; links expand to full URLs. */
function applyFacets(text, facets) {
  const bytes = Buffer.from(text, 'utf8');
  const sorted = (Array.isArray(facets) ? facets : [])
    .filter((f) => f && f.index && Number.isInteger(f.index.byteStart) && Number.isInteger(f.index.byteEnd)
      && f.index.byteStart >= 0 && f.index.byteEnd > f.index.byteStart && f.index.byteEnd <= bytes.length)
    .sort((a, b) => a.index.byteStart - b.index.byteStart);
  const links = [];
  const tags = [];
  let out = '';
  let pos = 0;
  for (const f of sorted) {
    const { byteStart, byteEnd } = f.index;
    if (byteStart < pos) continue; // overlaps a facet already used
    const span = bytes.subarray(byteStart, byteEnd).toString('utf8');
    let shown = span;
    for (const feat of Array.isArray(f.features) ? f.features : []) {
      const type = feat && feat.$type;
      if (type === 'app.bsky.richtext.facet#link' && str(feat.uri)) {
        shown = feat.uri;
        links.push({ url: feat.uri, text: span });
      } else if (type === 'app.bsky.richtext.facet#mention' && str(feat.did)) {
        links.push({ url: `https://bsky.app/profile/${feat.did}`, text: span });
      } else if (type === 'app.bsky.richtext.facet#tag' && str(feat.tag)) {
        if (!tags.includes(feat.tag)) tags.push(feat.tag);
      }
    }
    out += bytes.subarray(pos, byteStart).toString('utf8') + shown;
    pos = byteEnd;
  }
  out += bytes.subarray(pos).toString('utf8');
  return { text: out, links, tags };
}

/** Image and video media from the post view embed, paired with the record's blob CIDs. */
function mediaOf(post) {
  const view = post.embed || {};
  const rec = (post.record && post.record.embed) || {};
  const media = [];
  const images = (v, r) => {
    const recImages = Array.isArray(r.images) ? r.images : [];
    (Array.isArray(v.images) ? v.images : []).forEach((img, i) => {
      const cid = str(recImages[i] && recImages[i].image && recImages[i].image.ref && recImages[i].image.ref.$link);
      media.push({ kind: 'photo', cid, url: str(img.fullsize), alt: str(img.alt), file: '' });
    });
  };
  const one = (v, r) => {
    if (v.$type === 'app.bsky.embed.images#view') images(v, r);
    else if (v.$type === 'app.bsky.embed.video#view') {
      media.push({ kind: 'video', cid: str(v.cid), url: str(v.playlist), alt: str(v.alt), file: '' });
    }
  };
  if (view.$type === 'app.bsky.embed.recordWithMedia#view') one(view.media || {}, rec.media || {});
  else one(view, rec);
  return media;
}

const GIF_HOSTS = new Set(['media.tenor.com', 'tenor.com', 'klipy.com', 'static.klipy.com', 'media.giphy.com', 'giphy.com']);
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };

/** Link cards, GIFs and quoted posts from the post view embed. */
function embedLinksOf(post) {
  const view = post.embed || {};
  const pieces = view.$type === 'app.bsky.embed.recordWithMedia#view' ? [view.media || {}, view.record || {}] : [view];
  const links = [];
  const media = [];
  for (const v of pieces) {
    if (v.$type === 'app.bsky.embed.external#view' && v.external && str(v.external.uri)) {
      const { uri, title } = v.external;
      links.push({ url: uri, text: str(title) || uri });
      if (GIF_HOSTS.has(hostOf(uri))) media.push({ kind: 'gif', cid: '', url: uri, alt: str(title), file: '' });
    } else {
      // a quote: `.record.uri` (record#view) or `.record.record.uri` (recordWithMedia#view)
      const r = v.record || {};
      const quoted = str(r.uri) || str(r.record && r.record.uri);
      const m = /^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(quoted);
      if (m) links.push({ url: `https://bsky.app/profile/${m[1]}/post/${m[2]}`, text: 'quoted post' });
    }
  }
  return { links, media };
}

/**
 * Turn one `getAuthorFeed` entry into a note.
 * @param {object} entry
 * @param {string} did the account's did
 * @returns {object | null} null for reposts, replies to others and anything unreadable
 */
export function blueskyEntryToNote(entry, did) {
  if (!entry || !did) return null;
  if (entry.reason && entry.reason.$type === REPOST) return null;
  const post = entry.post;
  if (!post || !str(post.uri) || !post.record) return null;
  if (!post.author || post.author.did !== did) return null;
  const rec = post.record;
  if (rec.reply) {
    const parent = (entry.reply && entry.reply.parent && entry.reply.parent.author && entry.reply.parent.author.did)
      || didOfUri(rec.reply.parent && rec.reply.parent.uri);
    if (parent !== did) return null;
  }
  const ms = Date.parse(str(rec.createdAt));
  if (Number.isNaN(ms)) return null;
  const rkey = post.uri.split('/').pop();
  if (!rkey) return null;
  const applied = applyFacets(str(rec.text), rec.facets);
  const { tags, links } = applied;
  let { text } = applied;
  const embedded = embedLinksOf(post);
  for (const l of embedded.links) {
    if (!links.some((x) => x.url === l.url)) links.push(l);
    if (!text.includes(l.url)) text += (text ? '\n' : '') + l.url;
  }
  return {
    id: `bluesky:${post.uri}`,
    service: 'bluesky',
    date: new Date(ms).toISOString(),
    text,
    links,
    tags,
    url: `https://bsky.app/profile/${did}/post/${rkey}`,
    media: [...mediaOf(post), ...embedded.media],
  };
}

async function getJson(url, { fetch: doFetch, timeoutMs }) {
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error(`Timed out after ${timeoutMs} ms: ${url}`));
    }, timeoutMs);
  });
  const work = (async () => {
    let res;
    try {
      res = await doFetch(url, { headers: { 'User-Agent': 'cook-ssg' }, signal: ctrl.signal });
    } catch (err) {
      throw new Error(`Request failed for ${url}: ${err && err.message ? err.message : err}`);
    }
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'error'} for ${url}`);
    try {
      return await res.json();
    } catch {
      throw new Error(`Bad JSON from ${url}`);
    }
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read the account's history and merge it into data/notes.
 * @returns {Promise<{added: number, updated: number, removed: number, skipped: number, replaced: number, complete: boolean, warning: string | null}>}
 */
export async function syncBluesky(rootDir, account, { fetch: doFetch = globalThis.fetch, maxPages = 50, maxRemovals = 10, timeoutMs = 5000 } = {}) {
  const result = { added: 0, updated: 0, removed: 0, skipped: 0, replaced: 0, complete: false, warning: null };
  const did = account && account.did;
  if (!did) {
    result.warning = `Bluesky account ${account && account.handle} needs a "did" in config/social.json to be archived`;
    return result;
  }

  // posts the site sent itself: read first, so a broken file stops the sync before any write
  const sent = readSyndicatedUris(rootDir);

  const fetched = new Map();
  let complete = false;
  let warning = null;
  let firstPageEmpty = false;
  const seen = new Set();
  let cursor = '';
  for (let page = 1; ; page++) {
    let url = `${FEED}?actor=${encodeURIComponent(did)}&filter=posts_and_author_threads&limit=100`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    let body;
    try {
      body = await getJson(url, { fetch: doFetch, timeoutMs });
      if (!body || typeof body !== 'object' || !Array.isArray(body.feed)) throw new Error(`Unexpected response shape from ${url}`);
    } catch (err) {
      warning = `Bluesky read stopped at page ${page}: ${err.message}`;
      break;
    }
    if (page === 1 && body.feed.length === 0) firstPageEmpty = true;
    for (const e of body.feed) {
      const note = blueskyEntryToNote(e, did);
      if (!note) continue;
      if (sent.has(note.id.slice('bluesky:'.length))) result.skipped++;
      else fetched.set(note.id, note);
    }
    const next = str(body.cursor);
    if (!next) { complete = true; break; }
    if (seen.has(next)) { warning = `Bluesky read stopped at page ${page}: the cursor repeated`; break; }
    seen.add(next);
    if (page >= maxPages) { warning = `Bluesky history is longer than ${maxPages} pages; read the first ${maxPages} only`; break; }
    cursor = next;
  }

  const existing = readNotes(rootDir);
  // archived notes the site sent are replaced, not "missing": outside the removal limit
  const replacedIds = new Set(existing.filter((n) => n.service === 'bluesky' && sent.has(n.id.slice('bluesky:'.length))).map((n) => n.id));
  const mine = existing.filter((n) => n.service === 'bluesky' && didOfUri(n.id.slice('bluesky:'.length)) === did && !replacedIds.has(n.id));
  let missing = [];
  if (complete) {
    missing = mine.filter((n) => !fetched.has(n.id));
    if (firstPageEmpty && mine.length > 0) {
      complete = false;
      missing = [];
      warning = `Bluesky answered with no posts, but ${mine.length} are archived; keeping them`;
    } else if (missing.length > maxRemovals) {
      complete = false;
      warning = `${missing.length} archived Bluesky notes are missing from Bluesky, more than the ${maxRemovals} allowed in one run; keeping them`;
      missing = [];
    }
  }

  const before = new Map(existing.map((n) => [n.id, JSON.stringify(n)]));
  for (const [id, note] of fetched) {
    if (!before.has(id)) result.added++;
    else if (before.get(id) !== JSON.stringify(note)) result.updated++;
  }
  const drop = new Set([...missing.map((n) => n.id), ...replacedIds]);
  const merged = mergeNotes(existing, [...fetched.values()]).filter((n) => !drop.has(n.id));
  writeNotes(rootDir, merged);
  result.removed = missing.length;
  result.replaced = replacedIds.size;
  result.complete = complete;
  result.warning = warning;
  return result;
}

const offline = (env) => {
  const v = env.COOK_OFFLINE;
  return !!v && v !== '0' && v.toLowerCase() !== 'false';
};

/**
 * Sync every Bluesky account in config/social.json marked `archive: true`.
 * @returns {Promise<object[]>} one result per account (with `handle`), or one skipped entry offline; [] when none
 */
export async function syncNotes(rootDir, { fetch: doFetch = globalThis.fetch, env = process.env } = {}) {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(join(rootDir, 'config', 'social.json'), 'utf8'));
  } catch { /* no config: nothing to archive */ }
  const accounts = normalizeAccounts(raw).all.filter((a) => a.service === 'bluesky' && a.archive === true);
  if (accounts.length === 0) return [];
  if (offline(env)) {
    return [{ skipped: true, added: 0, updated: 0, removed: 0, complete: false, warning: 'COOK_OFFLINE is set; the notes archive was not synced' }];
  }
  const results = [];
  for (const account of accounts) {
    let r;
    try {
      r = await syncBluesky(rootDir, account, { fetch: doFetch });
    } catch (err) {
      r = { added: 0, updated: 0, removed: 0, skipped: 0, replaced: 0, complete: false, warning: `Notes sync failed for ${account.handle}: ${err.message}` };
    }
    results.push({ handle: account.handle, ...r });
  }
  return results;
}
