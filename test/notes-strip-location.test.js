import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripLocation } from '../scripts/social/notes/strip-location.js';

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const be16 = (n) => [(n >> 8) & 255, n & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const flat = (p) => (Array.isArray(p) || ArrayBuffer.isView(p) ? [...p].flatMap(flat) : [p]);
const u8 = (...parts) => Uint8Array.from(parts.flatMap(flat));
const has = (bytes, text) => Buffer.from(bytes).includes(Buffer.from(text));

/** A big-endian Exif block: IFD0 with Orientation and a GPS pointer, then a GPS IFD with a latitude ref. */
function exifBlock(orientation, { little = false } = {}) {
  const w16 = little ? le16 : be16;
  const w32 = little ? le32 : be32;
  // TIFF header (8) + IFD0: count(2) + 2 entries(24) + next(4) = 38; GPS IFD at 38.
  const ifd0 = [w16(2),
    w16(0x0112), w16(3), w32(1), w16(orientation), [0, 0],
    w16(0x8825), w16(4), w32(1), w32(38),
    w32(0)];
  const gps = [w16(1), w16(0x0001), w16(2), w32(2), ascii('N'), [0, 0, 0], w32(0)];
  return u8(ascii('Exif'), [0, 0], ascii(little ? 'II' : 'MM'), w16(42), w32(8), ifd0, gps, ascii('GPSLatitude 40.7'));
}
const segment = (marker, payload) => u8([0xff, marker], be16(payload.length + 2), payload);
const XMP = u8(ascii('http://ns.adobe.com/xap/1.0/'), [0], ascii('<x:xmpmeta><exif:GPSLatitude>40,42N</exif:GPSLatitude></x:xmpmeta>'));
const SOF = segment(0xc0, u8([8], be16(30), be16(40), [1, 1, 0x11, 0]));
const SOS = segment(0xda, u8([1, 1, 0], [0, 63, 0]));
const SCAN = u8([0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]);
const ICC = segment(0xe2, u8(ascii('ICC_PROFILE'), [0, 1, 1], ascii('colour')));

function jpegWith(...meta) {
  return u8([0xff, 0xd8], segment(0xe0, u8(ascii('JFIF'), [0, 1, 1, 0, 0, 1, 0, 1, 0, 0])), ...meta, ICC, SOF, SOS, SCAN);
}

/** The Orientation an Exif APP1 in `bytes` carries, or null when there is none. */
function orientationOf(bytes) {
  const b = Buffer.from(bytes);
  const at = b.indexOf(Buffer.from('Exif\0\0'));
  if (at < 0) return null;
  const t = at + 6;
  const little = b[t] === 0x49;
  const r16 = (o) => (little ? b.readUInt16LE(t + o) : b.readUInt16BE(t + o));
  const r32 = (o) => (little ? b.readUInt32LE(t + o) : b.readUInt32BE(t + o));
  const ifd = r32(4);
  for (let i = 0; i < r16(ifd); i++) {
    const e = ifd + 2 + i * 12;
    if (r16(e) === 0x0112) return r16(e + 8);
  }
  return null;
}

test('JPEG: Exif GPS, XMP and IPTC are removed; JFIF, ICC, frame and scan are kept', () => {
  const iptc = segment(0xed, u8(ascii('Photoshop 3.0'), [0], ascii('8BIM City Springfield')));
  const input = jpegWith(segment(0xe1, exifBlock(1)), segment(0xe1, XMP), iptc);
  const out = stripLocation(input);
  for (const text of ['GPSLatitude', 'Springfield', 'xmpmeta', 'Exif']) assert.equal(has(out, text), false, text);
  for (const text of ['JFIF', 'ICC_PROFILE']) assert.equal(has(out, text), true, text);
  assert.ok(Buffer.from(out).subarray(out.length - SCAN.length).equals(Buffer.from(SCAN)), 'scan data untouched');
});

test('JPEG: a rotated photo keeps only its Orientation, in either byte order', () => {
  for (const little of [false, true]) {
    const out = stripLocation(jpegWith(segment(0xe1, exifBlock(6, { little }))));
    assert.equal(has(out, 'GPSLatitude'), false);
    assert.equal(orientationOf(out), 6);
  }
});

test('JPEG without metadata comes back byte for byte', () => {
  const input = jpegWith();
  assert.deepEqual([...stripLocation(input)], [...input]);
});

test('a truncated JPEG is cut of its metadata as far as it goes and never throws', () => {
  const input = jpegWith(segment(0xe1, exifBlock(1)));
  for (let n = 2; n < input.length; n += 7) assert.doesNotThrow(() => stripLocation(input.subarray(0, n)));
  const cut = input.subarray(0, input.indexOf(0xe1) + 6); // inside the Exif segment
  assert.equal(has(stripLocation(cut), 'Exif'), false);
});

const crc = () => [0, 0, 0, 0];
const chunk = (type, data) => u8(be32(data.length), ascii(type), data, crc());
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

test('PNG: eXIf and text chunks are removed; image chunks are kept', () => {
  const ihdr = chunk('IHDR', u8(be32(40), be32(30), [8, 6, 0, 0, 0]));
  const input = u8(PNG_SIG, ihdr,
    chunk('eXIf', exifBlock(1).subarray(6)),
    chunk('iTXt', u8(ascii('XML:com.adobe.xmp'), [0, 0, 0, 0, 0], ascii('GPSLatitude'))),
    chunk('tEXt', u8(ascii('Location'), [0], ascii('Springfield'))),
    chunk('IDAT', u8([1, 2, 3])), chunk('IEND', u8()));
  const out = stripLocation(input);
  for (const text of ['GPSLatitude', 'Springfield', 'eXIf', 'iTXt', 'tEXt']) assert.equal(has(out, text), false, text);
  for (const text of ['IHDR', 'IDAT', 'IEND']) assert.equal(has(out, text), true, text);
});

const riff = (form, rest) => u8(ascii('RIFF'), le32(4 + rest.length), ascii(form), rest);
const wchunk = (type, data) => u8(ascii(type), le32(data.length), data, data.length % 2 ? [0] : []);

test('WebP: EXIF and XMP chunks are removed, the flags and RIFF size follow', () => {
  const vp8x = u8([0x08 | 0x04, 0, 0, 0], [39, 0, 0], [29, 0, 0]);
  const input = riff('WEBP', u8(wchunk('VP8X', vp8x), wchunk('VP8L', u8([0x2f, 1, 2, 3, 4])),
    wchunk('EXIF', exifBlock(1).subarray(6)), wchunk('XMP ', u8(ascii('GPSLatitude!')))));
  const out = Buffer.from(stripLocation(input));
  assert.equal(has(out, 'GPSLatitude'), false);
  assert.equal(has(out, 'EXIF'), false);
  assert.equal(out.readUInt32LE(4), out.length - 8);
  assert.equal(out[20] & 0x0c, 0, 'EXIF and XMP flags cleared');
});

test('other files come back unchanged', () => {
  const gif = u8(ascii('GIF89a'), le16(4), le16(4), [0, 0, 0]);
  assert.equal(stripLocation(gif), gif);
  const pdf = u8(ascii('%PDF-1.7 GPSLatitude'));
  assert.equal(stripLocation(pdf), pdf);
});

// --- MP4 (and M4V, M4A) and AVIF: ISO base media boxes ---
const box = (type, ...payload) => {
  const body = u8(...payload);
  const t = typeof type === 'string' ? (type.startsWith('©') ? [0xa9, ...ascii(type.slice(1))] : ascii(type)) : type;
  return u8(be32(8 + body.length), t, body);
};
const full = (type, version, ...payload) => box(type, [version, 0, 0, 0], ...payload);
const PLACE = '+37.3317-122.0302+000.000/';
const XMP_UUID = [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac];

function mp4() {
  const key = (name) => u8(be32(8 + name.length), ascii('mdta'), ascii(name));
  const dataBox = (text) => box('data', be32(1), be32(0), ascii(text));
  return u8(
    box('ftyp', ascii('isom'), be32(512), ascii('isommp41')),
    box('moov',
      box('mvhd', u8(Array(8).fill(1))),
      box('udta', box('©xyz', be16(PLACE.length), be16(0x15c7), ascii(PLACE)), box('XMP_', ascii('<x:xmpmeta>GPSLatitude 37</x:xmpmeta>'))),
      box('meta', box('hdlr', u8(Array(8).fill(0)), ascii('mdta')),
        full('keys', 0, be32(3), key('com.apple.quicktime.location.ISO6709'), key('com.apple.quicktime.make'), key('location')),
        box('ilst', box(be32(1), dataBox(PLACE)), box(be32(2), dataBox('Apple')), box(be32(3), dataBox(`${PLACE}x`)))),
      box('trak', box('tkhd', u8(Array(8).fill(2))), box('udta', box('loci', ascii('Home, Springfield'))))),
    box('uuid', XMP_UUID, ascii('<x:xmpmeta>exif:GPSLongitude</x:xmpmeta>')),
    box('mdat', ascii('VIDEOFRAMES')),
  );
}

test('MP4: QuickTime, Apple and 3GPP places and XMP are blanked in place; size, make and frames are kept', () => {
  const input = mp4();
  const out = stripLocation(input);
  assert.equal(out.length, input.length, 'same size: no offset in the file moves');
  for (const text of ['+37.3317', 'GPSLatitude', 'GPSLongitude', 'Springfield', 'ISO6709', '©xyz']) assert.equal(has(out, text), false, text);
  for (const text of ['Apple', 'VIDEOFRAMES', 'isommp41', 'mvhd', 'tkhd', 'quicktime.make']) assert.equal(has(out, text), true, text);
  assert.ok(Buffer.from(out).subarray(out.length - 11).equals(Buffer.from('VIDEOFRAMES')));
  assert.equal(has(input, '+37.3317'), true, 'the input is left as it was');
});

test('MP4 without a place comes back as the same bytes; a broken one never throws', () => {
  const plain = u8(box('ftyp', ascii('isom'), be32(0)), box('moov', box('mvhd', u8([1, 2]))), box('mdat', ascii('x')));
  assert.equal(stripLocation(plain), plain);
  const input = mp4();
  for (let n = 9; n < input.length; n += 13) assert.doesNotThrow(() => stripLocation(input.subarray(0, n)));
});

function avif({ version = 0 } = {}) {
  const exif = u8([0, 0, 0, 6], ascii('Exif'), [0, 0], ascii('MM'), [0, 42, 0, 0, 0, 8], ascii('GPSLatitude 37'));
  const xmp = ascii('<x:xmpmeta>GPSLongitude</x:xmpmeta>');
  const image = ascii('AV1DATA');
  const infe = (id, type, extra = []) => full('infe', 2, be16(id), be16(0), ascii(type), [0], extra);
  const ftyp = box('ftyp', ascii('avif'), be32(0), ascii('mif1avif'));
  const metaFor = (offsets) => {
    const ids = [[1, offsets[0], image.length], [2, offsets[1], exif.length], [3, offsets[2], xmp.length]];
    const items = ids.map(([id, off, len]) => u8(be16(id), version ? be16(0) : [], be16(0), be16(1), be32(off), be32(len)));
    return full('meta', 0,
      box('hdlr', u8(Array(8).fill(0)), ascii('pict'), u8(Array(13).fill(0))),
      full('iinf', 0, be16(3), infe(1, 'av01'), infe(2, 'Exif'), infe(3, 'mime', [...ascii('application/rdf+xml'), 0])),
      full('iloc', version, [0x44, 0x00], be16(3), ...items));
  };
  const metaLen = metaFor([0, 0, 0]).length;
  const start = ftyp.length + metaLen + 8;
  return u8(ftyp, metaFor([start, start + image.length, start + image.length + exif.length]), box('mdat', image, exif, xmp));
}

test('AVIF: the Exif and XMP items are blanked where the item locations say; the image is kept', () => {
  for (const version of [0, 1]) {
    const input = avif({ version });
    const out = stripLocation(input);
    assert.equal(out.length, input.length);
    for (const text of ['GPSLatitude', 'GPSLongitude']) assert.equal(has(out, text), false, `${text} (iloc v${version})`);
    assert.equal(has(out, 'AV1DATA'), true);
    // The Exif item stays a valid, empty Exif block (decoders such as libavif check it).
    const exifStart = Buffer.from(input).indexOf(Buffer.from([0, 0, 0, 6, 0x45]));
    assert.deepEqual([...out.subarray(exifStart, exifStart + 24)], [0, 0, 0, 6, ...ascii('Exif'), 0, 0, ...ascii('MM'), 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]);
  }
});

test('a Node Buffer passed in is never changed: the result is a copy', () => {
  const input = Buffer.from(mp4());
  const before = Buffer.from(input);
  const out = stripLocation(input);
  assert.equal(has(out, '+37.3317'), false);
  assert.ok(input.equals(before), 'the caller’s buffer still holds what it held');
});

test('is deterministic: the same input gives the same bytes every time', () => {
  for (const input of [jpegWith(segment(0xe1, exifBlock(6))), mp4(), avif()]) {
    assert.deepEqual([...stripLocation(input)], [...stripLocation(input)]);
  }
});
