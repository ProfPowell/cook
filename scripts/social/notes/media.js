/**
 * @file media.js
 * @description Copies the notes archive's media out of the exports (Mastodon, Twitter) and
 * off Bluesky into the staging folder .notes-media/, each file stripped of its location and
 * named by its content, and records key, type, width, height and poster on the media entry.
 * A later step uploads the staging folder. Node only.
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { readNotes, writeNotes } from './store.js';
import { stripLocation } from './strip-location.js';

export const MEDIA_DIR = '.notes-media';

const FETCH_HOSTS = new Set(['cdn.bsky.app', 'video.bsky.app', 'media.tenor.com', 'static.klipy.com']);
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BYTES = 100 * 1024 * 1024;
// ffmpeg's download of a Bluesky video: each read times out like a fetch (microseconds), the
// output stops at the cap, only https (and the HLS parts it is made of) is opened, never a
// local file, and the whole run is killed after three minutes (inside the four a site's
// build gives the media step). A still frame is killed after two.
const VIDEO_INPUT = ['-rw_timeout', String(FETCH_TIMEOUT_MS * 1000), '-protocol_whitelist', 'https,tls,tcp,hls,crypto'];
const VIDEO_OUTPUT = ['-fs', String(MAX_BYTES)];
const VIDEO_TIMEOUT_MS = 3 * 60 * 1000;
const POSTER_TIMEOUT_MS = 2 * 60 * 1000;
// ISO box files that are photos, not MP4s.
const IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'mif1']);
const MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4' };

/** @returns {string} 'notes/<first 16 hex of the bytes' SHA-256>.<ext>' */
export function mediaKey(bytes, ext) {
  return `notes/${hash16(bytes)}.${ext}`;
}

const hash16 = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

/**
 * A run of a command: `{code}`, with `code: null` when the command is not installed.
 * Past `timeoutMs` the command is killed and resolves `{code: 1, timedOut: true}`.
 */
function run(cmd, args, { stdout = false, timeoutMs = 0 } = {}) {
  return new Promise((done) => {
    let out = '';
    let child;
    let timedOut = false;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', stdout ? 'pipe' : 'ignore', 'ignore'] });
    } catch {
      done({ code: null, out });
      return;
    }
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs) : null;
    if (stdout) child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); done({ code: null, out }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      done(timedOut ? { code: 1, out, timedOut } : { code: code ?? 1, out });
    });
  });
}

const DEFAULT_TOOLS = {
  ffmpeg: (args, { timeoutMs } = {}) => run('ffmpeg', ['-v', 'error', '-y', ...args], { timeoutMs }),
  async ffprobe(file) {
    const { code, out } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', file], { stdout: true });
    if (code !== 0) return null;
    try {
      const s = JSON.parse(out).streams?.[0];
      return s && s.width > 0 && s.height > 0 ? { width: s.width, height: s.height } : null;
    } catch {
      return null;
    }
  },
};

/** The extension the bytes are, from their first bytes, or null. */
function extOf(b) {
  const at = (sig, from = 0) => b.length >= from + sig.length && sig.every((v, i) => b[from + i] === v);
  const text = (s, from = 0) => at([...s].map((c) => c.charCodeAt(0)), from);
  if (at([0xff, 0xd8, 0xff])) return 'jpg';
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (text('GIF87a') || text('GIF89a')) return 'gif';
  if (text('RIFF') && text('WEBP', 8)) return 'webp';
  if (text('ftyp', 4)) return b.length >= 12 && IMAGE_BRANDS.has(String.fromCharCode(...b.subarray(8, 12))) ? null : 'mp4';
  return null;
}

/** Width and height from a PNG, GIF or JPEG header, or null. */
function headerSize(b, ext) {
  const be16 = (i) => (b[i] << 8) | b[i + 1];
  const be32 = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  let size = null;
  if (ext === 'png' && b.length >= 24) size = { width: be32(16), height: be32(20) };
  else if (ext === 'gif' && b.length >= 10) size = { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
  else if (ext === 'jpg') {
    let i = 2;
    while (i + 9 < b.length && b[i] === 0xff) {
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        size = { width: be16(i + 7), height: be16(i + 5) };
        break;
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m === 0xda || m === 0xd9) break;
      i += 2 + be16(i + 2);
    }
  }
  return size && size.width > 0 && size.height > 0 ? size : null;
}

/** The body, read up to MAX_BYTES; throws past it. */
async function readCapped(res) {
  const said = Number(res.headers.get('content-length'));
  if (said > MAX_BYTES) throw new Error(`too big (${said} bytes)`);
  if (!res.body || !res.body.getReader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error(`too big (over ${MAX_BYTES} bytes)`);
    return bytes;
  }
  const reader = res.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`too big (over ${MAX_BYTES} bytes)`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** The URL, if it is https on a host we fetch from; else throws saying why. */
function allowedUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(`not a URL: ${raw}`); }
  if (url.protocol !== 'https:') throw new Error(`not https: ${raw}`);
  if (!FETCH_HOSTS.has(url.hostname)) throw new Error(`not an allowed host: ${url.hostname}`);
  return url;
}

const isHlsVideo = (url) => url.pathname.endsWith('.m3u8') || url.hostname === 'video.bsky.app';

/** Write whole or not at all: a staged file that exists is trusted as complete. */
function writeStaged(file, bytes) {
  const part = `${file}.part`;
  writeFileSync(part, bytes);
  renameSync(part, file);
}

/** Skip reason, as an error the entry loop records. */
class Skip extends Error {}

/** `{bytes, imageOnly?}` of a media entry, from the export folders, a fetch, or ffmpeg; imageOnly for a fetched photo or GIF. */
async function sourceBytes(note, entry, opts, scratch) {
  if (note.service === 'mastodon' || note.service === 'twitter') {
    const folder = opts[note.service];
    if (!folder) throw new Skip('no export folder given');
    if (!entry.file) throw new Skip('no file named');
    let file;
    if (note.service === 'mastodon') {
      const base = resolve(folder);
      file = resolve(base, entry.file);
      if (!file.startsWith(base + sep)) throw new Skip(`file outside the export: ${entry.file}`);
    } else {
      const media = basename(resolve(folder)) === 'tweets_media' ? folder : join(folder, 'data', 'tweets_media');
      const name = basename(entry.file);
      file = join(media, entry.kind === 'gif' ? name.replace(/\.[^.]*$/, '') + '.mp4' : name);
    }
    try {
      return { bytes: readFileSync(file) };
    } catch (err) {
      throw new Skip(err.code === 'ENOENT' ? `file not found: ${file}` : `could not read ${file}: ${err.message}`);
    }
  }
  if (note.service === 'bluesky') {
    if (!entry.url) throw new Skip('no url');
    let url;
    try { url = allowedUrl(entry.url); } catch (err) { throw new Skip(err.message); }
    if (isHlsVideo(url)) {
      if (!opts.tools.ffmpeg) throw new Skip('needs ffmpeg');
      const out = scratch('video.mp4');
      const { code, timedOut } = await opts.tools.ffmpeg(
        [...VIDEO_INPUT, '-i', url.href, '-c', 'copy', ...VIDEO_OUTPUT, out], { timeoutMs: VIDEO_TIMEOUT_MS });
      if (code === null || code === undefined) throw new Skip('needs ffmpeg');
      if (timedOut) throw new Skip('ffmpeg timed out copying the video');
      if (code !== 0 || !existsSync(out)) throw new Skip(`ffmpeg could not copy the video (exit ${code})`);
      // -fs stops the copy at the cap, so a file that reached it was cut short.
      if (statSync(out).size >= MAX_BYTES) throw new Skip(`too big (${MAX_BYTES} bytes or more)`);
      return { bytes: readFileSync(out) };
    }
    if (!opts.fetch) throw new Skip('no fetch available');
    let res;
    try {
      res = await opts.fetch(url.href, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (err) {
      throw new Skip(`fetch failed: ${err.message}`);
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new Skip(`redirect not followed (${res.status || 'opaque'})`);
    }
    if (!res.ok) throw new Skip(`HTTP ${res.status}`);
    const type = res.headers.get('content-type') || '';
    if (!/^image\//i.test(type)) throw new Skip(`not an image (${type || 'no Content-Type'})`);
    try { return { bytes: await readCapped(res), imageOnly: true }; } catch (err) { throw new Skip(err.message); }
  }
  throw new Skip(`unknown service: ${note.service}`);
}

/** The still frame for a staged video, made once; its key, or null without ffmpeg. */
async function stillFrame(videoPath, posterKey, root, opts, scratch) {
  const dest = join(root, MEDIA_DIR, posterKey);
  if (existsSync(dest)) return posterKey;
  if (!opts.tools.ffmpeg) return null;
  const out = scratch('poster.jpg');
  const { code } = await opts.tools.ffmpeg(['-i', videoPath, '-frames:v', '1', out], { timeoutMs: POSTER_TIMEOUT_MS });
  if (code !== 0 || !existsSync(out)) return null;
  writeStaged(dest, stripLocation(readFileSync(out)));
  return posterKey;
}

/** Stage one media entry; the entry with its copy fields. */
async function collectEntry(note, entry, root, opts, scratch) {
  const source = await sourceBytes(note, entry, opts, scratch);
  const bytes = stripLocation(new Uint8Array(source.bytes));
  const ext = extOf(bytes);
  if (!ext) throw new Skip('not a JPEG, PNG, GIF, WebP or MP4');
  if (source.imageOnly && ext === 'mp4') throw new Skip('not a photo or GIF: the reply is a video');
  const hash = hash16(bytes);
  const key = `notes/${hash}.${ext}`;
  const file = join(root, MEDIA_DIR, key);
  if (!existsSync(file)) writeStaged(file, bytes);
  const out = { ...entry, key, type: MIME[ext] };
  const size = (opts.tools.ffprobe && await opts.tools.ffprobe(file)) || headerSize(bytes, ext);
  if (size) { out.width = size.width; out.height = size.height; }
  if (ext === 'mp4') {
    const poster = await stillFrame(file, `notes/${hash}.poster.jpg`, root, opts, scratch);
    if (poster) out.poster = poster;
  }
  return out;
}

/**
 * Copy every notes media entry without a `key` into .notes-media/<key> and record
 * key, type, width, height (when known) and poster on it. Year files are written only
 * when an entry changed. A source that is not given or cannot be read skips the entry.
 * @param {string} rootDir
 * @param {{mastodon?: string, twitter?: string, fetch?: Function, log?: (line: string) => void,
 *   tools?: {ffmpeg?: (args: string[]) => Promise<{code: number|null}>,
 *            ffprobe?: (file: string) => Promise<{width: number, height: number}|null>}}} [options]
 *   `tools` defaults to spawning ffmpeg and ffprobe; a tool left out of a given `tools`, or
 *   one that resolves `{code: null}`, is not available.
 * @returns {Promise<{added: number, skipped: {id: string, reason: string}[]}>} added counts entries
 */
export async function collectNotesMedia(rootDir, options = {}) {
  const opts = {
    mastodon: options.mastodon,
    twitter: options.twitter,
    fetch: options.fetch ?? globalThis.fetch,
    tools: options.tools ?? DEFAULT_TOOLS,
  };
  const log = options.log ?? ((line) => console.warn(line));
  const notes = readNotes(rootDir);
  const skipped = [];
  let added = 0;
  let tmp = null;
  let made = 0;
  /** A fresh path in a temporary folder, removed when the run ends. */
  const scratch = (name) => {
    tmp = tmp ?? mkdtempSync(join(tmpdir(), 'cook-notes-media-'));
    return join(tmp, `${++made}-${name}`);
  };
  try {
    for (const note of notes) {
      if (!Array.isArray(note.media)) continue;
      for (let i = 0; i < note.media.length; i++) {
        const entry = note.media[i];
        if (!entry || entry.key) continue;
        try {
          mkdirSync(join(rootDir, MEDIA_DIR, 'notes'), { recursive: true });
          note.media[i] = await collectEntry(note, entry, rootDir, opts, scratch);
          added++;
        } catch (err) {
          const reason = err instanceof Skip ? err.message : `failed: ${err.message}`;
          skipped.push({ id: note.id, reason });
          log(`notes media: skipped ${note.id}: ${reason}`);
        }
      }
    }
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  if (added) writeNotes(rootDir, notes);
  return { added, skipped };
}

const UPLOAD_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', m4a: 'audio/mp4', mp3: 'audio/mpeg',
};
const LIST_FILE = ['data', 'notes-media.json'];

/** Run `npx wrangler <args>`; `{code, stderr}`, with `code: null` when it cannot start. */
function runWrangler(args) {
  return new Promise((done) => {
    let stderr = '';
    let child;
    try {
      child = spawn('npx', ['wrangler', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      done({ code: null, stderr: err.message });
      return;
    }
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => done({ code: null, stderr: err.message }));
    child.on('close', (code) => done({ code: code ?? 1, stderr }));
  });
}

function readUploadList(rootDir) {
  const file = join(rootDir, ...LIST_FILE);
  if (!existsSync(file)) return [];
  let list;
  try { list = JSON.parse(readFileSync(file, 'utf8')).uploaded; } catch (err) {
    throw new Error(`Could not read data/notes-media.json: ${err.message}`);
  }
  return Array.isArray(list) ? list : [];
}

// Puts that fail this many times in a row with the same error stop the upload.
const SAME_FAILURE_LIMIT = 3;

function writeUploadList(rootDir, listed) {
  mkdirSync(join(rootDir, 'data'), { recursive: true });
  writeFileSync(join(rootDir, ...LIST_FILE), JSON.stringify({ uploaded: [...listed].sort() }, null, 2) + '\n');
}

/**
 * Send the staged notes media that notes reference and the upload list
 * (data/notes-media.json) does not have to the R2 bucket, one wrangler put each. A key that
 * is referenced but not staged is skipped with a log line. The list is rewritten after each
 * put that succeeds, so a run that is killed keeps what it sent. The loop stops when wrangler
 * cannot run at all (code null), or after three failures in a row with the same error; the
 * keys left are reported as failed with the reason 'not tried'.
 * @param {string} rootDir
 * @param {{bucket: string, run?: (args: string[]) => Promise<{code: number|null, stderr: string}>,
 *   log?: (line: string) => void}} options  `run` defaults to `npx wrangler`.
 * @returns {Promise<{uploaded: string[], failed: {key: string, reason: string}[]}>}
 */
export async function uploadNotesMedia(rootDir, { bucket, run = runWrangler, log = () => {} } = {}) {
  const listed = new Set(readUploadList(rootDir));
  const wanted = new Set();
  for (const note of readNotes(rootDir)) {
    for (const entry of Array.isArray(note.media) ? note.media : []) {
      for (const key of [entry?.key, entry?.poster]) if (typeof key === 'string' && key) wanted.add(key);
    }
  }
  const uploaded = [];
  const failed = [];
  let stop = null;
  let last = null;
  let same = 0;
  const notTried = [];
  for (const key of [...wanted].sort()) {
    if (listed.has(key)) continue;
    const file = join(rootDir, MEDIA_DIR, key);
    if (!existsSync(file)) { log(`notes media: ${key} is not staged; skipped`); continue; }
    if (stop) { notTried.push(key); continue; }
    const type = UPLOAD_TYPES[extname(key).slice(1).toLowerCase()];
    if (!type) { failed.push({ key, reason: 'unknown file type' }); log(`notes media: ${key}: unknown file type`); continue; }
    let result;
    try {
      result = await run(['r2', 'object', 'put', `${bucket}/${key}`, '--file', file, '--content-type', type, '--remote']);
    } catch (err) {
      result = { code: null, stderr: err.message };
    }
    if (result?.code === 0) {
      uploaded.push(key);
      listed.add(key);
      writeUploadList(rootDir, listed);
      last = null;
      same = 0;
    } else {
      const code = result ? result.code : null;
      const reason = (result?.stderr || '').trim() || (code === null ? 'wrangler could not run' : `exit ${code}`);
      failed.push({ key, reason });
      log(`notes media: ${key} not uploaded: ${reason}`);
      same = reason === last ? same + 1 : 1;
      last = reason;
      if (code === null) stop = reason;
      else if (same >= SAME_FAILURE_LIMIT) stop = `${reason} (${same} times in a row)`;
    }
  }
  if (stop) {
    for (const key of notTried) failed.push({ key, reason: 'not tried' });
    log(`[notes] stopping upload: ${stop}; ${notTried.length} not tried`);
  }
  return { uploaded, failed };
}
