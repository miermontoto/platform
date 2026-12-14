// ningún metadato sobrevive y la estructura sigue siendo válida: jpeg sin APP1 exif/xmp (ni iptc, COM, mpf, miniatura
// jfif ni secundaria) con su recorrido de segmentos completo; png sin eXIf/tEXt/iTXt/zTXt/tIME con el crc de cada
// chunk correcto; webp sin EXIF/XMP con el tamaño RIFF y los bits del VP8X rehechos; gif sin comentario ni xmp;
// animaciones con sus frames; heif con todo item salvo el primario, sus teselas y su alfa a cero y la imagen intacta.
// los recorridos de la salida son propios del test, no del código.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { IMAGE_MIME, prepareImage, type ImageMime } from '../src/index.js';
import { exifOrientation, isExifApp1, JPEG_MARKER, jpegStructure, orientationApp1 } from '../src/jpeg.js';
import {
  ALPHA_URN,
  apngImage,
  auxC,
  DEPTH_URN,
  gifImage,
  gridData,
  HEIF_IMAGE_DATA,
  heifExifData,
  heifFile,
  heifImage,
  heifXmpData,
  ispe,
  JPEG_ADOBE_SEGMENT,
  JPEG_ICC_SEGMENT,
  JPEG_JFIF_SEGMENT,
  JPEG_SCAN_DATA,
  jpegImage,
  jpegSegment,
  METADATA_MARKER,
  pngChunk,
  pngImage,
  pngMetadataChunks,
  webpAnimated,
  webpExtended,
} from './fixtures.js';

const OPTS = { allow: Object.values(IMAGE_MIME), maxPx: 20_000, maxBytes: 1 << 20 };
const prepare = (bytes: Buffer) => prepareImage(bytes, OPTS);
const hasMarker = (b: Buffer): boolean => b.includes(METADATA_MARKER, 0, 'latin1');

// --- recorridos independientes de la salida ---

// tipos de chunk de un png, comprobando firma, longitudes, crc de cada uno e IEND al final exacto.
function pngTypes(png: Buffer): string[] {
  assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const types: string[] = [];
  for (let pos = 8; pos < png.length; ) {
    const length = png.readUInt32BE(pos);
    const end = pos + 12 + length;
    assert.ok(end <= png.length, 'chunk dentro del fichero');
    assert.equal(crc32(png.subarray(pos + 4, end - 4)), png.readUInt32BE(end - 4), `crc de ${png.toString('latin1', pos + 4, pos + 8)}`);
    types.push(png.toString('latin1', pos + 4, pos + 8));
    pos = end;
  }
  assert.equal(types.at(-1), 'IEND');
  return types;
}

// fourcc de los chunks de un webp: el RIFF cubre el fichero exacto y cada chunk (con relleno) cabe.
function webpFourccs(webp: Buffer): string[] {
  assert.equal(webp.toString('latin1', 0, 4), 'RIFF');
  assert.equal(webp.readUInt32LE(4), webp.length - 8, 'tamaño RIFF = largo - 8');
  const fourccs: string[] = [];
  for (let pos = 12; pos < webp.length; ) {
    const size = webp.readUInt32LE(pos + 4);
    fourccs.push(webp.toString('latin1', pos, pos + 4));
    pos += 8 + size + (size % 2);
    assert.ok(pos <= webp.length, 'chunk dentro del RIFF');
  }
  return fourccs;
}

// marcadores de un jpeg en orden (null = datos de entropía), del recorrido del paquete, que lanza si no llega al EOI.
const jpegMarkers = (jpeg: Buffer): (number | null)[] => jpegStructure(jpeg).map((p) => p.marker);

test('jpeg con exif (gps), xmp, iptc, COM, mpf y una secundaria: ningún APP1 sobrevive y el resto de segmentos sí', () => {
  const input = jpegImage(640, 480, { metadata: true, orientation: 1 });
  const copy = Buffer.from(input);
  const { bytes: out } = prepare(input);
  assert.ok(hasMarker(input));
  assert.equal(hasMarker(out), false);
  assert.equal(out.includes('Exif', 0, 'latin1'), false);
  assert.equal(out.includes('http://ns.adobe.com/xap', 0, 'latin1'), false);
  assert.deepEqual(jpegMarkers(out), [
    JPEG_MARKER.soi,
    JPEG_MARKER.app0,
    JPEG_MARKER.app2,
    JPEG_MARKER.app14,
    JPEG_MARKER.dqt,
    0xc0,
    JPEG_MARKER.dht,
    JPEG_MARKER.sos,
    null,
    JPEG_MARKER.eoi,
  ]);
  assert.ok(out.includes(JPEG_JFIF_SEGMENT) && out.includes(JPEG_ICC_SEGMENT) && out.includes(JPEG_ADOBE_SEGMENT), 'jfif, icc y adobe se quedan');
  assert.ok(out.includes(JPEG_SCAN_DATA), 'los datos del scan no cambian');
  assert.deepEqual(out.subarray(-2), Buffer.from([0xff, 0xd9]), 'acaba en el EOI de la principal');
  assert.deepEqual(input, copy, 'la entrada no se muta');
});

test('jpeg girado: del exif queda SOLO un APP1 mínimo con la orientación, tras el APP0, y las dimensiones se cruzan', () => {
  const prepared = prepare(jpegImage(640, 480, { metadata: true, orientation: 6 }));
  const out = prepared.bytes;
  assert.equal(hasMarker(out), false);
  const pieces = jpegStructure(out);
  const app1s = pieces.filter((p) => p.marker === JPEG_MARKER.app1);
  assert.equal(app1s.length, 1);
  assert.equal(pieces[1]!.marker, JPEG_MARKER.app0);
  assert.equal(pieces[2], app1s[0]);
  assert.deepEqual(out.subarray(app1s[0]!.start, app1s[0]!.end), orientationApp1(6), 'byte a byte el APP1 canónico: sin gps ni nada más');
  const data = out.subarray(app1s[0]!.dataStart, app1s[0]!.end);
  assert.ok(isExifApp1(data));
  assert.equal(exifOrientation(data), 6);
  assert.deepEqual([prepared.width, prepared.height], [480, 640]);
});

test('jpeg: la miniatura del APP0 jfif se va (el APP0 queda canónico) y sin metadatos salen los mismos bytes', () => {
  const out = prepare(jpegImage(32, 16, { jfifThumbnail: true })).bytes;
  assert.equal(hasMarker(out), false);
  assert.deepEqual(out, jpegImage(32, 16));
  const clean = jpegImage(32, 16);
  assert.deepEqual(prepare(clean).bytes, clean);
});

test('jpeg: todo APPn fuera salvo jfif, icc y Adobe (jumbf/c2pa en APP11, fabricante, un 2º APP0, APP14 no Adobe, un icc tras el scan)', () => {
  const marker = Buffer.from(METADATA_MARKER, 'latin1');
  const jpeg = jpegImage(64, 48);
  // tras SOI + APP0 jfif (2 + 18 bytes del fixture).
  const input = Buffer.concat([
    jpeg.subarray(0, 20),
    jpegSegment(0xeb, Buffer.concat([Buffer.from('JP ', 'latin1'), marker])),
    jpegSegment(0xec, marker),
    jpegSegment(0xe3, marker),
    jpegSegment(0xef, marker),
    jpegSegment(0xe0, Buffer.concat([Buffer.from('JFXX\0', 'latin1'), marker])),
    jpegSegment(0xee, Buffer.concat([Buffer.from('NotAdobe', 'latin1'), marker])),
    jpegSegment(0xf1, marker),
    jpeg.subarray(20),
  ]);
  const out = prepare(input).bytes;
  assert.ok(hasMarker(input));
  assert.equal(hasMarker(out), false);
  assert.deepEqual(out, jpeg);
});

test('png: fuera eXIf, tEXt, iTXt, zTXt, tIME, privados y lo de tras IEND; los crc de la salida cuadran', () => {
  const marker = Buffer.from(METADATA_MARKER, 'latin1');
  const kept = [pngChunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])), pngChunk('iCCP', Buffer.from('perfil\0\0x', 'latin1')), pngChunk('tRNS', Buffer.from([0]))];
  const extra = [...pngMetadataChunks(), pngChunk('exIf', marker), pngChunk('caBX', marker), ...kept];
  const input = pngImage(100, 50, { extra, trailer: Buffer.from(`<html>${METADATA_MARKER}</html>`) });
  const out = prepare(input).bytes;
  assert.ok(hasMarker(input));
  assert.equal(hasMarker(out), false);
  assert.deepEqual(pngTypes(out), ['IHDR', 'gAMA', 'iCCP', 'tRNS', 'IDAT', 'IEND']);
  assert.deepEqual(out, pngImage(100, 50, { extra: kept }));
});

test('webp: fuera EXIF y XMP; tamaño RIFF rehecho, bits exif/xmp del VP8X apagados y el icc intacto', () => {
  const input = webpExtended(300, 200);
  const prepared = prepare(input);
  const out = prepared.bytes;
  assert.ok(hasMarker(input));
  assert.equal(hasMarker(out), false);
  assert.deepEqual(webpFourccs(out), ['VP8X', 'ICCP', 'VP8 ']);
  assert.equal(out[20]! & 0x0c, 0);
  assert.equal(out[20]! & 0x20, 0x20, 'el bit icc sigue');
  assert.deepEqual(out, webpExtended(300, 200, { metadata: false }));
  assert.deepEqual([prepared.width, prepared.height], [300, 200]);
});

test('animaciones: el webp pierde su EXIF y conserva ANIM y cada ANMF entero; el apng, acTL, fcTL y fdAT', () => {
  const frames = [
    { x: 0, y: 0, width: 32, height: 16 },
    { x: 8, y: 4, width: 24, height: 12 },
  ];
  const webp = webpAnimated(32, 16, frames, { metadata: true });
  const webpOut = prepare(webp).bytes;
  assert.ok(hasMarker(webp));
  assert.equal(hasMarker(webpOut), false);
  assert.deepEqual(webpFourccs(webpOut), ['VP8X', 'ANIM', 'ANMF', 'ANMF']);
  assert.equal(webpOut[20]! & 0x0c, 0, 'bits exif/xmp del VP8X apagados');
  const apng = apngImage(32, 16, frames);
  // un tEXt con el marcador tras el IHDR (firma 8 + IHDR 25).
  const ihdrEnd = 33;
  const withText = Buffer.concat([apng.subarray(0, ihdrEnd), pngMetadataChunks()[1]!, apng.subarray(ihdrEnd)]);
  const apngOut = prepare(withText).bytes;
  assert.equal(hasMarker(apngOut), false);
  assert.deepEqual(pngTypes(apngOut), ['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'IEND']);
});

test('gif: fuera comentario, xmp y lo de tras el trailer; el bucle NETSCAPE2.0 se queda', () => {
  const input = gifImage(64, 32);
  const out = prepare(input).bytes;
  assert.ok(hasMarker(input));
  assert.equal(hasMarker(out), false);
  assert.ok(out.includes('NETSCAPE2.0', 0, 'latin1'));
  assert.equal(out[out.length - 1], 0x3b);
  assert.deepEqual(out, gifImage(64, 32, { metadata: false }));
});

const heifCases: [string, ImageMime, Parameters<typeof heifImage>[0]][] = [
  ['avif', IMAGE_MIME.avif, { brand: 'avif' }],
  ['heic', IMAGE_MIME.heic, { brand: 'heic', compatible: ['mif1', 'heic'] }],
  ['heif con el exif en idat', IMAGE_MIME.heif, { brand: 'mif1', idat: true }],
];
heifCases.forEach(([name, mime, opts]) =>
  test(`${name}: los items Exif (gps) y xmp quedan a cero en su sitio; mismos offsets y la imagen intacta`, () => {
    const input = heifImage(opts);
    const prepared = prepare(input);
    const out = prepared.bytes;
    assert.equal(prepared.mime, mime);
    assert.ok(hasMarker(input));
    assert.equal(hasMarker(out), false);
    assert.equal(out.length, input.length, 'ni un byte se mueve');
    const imageAt = input.indexOf(HEIF_IMAGE_DATA);
    assert.equal(out.indexOf(HEIF_IMAGE_DATA), imageAt, 'la imagen sigue donde la apunta iloc');
    [heifExifData(), heifXmpData()].forEach((meta) => {
      const at = input.indexOf(meta);
      assert.ok(at > 0);
      assert.ok(out.subarray(at, at + meta.length).every((b) => b === 0));
    });
    // fuera de los items, nada cambia.
    const diff = out.reduce<number[]>((acc, b, i) => (b !== input[i] ? [...acc, i] : acc), []);
    assert.ok(diff.length > 0 && diff.length <= heifExifData().length + heifXmpData().length);
    assert.deepEqual(prepare(out).bytes, out, 'la salida se recorre y limpiarla otra vez no cambia nada');
  }),
);

// datos reconocibles de cada item: lo que se va lleva el marcador; lo que se queda, no.
const itemData = (name: string, drop: boolean): Buffer => Buffer.from(`${name}-${drop ? METADATA_MARKER : 'se-queda'}`, 'latin1');
const zeroed = (out: Buffer, input: Buffer, data: Buffer): boolean => {
  const at = input.indexOf(data);
  return at > 0 && out.subarray(at, at + data.length).every((b) => b === 0);
};
const intact = (out: Buffer, input: Buffer, data: Buffer): boolean => input.indexOf(data) > 0 && out.indexOf(data) === input.indexOf(data);

test('heif: se quedan el primario y su alfa; miniatura, profundidad, Exif y un item suelto quedan a cero en su sitio', () => {
  const primary = itemData('primario', false);
  const alpha = itemData('alfa', false);
  const dropped = [itemData('miniatura-sin-recortar', true), itemData('profundidad', true), itemData('suelto', true)];
  const input = heifFile({
    primary: 1,
    items: [
      { id: 1, type: 'av01', data: primary, props: [ispe(640, 480)] },
      { id: 2, type: 'av01', data: dropped[0]!, props: [ispe(160, 120)] },
      { id: 3, type: 'av01', data: dropped[1]!, props: [ispe(320, 240), auxC(DEPTH_URN)] },
      { id: 4, type: 'av01', data: alpha, props: [ispe(640, 480), auxC(ALPHA_URN)] },
      { id: 5, type: 'Exif', data: heifExifData() },
      { id: 6, type: 'av01', data: dropped[2]!, props: [ispe(64, 64)] },
    ],
    refs: [
      { type: 'thmb', from: 2, to: [1] },
      { type: 'auxl', from: 3, to: [1] },
      { type: 'auxl', from: 4, to: [1] },
      { type: 'cdsc', from: 5, to: [1] },
    ],
  });
  const prepared = prepare(input);
  const out = prepared.bytes;
  assert.ok(hasMarker(input));
  assert.equal(hasMarker(out), false);
  assert.equal(out.length, input.length, 'ni un byte se mueve');
  [...dropped, heifExifData()].forEach((d) => assert.ok(zeroed(out, input, d), d.toString('latin1')));
  [primary, alpha].forEach((d) => assert.ok(intact(out, input, d), d.toString('latin1')));
  assert.deepEqual([prepared.width, prepared.height], [640, 480]);
  assert.deepEqual(prepare(out).bytes, out, 'los offsets siguen valiendo: la salida se recorre igual');
});

test('heif con rejilla: el grid (en idat) y sus teselas por dimg se quedan; la miniatura se va', () => {
  const tiles = [1, 2, 3, 4].map((n) => itemData(`tesela-${n}`, false));
  const thumbnail = itemData('miniatura', true);
  const grid = gridData(2, 2, 1280, 960);
  const input = heifFile({
    brand: 'heic',
    compatible: ['mif1', 'heic'],
    primary: 10,
    items: [
      { id: 10, type: 'grid', data: grid, inIdat: true, props: [ispe(1280, 960)] },
      ...tiles.map((data, i) => ({ id: 20 + i, type: 'hvc1', data, props: [ispe(640, 480)] })),
      { id: 30, type: 'hvc1', data: thumbnail, props: [ispe(320, 240)] },
    ],
    refs: [
      { type: 'dimg', from: 10, to: [20, 21, 22, 23] },
      { type: 'thmb', from: 30, to: [10] },
    ],
  });
  const out = prepare(input).bytes;
  assert.ok(zeroed(out, input, thumbnail));
  [grid, ...tiles].forEach((d) => assert.ok(intact(out, input, d)));
  assert.equal(hasMarker(out), false);
});

test('cada salida es estable: limpiar lo limpio da los mismos bytes y el mismo sha256', () => {
  const inputs = [jpegImage(64, 48, { metadata: true, orientation: 8 }), pngImage(9, 9, { extra: pngMetadataChunks() }), webpExtended(5, 5), gifImage(4, 4), heifImage()];
  inputs.forEach((input) => {
    const once = prepare(input);
    const twice = prepare(once.bytes);
    assert.deepEqual(twice.bytes, once.bytes);
    assert.equal(twice.sha256, once.sha256);
  });
});
