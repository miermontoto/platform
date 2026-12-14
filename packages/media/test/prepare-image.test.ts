// el contrato de prepareImage: tipo por los bytes (nunca por el nombre ni lo declarado), allow, tope de bytes antes de
// mirar nada, dimensiones por cabecera (orientación aplicada), tope por lado y de píxeles, sha256 de lo guardado y
// errores tipados con su código.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { IMAGE_MIME, MEDIA_ERROR, MEDIA_MAX_PIXELS, MediaError, prepareImage, sniffImage, type ImageMime, type MediaErrorCode } from '../src/index.js';
import { apngImage, ftypOnly, gifAnimated, gifImage, heifGrid, heifImage, jpegImage, pngImage, webpAnimated, webpExtended, webpLossless, webpSimple } from './fixtures.js';

const ALL = Object.values(IMAGE_MIME);
const PHOTOS: ImageMime[] = [IMAGE_MIME.jpeg, IMAGE_MIME.png, IMAGE_MIME.webp];
const OPTS = { allow: ALL, maxPx: 20_000, maxBytes: 1 << 20 };

const rejects = (fn: () => unknown, code: MediaErrorCode, mime: ImageMime | null = null): void =>
  assert.throws(fn, (err: unknown) => err instanceof MediaError && err.code === code && err.mime === mime, `${code} ${mime}`);

test('sniffImage: cada firma da su tipo; heic, heif y avif por las marcas de su ftyp', () => {
  const cases: [Buffer, ImageMime | null][] = [
    [pngImage(1, 1), IMAGE_MIME.png],
    [jpegImage(1, 1), IMAGE_MIME.jpeg],
    [gifImage(1, 1), IMAGE_MIME.gif],
    [Buffer.from('GIF87a\0\0', 'latin1'), IMAGE_MIME.gif],
    [webpSimple(1, 1), IMAGE_MIME.webp],
    [ftypOnly('avif', ['mif1', 'miaf']), IMAGE_MIME.avif],
    [ftypOnly('mif1', ['miaf', 'avif']), IMAGE_MIME.avif],
    [ftypOnly('heic', ['mif1', 'heic']), IMAGE_MIME.heic],
    [ftypOnly('mif1', ['miaf']), IMAGE_MIME.heif],
    [ftypOnly('isom', ['mp41']), null],
    [Buffer.from('RIFF\0\0\0\0WAVEfmt ', 'latin1'), null],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), null],
    [Buffer.from('%PDF-1.7\n'), null],
    [Buffer.alloc(0), null],
  ];
  cases.forEach(([bytes, mime]) => assert.equal(sniffImage(bytes), mime));
  // un subarray con offset se lee desde su propio inicio.
  const backing = Buffer.concat([Buffer.from('xxxx'), pngImage(1, 1)]);
  assert.equal(sniffImage(backing.subarray(4)), IMAGE_MIME.png);
});

test('cada formato: su tipo real, las dimensiones de la cabecera y el sha256 de los bytes que se guardan', () => {
  const cases: [Buffer, ImageMime, number, number][] = [
    [pngImage(1920, 1080), IMAGE_MIME.png, 1920, 1080],
    [jpegImage(4032, 3024), IMAGE_MIME.jpeg, 4032, 3024],
    [gifImage(320, 240), IMAGE_MIME.gif, 320, 240],
    [webpSimple(800, 600), IMAGE_MIME.webp, 800, 600],
    [webpLossless(16_383, 2), IMAGE_MIME.webp, 16_383, 2],
    [webpExtended(3000, 2000), IMAGE_MIME.webp, 3000, 2000],
    [heifImage({ size: [2048, 1536] }), IMAGE_MIME.avif, 2048, 1536],
    [heifImage({ brand: 'heic', compatible: ['mif1', 'heic'], size: [4032, 3024] }), IMAGE_MIME.heic, 4032, 3024],
    [heifGrid({ rows: 6, columns: 8, tile: [512, 512], output: [4032, 3024] }), IMAGE_MIME.heic, 4032, 3024],
    [heifGrid({ rows: 1, columns: 2, tile: [10_000, 10], output: [19_000, 10], wide: true }), IMAGE_MIME.heic, 19_000, 10],
    [gifAnimated(64, 48, [{ left: 0, top: 0, width: 64, height: 48 }, { left: 10, top: 8, width: 54, height: 40 }]), IMAGE_MIME.gif, 64, 48],
    [webpAnimated(64, 48, [{ x: 0, y: 0, width: 64, height: 48 }, { x: 10, y: 8, width: 54, height: 40 }]), IMAGE_MIME.webp, 64, 48],
    [apngImage(64, 48, [{ x: 0, y: 0, width: 64, height: 48 }, { x: 10, y: 8, width: 54, height: 40 }]), IMAGE_MIME.png, 64, 48],
    [apngImage(64, 48, [{ x: 4, y: 4, width: 8, height: 8 }], { defaultIsFrame: false }), IMAGE_MIME.png, 64, 48],
  ];
  cases.forEach(([bytes, mime, width, height]) => {
    const out = prepareImage(bytes, OPTS);
    assert.deepEqual([out.mime, out.width, out.height], [mime, width, height], mime);
    assert.equal(out.sha256, createHash('sha256').update(out.bytes).digest('hex'));
  });
});

test('orientación: jpeg 5..8 y heif irot 90°/270° cruzan ancho y alto; 1..4 y 180° no', () => {
  const dims = (bytes: Buffer): [number, number] => {
    const out = prepareImage(bytes, OPTS);
    return [out.width, out.height];
  };
  [5, 6, 7, 8].forEach((o) => assert.deepEqual(dims(jpegImage(400, 300, { orientation: o })), [300, 400]));
  [1, 2, 3, 4].forEach((o) => assert.deepEqual(dims(jpegImage(400, 300, { orientation: o })), [400, 300]));
  assert.deepEqual(dims(heifImage({ size: [400, 300], irotAngle: 1 })), [300, 400]);
  assert.deepEqual(dims(heifImage({ size: [400, 300], irotAngle: 2 })), [400, 300]);
  assert.deepEqual(dims(heifGrid({ rows: 1, columns: 2, tile: [200, 300], output: [400, 300], irotAngle: 3 })), [300, 400]);
});

test('allow: heic, heif y avif se rechazan (type_not_allowed, con el tipo) si la app admite solo jpeg, png y webp', () => {
  const photos = { ...OPTS, allow: PHOTOS };
  rejects(() => prepareImage(heifImage({ brand: 'heic', compatible: ['mif1', 'heic'] }), photos), MEDIA_ERROR.typeNotAllowed, IMAGE_MIME.heic);
  rejects(() => prepareImage(heifImage({ brand: 'mif1' }), photos), MEDIA_ERROR.typeNotAllowed, IMAGE_MIME.heif);
  rejects(() => prepareImage(heifImage({ brand: 'avif' }), photos), MEDIA_ERROR.typeNotAllowed, IMAGE_MIME.avif);
  rejects(() => prepareImage(gifImage(2, 2), photos), MEDIA_ERROR.typeNotAllowed, IMAGE_MIME.gif);
  rejects(() => prepareImage(pngImage(2, 2), { ...OPTS, allow: [IMAGE_MIME.jpeg] }), MEDIA_ERROR.typeNotAllowed, IMAGE_MIME.png);
  [jpegImage(2, 2), pngImage(2, 2), webpSimple(2, 2)].forEach((bytes, i) => assert.equal(prepareImage(bytes, photos).mime, PHOTOS[i]));
});

test('lo que no es imagen es unsupported_type, venga como venga (texto, html, svg, pdf, vacío)', () => {
  ['hola', '<!doctype html><script>alert(1)</script>', '<svg xmlns="http://www.w3.org/2000/svg"/>', '%PDF-1.7\n', ''].forEach((s) =>
    rejects(() => prepareImage(Buffer.from(s), OPTS), MEDIA_ERROR.unsupportedType),
  );
});

test('un png con html detrás sigue siendo png y el html no se guarda (polyglot)', () => {
  const out = prepareImage(pngImage(4, 4, { trailer: Buffer.from('<html><script>alert(1)</script></html>') }), OPTS);
  assert.equal(out.mime, IMAGE_MIME.png);
  assert.equal(out.bytes.includes('<html>'), false);
});

test('too_large antes de mirar los bytes: maxBytes manda aunque sea basura', () => {
  rejects(() => prepareImage(Buffer.alloc(11), { ...OPTS, maxBytes: 10 }), MEDIA_ERROR.tooLarge);
  const png = pngImage(4, 4);
  rejects(() => prepareImage(png, { ...OPTS, maxBytes: png.length - 1 }), MEDIA_ERROR.tooLarge);
  assert.equal(prepareImage(png, { ...OPTS, maxBytes: png.length }).mime, IMAGE_MIME.png);
});

test('too_many_pixels: un lado sobre maxPx o ancho × alto sobre MEDIA_MAX_PIXELS; el límite exacto pasa', () => {
  rejects(() => prepareImage(pngImage(1569, 10), { ...OPTS, maxPx: 1568 }), MEDIA_ERROR.tooManyPixels, IMAGE_MIME.png);
  rejects(() => prepareImage(jpegImage(10, 1569), { ...OPTS, maxPx: 1568 }), MEDIA_ERROR.tooManyPixels, IMAGE_MIME.jpeg);
  assert.equal(prepareImage(pngImage(1568, 1568), { ...OPTS, maxPx: 1568 }).width, 1568);
  // 10000 × 5001 > 50 MP con lados bajo maxPx.
  assert.ok(10_000 * 5001 > MEDIA_MAX_PIXELS);
  rejects(() => prepareImage(pngImage(10_000, 5001), OPTS), MEDIA_ERROR.tooManyPixels, IMAGE_MIME.png);
  assert.equal(prepareImage(pngImage(10_000, 5000), OPTS).height, 5000);
});

test('opciones absurdas son un error de programación (RangeError), no un pase', () => {
  [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5].forEach((bad) => {
    assert.throws(() => prepareImage(pngImage(1, 1), { ...OPTS, maxPx: bad }), RangeError);
    assert.throws(() => prepareImage(pngImage(1, 1), { ...OPTS, maxBytes: bad }), RangeError);
  });
});

test('acepta un Uint8Array cualquiera (no solo Buffer) y nunca lo muta', () => {
  const png = pngImage(3, 3, { trailer: Buffer.from('basura') });
  const view = new Uint8Array(png.buffer.slice(png.byteOffset, png.byteOffset + png.length));
  const before = Uint8Array.from(view);
  const out = prepareImage(view, OPTS);
  assert.equal(out.mime, IMAGE_MIME.png);
  assert.deepEqual(view, before);
});
