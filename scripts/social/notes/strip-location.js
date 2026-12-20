// Copied from Vanilla Press src/media/strip-location.js; keep the two in step.
/**
 * Removes the metadata that can say where a photo was taken before it is stored: Exif
 * (GPS among it), XMP, IPTC and PNG text. A phone photo's turn (Exif Orientation) is kept,
 * so it still shows the right way up; colour profiles and the image itself are untouched.
 * JPEG, PNG, WebP, and the ISO box formats (MP4, M4V, M4A video and sound, AVIF photos), where
 * the place is blanked where it sits so no offset in the file moves; anything else comes back
 * as it is. Never throws: a file it
 * cannot follow to the end keeps what it could read cleanly, less the metadata found.
 * Browser-safe: no node: imports.
 * @module strip-location
 */

const be16 = (b, at) => (b[at] << 8) | b[at + 1];
const be32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const le32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
// A real copy: a Node Buffer's slice() is a view, and writing to it would change the caller's bytes.
const copyOf = (b) => Uint8Array.prototype.slice.call(b);
const ascii = (b, at, len) => String.fromCharCode(...b.subarray(at, at + len));
const startsWith = (b, sig) => b.length >= sig.length && sig.every((v, i) => b[i] === v);

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @returns {Uint8Array} the same bytes when there was nothing to remove
 */
export function stripLocation(bytes) {
  try {
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return stripJpeg(bytes);
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return stripPng(bytes);
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return stripWebp(bytes);
    if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') return stripIsoBmff(bytes);
  } catch {
    // Unreadable as its type: stored as given, like any file the browser cannot show.
  }
  return bytes;
}

/** The Orientation (2-8) in an Exif APP1 payload ("Exif\0\0" + TIFF), or null. */
function exifOrientation(p) {
  if (p.length < 14 || ascii(p, 0, 6) !== 'Exif\0\0') return null;
  const t = 6;
  const little = p[t] === 0x49 && p[t + 1] === 0x49;
  if (!little && !(p[t] === 0x4d && p[t + 1] === 0x4d)) return null;
  const r16 = (o) => (t + o + 2 <= p.length ? (little ? p[t + o] | (p[t + o + 1] << 8) : be16(p, t + o)) : null);
  const r32 = (o) => (t + o + 4 <= p.length ? (little ? le32(p, t + o) : be32(p, t + o)) : null);
  const ifd = r32(4);
  const count = ifd == null ? null : r16(ifd);
  if (count == null) return null;
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    if (r16(e) === 0x0112 && r16(e + 2) === 3) {
      const v = r16(e + 8);
      return v >= 2 && v <= 8 ? v : null;
    }
  }
  return null;
}

/** An APP1 segment holding a big-endian Exif with Orientation alone. */
function orientationSegment(v) {
  return Uint8Array.from([
    0xff, 0xe1, 0, 34,
    0x45, 0x78, 0x69, 0x66, 0, 0, // Exif\0\0
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8, // MM, 42, IFD0 at 8
    0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, v, 0, 0, // one entry: Orientation, SHORT, 1, v
    0, 0, 0, 0, // no next IFD
  ]);
}

// APP1 (Exif, XMP) and APP13 (Photoshop IPTC) can carry where a photo was taken.
const JPEG_DROP = new Set([0xe1, 0xed]);

function stripJpeg(b) {
  const n = b.length;
  const parts = [b.subarray(0, 2)];
  let insertAt = 1;
  let orientation = null;
  let dropped = false;
  let i = 2;
  while (i < n) {
    if (b[i] !== 0xff) { parts.push(b.subarray(i)); break; }
    let j = i;
    while (j < n && b[j] === 0xff) j++;
    if (j >= n) { parts.push(b.subarray(i)); break; }
    const marker = b[j];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { parts.push(b.subarray(i, j + 1)); i = j + 1; continue; }
    if (marker === 0xd9 || j + 3 > n) { parts.push(b.subarray(i)); break; }
    const end = j + 1 + be16(b, j + 1);
    const drop = JPEG_DROP.has(marker);
    if (end > n) {
      if (drop) dropped = true; else parts.push(b.subarray(i));
      break;
    }
    if (drop) {
      dropped = true;
      if (marker === 0xe1 && orientation == null) orientation = exifOrientation(b.subarray(j + 3, end));
    } else {
      parts.push(b.subarray(i, end));
      if (marker === 0xe0 && insertAt === parts.length - 1) insertAt = parts.length;
    }
    i = end;
    if (marker === 0xda) { parts.push(b.subarray(i)); break; } // the scan: image data to the end
  }
  if (!dropped) return b;
  if (orientation) parts.splice(insertAt, 0, orientationSegment(orientation));
  return concat(parts);
}

// eXIf is Exif; tEXt, zTXt and iTXt hold XMP and free text such as a place name.
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt']);

function stripPng(b) {
  const parts = [b.subarray(0, 8)];
  let dropped = false;
  let i = 8;
  while (i < b.length) {
    if (i + 8 > b.length) { parts.push(b.subarray(i)); break; }
    const type = ascii(b, i + 4, 4);
    const end = i + 12 + be32(b, i);
    const drop = PNG_DROP.has(type);
    if (drop) dropped = true;
    if (end > b.length) { if (!drop) parts.push(b.subarray(i)); break; }
    if (!drop) parts.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }
  return dropped ? concat(parts) : b;
}

const WEBP_DROP = new Set(['EXIF', 'XMP ']);
const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;

function stripWebp(b) {
  const parts = [];
  let dropped = false;
  let i = 12;
  while (i < b.length) {
    if (i + 8 > b.length) { parts.push(b.subarray(i)); break; }
    const type = ascii(b, i, 4);
    const size = le32(b, i + 4);
    const end = i + 8 + size + (size % 2);
    const drop = WEBP_DROP.has(type);
    if (drop) dropped = true;
    if (end > b.length) { if (!drop) parts.push(b.subarray(i)); break; }
    if (!drop) {
      const piece = b.subarray(i, end);
      if (type === 'VP8X' && size >= 1) {
        const copy = copyOf(piece);
        copy[8] &= ~(VP8X_EXIF | VP8X_XMP);
        parts.push(copy);
      } else parts.push(piece);
    }
    i = end;
  }
  if (!dropped) return b;
  const body = concat(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(b.subarray(0, 12));
  out.set(body, 12);
  const size = 4 + body.length;
  out[4] = size & 255; out[5] = (size >> 8) & 255; out[6] = (size >> 16) & 255; out[7] = (size >>> 24) & 255;
  return out;
}

// --- ISO base media files: MP4, M4V, M4A, AVIF ---

/** Each box from `start` to `end`: its type, where it starts, where its contents start and where it ends. */
function* isoBoxes(b, start, end) {
  let at = start;
  while (at + 8 <= end) {
    let size = be32(b, at);
    let head = 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = be32(b, at + 8) * 2 ** 32 + be32(b, at + 12);
      head = 16;
    } else if (size === 0) size = end - at;
    if (size < head || at + size > end) return;
    yield { type: ascii(b, at + 4, 4), start: at, body: at + head, end: at + size, head };
    at += size;
  }
}

// Boxes that hold others on the way to a place: movie, track, media, user data.
const ISO_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'udta', 'edts']);
// QuickTime "©xyz" (ISO 6709 place), 3GPP "loci" (place and its name), XMP in user data.
const ISO_PLACES = new Set(['\u00a9xyz', 'loci', 'XMP_']);
const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';
const hex = (b, at, len) => [...b.subarray(at, at + len)].map((x) => x.toString(16).padStart(2, '0')).join('');

function stripIsoBmff(input) {
  let b = input;
  const writable = () => { if (b === input) b = copyOf(input); return b; };
  /** Make the box a "free" box (players skip it) with nothing in it; its size stays. */
  const blank = (x) => {
    const w = writable();
    w.set([0x66, 0x72, 0x65, 0x65], x.start + 4);
    w.fill(0, x.start + x.head, x.end);
  };
  const zero = (from, to) => { if (to > from) writable().fill(0, from, Math.min(to, b.length)); };

  /** A meta box's contents start after its version and flags (ISO), or right away (QuickTime). */
  const metaBody = (x) => (x.body + 4 <= x.end && be32(b, x.body) === 0 ? x.body + 4 : x.body);

  function appleMeta(x) {
    const start = metaBody(x);
    const places = new Set();
    for (const c of isoBoxes(b, start, x.end)) {
      if (c.type !== 'keys' || c.body + 8 > c.end) continue;
      let at = c.body + 8; // version and flags, then the count
      for (let i = 1; at + 8 <= c.end; i++) {
        const size = be32(b, at);
        if (size < 8 || at + size > c.end) break;
        // Apple's com.apple.quicktime.location.*, and what other writers call it ("location", GPS keys).
        if (/location|gps/i.test(ascii(b, at + 8, size - 8))) {
          places.add(i);
          writable().fill(0x78, at + 8, at + size); // the key's name, as x's: nothing says what it was
        }
        at += size;
      }
    }
    for (const c of isoBoxes(b, start, x.end)) {
      if (c.type !== 'ilst') continue;
      for (const entry of isoBoxes(b, c.body, c.end)) {
        if (entry.type === '\u00a9xyz' || places.has(be32(b, entry.start + 4))) blank(entry);
      }
    }
  }

  function walk(start, end) {
    for (const x of isoBoxes(b, start, end)) {
      if (ISO_PLACES.has(x.type)) blank(x);
      else if (x.type === 'uuid' && x.body + 16 <= x.end && hex(b, x.body, 16) === XMP_UUID) blank(x);
      else if (ISO_CONTAINERS.has(x.type)) walk(x.body, x.end);
      else if (x.type === 'meta') { appleMeta(x); heifItems(x); }
    }
  }

  /**
   * An Exif item kept valid but empty: its header offset and any "Exif\0\0" before the TIFF
   * stay, then a TIFF header with no entries, then zeros. Decoders such as libavif refuse an
   * Exif item that is just zeros.
   */
  function emptyExif(from, len) {
    const end = Math.min(from + len, b.length);
    const tiff = from + 4 + (from + 4 <= end ? be32(b, from) : 0);
    if (tiff + 14 > end) { zero(from, end); return; }
    const w = writable();
    w.set([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0], tiff); // MM, 42, IFD at 8: no entries, no next
    w.fill(0, tiff + 14, end);
  }

  /** In an image file's meta box: blank the bytes of every Exif and XMP item, wherever iloc puts them. */
  function heifItems(x) {
    const start = metaBody(x);
    const targets = new Map(); // item id -> 'exif' | 'xmp'
    let iloc = null;
    let idat = null;
    for (const c of isoBoxes(b, start, x.end)) {
      if (c.type === 'iloc') iloc = c;
      else if (c.type === 'idat') idat = c;
      else if (c.type === 'iinf') {
        const v = b[c.body];
        const first = c.body + 4 + (v === 0 ? 2 : 4);
        for (const e of isoBoxes(b, first, c.end)) {
          if (e.type !== 'infe' || b[e.body] < 2) continue;
          const v2 = b[e.body] === 2;
          const id = v2 ? be16(b, e.body + 4) : be32(b, e.body + 4);
          const typeAt = e.body + 4 + (v2 ? 2 : 4) + 2;
          const type = ascii(b, typeAt, 4);
          let isXmp = false;
          if (type === 'mime') {
            const rest = ascii(b, typeAt + 4, e.end - typeAt - 4);
            isXmp = /rdf\+xml|xmp/i.test(rest.split('\0')[1] ?? '');
          }
          if (type === 'Exif') targets.set(id, 'exif');
          else if (isXmp) targets.set(id, 'xmp');
        }
      }
    }
    if (!iloc || !targets.size) return;
    const v = b[iloc.body];
    let at = iloc.body + 4;
    const offSize = b[at] >> 4;
    const lenSize = b[at] & 15;
    const baseSize = b[at + 1] >> 4;
    const indexSize = v > 0 ? b[at + 1] & 15 : 0;
    at += 2;
    const read = (n) => {
      let out = 0;
      for (let i = 0; i < n; i++) out = out * 256 + b[at + i];
      at += n;
      return out;
    };
    const count = read(v < 2 ? 2 : 4);
    for (let i = 0; i < count && at < iloc.end; i++) {
      const id = read(v < 2 ? 2 : 4);
      const method = v > 0 ? read(2) & 15 : 0;
      read(2); // data reference index
      const base = read(baseSize);
      const extents = read(2);
      for (let k = 0; k < extents; k++) {
        read(indexSize);
        const off = read(offSize);
        const len = read(lenSize);
        if (!targets.has(id) || !len) continue;
        const from = method === 0 ? base + off : method === 1 && idat ? idat.body + base + off : -1;
        if (from < 0) continue;
        if (targets.get(id) === 'exif' && k === 0) emptyExif(from, len);
        else writable().fill(targets.get(id) === 'xmp' ? 0x20 : 0, from, Math.min(from + len, b.length));
      }
    }
  }

  walk(0, input.length);
  return b;
}
