// entradas hostiles: cada prefijo de una imagen válida, longitudes que mienten, dimensiones enormes en ficheros
// diminutos, recuentos que prometen millones de piezas y mutaciones aleatorias con semilla fija. nada lanza algo que no
// sea MediaError, nada cuelga (timeout de cada test) y lo que sí pasa es estable: limpiarlo otra vez no lo cambia.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IMAGE_MIME, MEDIA_ERROR, MEDIA_MAX_ANIMATION_PIXELS, MEDIA_MAX_FRAMES, MediaError, prepareImage, type MediaErrorCode, type PreparedImage } from '../src/index.js';
import {
  ALPHA_URN,
  apngImage,
  ascii,
  auxC,
  box,
  fullBox,
  gifAnimated,
  gifImage,
  gridData,
  heifFile,
  heifGrid,
  heifImage,
  ispe,
  jpegImage,
  jpegSegment,
  pngChunk,
  pngImage,
  pngMetadataChunks,
  riff,
  riffChunk,
  u16be,
  u32be,
  vp8Chunk,
  webpAnimated,
  webpExtended,
  webpLossless,
  webpSimple,
} from './fixtures.js';

const OPTS = { allow: Object.values(IMAGE_MIME), maxPx: 20_000, maxBytes: 1 << 22 };
const TIMEOUT = { timeout: 20_000 };
const hex = (b: Buffer): string => b.toString('hex').slice(0, 400);

// el resultado o el MediaError; cualquier otra cosa que lance falla el test con la entrada para reproducirlo.
function outcome(bytes: Buffer): PreparedImage | MediaError {
  try {
    return prepareImage(bytes, OPTS);
  } catch (err) {
    if (err instanceof MediaError) return err;
    assert.fail(`untyped ${(err as Error)?.name}: ${(err as Error)?.message} on ${hex(bytes)}`);
  }
}

const rejects = (bytes: Buffer, code: MediaErrorCode, what: string): void => {
  const out = outcome(bytes);
  assert.ok(out instanceof MediaError, `${what}: debía rechazarse`);
  assert.equal(out.code, code, `${what}: ${out.message}`);
};

const cutAfter = (bytes: Buffer, end: Buffer): Buffer => bytes.subarray(0, bytes.indexOf(end) + end.length);
// imágenes válidas con metadatos y SIN nada tras su final lógico: cualquier prefijo estricto está truncado.
const BASES: [string, Buffer][] = [
  ['jpeg', cutAfter(jpegImage(64, 48, { metadata: true, orientation: 6 }), Buffer.from([0xff, 0xd9]))],
  ['png', pngImage(16, 16, { extra: pngMetadataChunks() })],
  ['webp', webpExtended(32, 16)],
  ['webp lossless', webpLossless(8, 8)],
  ['gif', gifImage(8, 8).subarray(0, gifImage(8, 8).lastIndexOf(0x3b) + 1)],
  ['avif', heifImage()],
  ['heif idat', heifImage({ brand: 'mif1', idat: true })],
  ['heic rejilla', heifGrid({ rows: 2, columns: 2, tile: [32, 32], output: [60, 60] })],
  ['gif animado', gifAnimated(16, 8, [{ left: 0, top: 0, width: 16, height: 8 }, { left: 4, top: 2, width: 8, height: 4 }])],
  ['webp animado', webpAnimated(16, 8, [{ x: 0, y: 0, width: 16, height: 8 }, { x: 4, y: 2, width: 8, height: 4 }])],
  ['apng', apngImage(16, 8, [{ x: 0, y: 0, width: 16, height: 8 }, { x: 4, y: 2, width: 8, height: 4 }])],
];

test('las bases son válidas y cada prefijo estricto se rechaza tipado (malformed, o unsupported_type sin firma)', TIMEOUT, () => {
  BASES.forEach(([name, base]) => {
    assert.ok(!(outcome(base) instanceof MediaError), `${name} válida`);
    Array.from({ length: base.length }, (_, n) => base.subarray(0, n)).forEach((cut) => {
      const out = outcome(cut);
      assert.ok(out instanceof MediaError, `${name} cortado en ${cut.length} pasó`);
      assert.ok(out.code === MEDIA_ERROR.malformed || out.code === MEDIA_ERROR.unsupportedType, `${name} @${cut.length}: ${out.code}`);
    });
  });
});

// copia con `value` escrito en `at` (u8, u16be, u32be o u32le según el ancho).
const patched = (bytes: Buffer, at: number, write: (b: Buffer) => void): Buffer => {
  const copy = Buffer.from(bytes);
  write(copy.subarray(at));
  return copy;
};

test('longitudes que mienten: jpeg', TIMEOUT, () => {
  const jpeg = jpegImage(64, 48);
  const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  const soi = Buffer.from([0xff, 0xd8]);
  const cases: [string, Buffer][] = [
    ['APP1 de 65535 en 14 bytes', Buffer.concat([soi, Buffer.from([0xff, 0xe1, 0xff, 0xff]), Buffer.alloc(10)])],
    ['segmento de longitud 0', Buffer.concat([soi, Buffer.from([0xff, 0xdb, 0, 0]), jpeg.subarray(2)])],
    ['segmento de longitud 1', Buffer.concat([soi, Buffer.from([0xff, 0xdb, 0, 1]), jpeg.subarray(2)])],
    ['SOF con 255 componentes en 11 bytes', patched(jpeg, sof + 9, (b) => (b[0] = 255))],
    ['SOF de longitud 5', patched(jpeg, sof + 2, (b) => b.writeUInt16BE(5))],
    ['dos SOF', Buffer.concat([jpeg.subarray(0, sof), jpegSegment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])), jpeg.subarray(sof)])],
    ['sin SOS', Buffer.concat([soi, jpegSegment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])), Buffer.from([0xff, 0xd9])])],
    ['alto 0 (DNL)', patched(jpeg, sof + 5, (b) => b.writeUInt16BE(0))],
    ['un byte suelto entre segmentos', Buffer.concat([jpeg.subarray(0, sof), Buffer.from([0x00]), jpeg.subarray(sof)])],
  ];
  cases.forEach(([what, bytes]) => rejects(bytes, MEDIA_ERROR.malformed, what));
});

test('longitudes que mienten: png', TIMEOUT, () => {
  const png = pngImage(4, 4);
  const idat = png.indexOf('IDAT') - 4;
  const cases: [string, Buffer][] = [
    ['IDAT de 4 GiB', patched(png, idat, (b) => b.writeUInt32BE(0xffff_ffff))],
    ['tEXt de 2^31', pngImage(4, 4, { extra: [patched(pngChunk('tEXt', ascii('a\0b')), 0, (b) => b.writeUInt32BE(0x8000_0000))] })],
    ['crc del IHDR roto', patched(png, 29, (b) => (b[0] ^= 0xff))],
    ['IHDR de 12 bytes', patched(png, 8, (b) => b.writeUInt32BE(12))],
    ['tipo que no es ascii', pngImage(4, 4, { extra: [pngChunk('12ab', Buffer.alloc(1))] })],
    ['crítico desconocido', pngImage(4, 4, { extra: [pngChunk('ABCD', Buffer.alloc(1))] })],
    ['sin IDAT', Buffer.concat([png.subarray(0, idat), png.subarray(idat + 12 + png.readUInt32BE(idat))])],
  ];
  cases.forEach(([what, bytes]) => rejects(bytes, MEDIA_ERROR.malformed, what));
});

test('longitudes que mienten: webp y gif', TIMEOUT, () => {
  const webp = webpSimple(4, 4);
  const riff = (...chunks: Buffer[]): Buffer => {
    const body = Buffer.concat([ascii('WEBP'), ...chunks]);
    return Buffer.concat([ascii('RIFF'), patched(Buffer.alloc(4), 0, (b) => b.writeUInt32LE(body.length)), body]);
  };
  const chunk = (fourcc: string, size: number, data: Buffer): Buffer => Buffer.concat([ascii(fourcc), patched(Buffer.alloc(4), 0, (b) => b.writeUInt32LE(size)), data]);
  const gif = gifImage(4, 4, { metadata: false });
  const frameData = gif.lastIndexOf(0x2c) + 11;
  const cases: [string, Buffer][] = [
    ['RIFF de 4 GiB', patched(webp, 4, (b) => b.writeUInt32LE(0xffff_ffff))],
    ['RIFF de 4 bytes', patched(webp, 4, (b) => b.writeUInt32LE(4))],
    ['VP8 de 4 GiB', patched(webp, 16, (b) => b.writeUInt32LE(0xffff_fff0))],
    ['VP8X de 2 bytes', riff(chunk('VP8X', 2, Buffer.alloc(2)), webp.subarray(12))],
    ['tamaño impar sin relleno', riff(chunk('VP8 ', 15, webp.subarray(20, 35)))],
    ['primer chunk desconocido', riff(chunk('JUNK', 2, Buffer.alloc(2)), webp.subarray(12))],
    ['VP8 sin start code', patched(webp, 23, (b) => (b[0] = 0))],
    ['gif: sub-bloque de 200 bytes en 6', patched(gif, frameData, (b) => (b[0] = 200))],
    ['gif: bloque desconocido', Buffer.concat([gif.subarray(0, -1), Buffer.from([0x99, 0x3b])])],
  ];
  cases.forEach(([what, bytes]) => rejects(bytes, MEDIA_ERROR.malformed, what));
});

test('longitudes que mienten: heif/avif (cajas, iloc, iinf) y cajas que no se admiten', TIMEOUT, () => {
  const heif = heifImage();
  const iloc = heif.indexOf('iloc') - 4;
  // iloc v0: versión+flags (4), tamaños (2), recuento (2) y cada item: id, dref, recuento, offset (4), longitud (4).
  const exifItem = iloc + 8 + 8 + 14;
  const meta = heif.indexOf('meta') - 4;
  const metaBox = heif.subarray(meta, meta + heif.readUInt32BE(meta));
  const withIdat = heifImage({ brand: 'mif1', idat: true });
  const cases: [string, Buffer][] = [
    ['ftyp de 4 GiB', patched(heif, 0, (b) => b.writeUInt32BE(0xffff_ffff))],
    ['caja de 3 bytes', patched(heif, meta, (b) => b.writeUInt32BE(3))],
    ['largesize de 2^62', Buffer.concat([heif.subarray(0, meta), u32be(1), ascii('free'), Buffer.from([0x40, 0, 0, 0, 0, 0, 0, 0]), heif.subarray(meta)])],
    ['extent del Exif fuera del fichero', patched(heif, exifItem + 6, (b) => b.writeUInt32BE(heif.length - 4))],
    ['extent del Exif de longitud 0', patched(heif, exifItem + 10, (b) => b.writeUInt32BE(0))],
    ['extent del Exif sobre el meta (ponerlo a cero borraría la ispe)', patched(heif, exifItem + 6, (b) => b.writeUInt32BE(meta + 8))],
    ['iloc con 65535 items', patched(heif, iloc + 14, (b) => b.writeUInt16BE(0xffff))],
    ['iloc con campos de 3 bytes', patched(heif, iloc + 12, (b) => (b[0] = 0x33))],
    ['iloc versión 5', patched(heif, iloc + 8, (b) => (b[0] = 5))],
    ['moov de una secuencia', heifImage({ extraTop: [box('moov', box('mvhd', Buffer.alloc(100)))] })],
    ['uuid con xmp a la antigua', heifImage({ extraTop: [box('uuid', Buffer.alloc(16), ascii('<x:xmpmeta/>'))] })],
    ['dos meta', Buffer.concat([heif, metaBox])],
    ['sin ftyp delante', Buffer.concat([box('free'), heif])],
    ['sin pitm (no hay primario)', patched(heif, heif.indexOf('pitm'), (b) => b.write('free', 'latin1'))],
    ['un cdsc que dice 5 items y trae 1', patched(heif, heif.indexOf('cdsc') + 6, (b) => b.writeUInt16BE(5))],
    ['el primario sin entrada en iloc', patched(heif, iloc + 16, (b) => b.writeUInt16BE(9))],
    ['el Exif sobre los bytes del primario (ponerlo a cero los rompería)', patched(heif, exifItem + 6, (b) => b.writeUInt32BE(heif.readUInt32BE(iloc + 16 + 6)))],
    ['el Exif en un idat que no existe', patched(withIdat, withIdat.indexOf('idat'), (b) => b.write('free', 'latin1'))],
  ];
  cases.forEach(([what, bytes]) => {
    const out = outcome(bytes);
    // «sin ftyp delante» ni siquiera se olfatea como imagen.
    assert.ok(out instanceof MediaError && (out.code === MEDIA_ERROR.malformed || out.code === MEDIA_ERROR.unsupportedType), `${what}: ${out instanceof MediaError ? out.message : 'pasó'}`);
  });
});

test('heif: medidas que no cuadran o no se saben tomar: malformed, nunca se ignoran', TIMEOUT, () => {
  const single = (type: string, props: Buffer[], extra: Parameters<typeof heifFile>[0]['items'] = [], refs: Parameters<typeof heifFile>[0]['refs'] = []): Buffer =>
    heifFile({ primary: 1, items: [{ id: 1, type, data: ascii('primario'), props }, ...extra], refs });
  const shortIspe = fullBox('ispe', 0, u32be(640));
  const tiles = (n: number, size: (i: number) => [number, number] = () => [64, 64]): Parameters<typeof heifFile>[0]['items'] =>
    Array.from({ length: n }, (_, i) => ({ id: 100 + i, type: 'hvc1', data: ascii(`tesela-${i}`), props: [ispe(...size(i))] }));
  const grid = (data: Buffer, items: Parameters<typeof heifFile>[0]['items'], type = 'grid'): Buffer =>
    heifFile({ primary: 1, items: [{ id: 1, type, data, inIdat: true, props: [ispe(128, 128)] }, ...items], refs: [{ type: 'dimg', from: 1, to: items.map((t) => t.id) }] });
  const cases: [string, Buffer][] = [
    ['ispe corta en el primario', single('av01', [shortIspe])],
    ['ispe corta en una miniatura que se va', single('av01', [ispe(64, 64)], [{ id: 2, type: 'av01', data: ascii('mini'), props: [shortIspe] }], [{ type: 'thmb', from: 2, to: [1] }])],
    ['primario sin ispe', single('av01', [])],
    ['primario con dos ispe', single('av01', [ispe(64, 64), ispe(20_000, 20_000)])],
    ['primario de 0×64', single('av01', [ispe(0, 64)])],
    ['primario que no es imagen (Exif)', single('Exif', [ispe(64, 64)])],
    ['rejilla de 60000² (32 bits) con 2×2 teselas de 64²', grid(gridData(2, 2, 60_000, 60_000, true), tiles(4))],
    ['rejilla 2×2 con 3 teselas', grid(gridData(2, 2, 128, 128), tiles(3))],
    ['rejilla con teselas de tamaños distintos', grid(gridData(2, 2, 128, 128), tiles(4, (i) => (i === 3 ? [32, 32] : [64, 64])))],
    ['rejilla con un descriptor de 7 bytes', grid(gridData(2, 2, 128, 128).subarray(0, 7), tiles(4))],
    ['rejilla versión 1', grid(Buffer.from([1, ...gridData(2, 2, 128, 128).subarray(1)]), tiles(4))],
    ['rejilla de 0×128', grid(gridData(2, 2, 0, 128), tiles(4))],
    ['rejilla de 64×128 con 2 columnas de 64 (una entera fuera)', grid(gridData(2, 2, 64, 128), tiles(4))],
    ['rejilla cuya tesela es otra rejilla', grid(gridData(1, 1, 64, 64), [{ id: 100, type: 'grid', data: gridData(1, 1, 64, 64), props: [ispe(64, 64)] }])],
    ['overlay (iovl), que no se sabe medir', grid(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 128, 0, 128]), tiles(2), 'iovl')],
    ['identidad (iden), que no se sabe medir', grid(Buffer.alloc(1), tiles(1), 'iden')],
    ['dos irot en el primario', single('av01', [ispe(64, 32), box('irot', Buffer.from([1])), box('irot', Buffer.from([0]))])],
  ];
  cases.forEach(([what, bytes]) => rejects(bytes, MEDIA_ERROR.malformed, what));
});

test('animaciones: un frame que se sale del lienzo, o que no cuadra con su bitstream: malformed', TIMEOUT, () => {
  const gif = gifImage(1, 1, { metadata: false });
  const frame = gif.lastIndexOf(0x2c);
  const full = { x: 0, y: 0, width: 10, height: 10 };
  const webpStill = webpExtended(10, 10, { metadata: false });
  const exifChunk = riffChunk('EXIF', Buffer.concat([ascii('MM\0*'), ascii('GPS')]));
  const animated = webpAnimated(10, 10, [full]);
  const apng = apngImage(10, 10, [full, full]);
  const cases: [string, Buffer][] = [
    ['gif con un frame de 65535² en una pantalla de 1×1', patched(gif, frame + 5, (b) => (b.writeUInt16LE(65_535, 0), b.writeUInt16LE(65_535, 2)))],
    ['gif con un frame en x=5 de 6 px en una pantalla de 10', gifAnimated(10, 10, [{ left: 0, top: 0, width: 10, height: 10 }, { left: 5, top: 0, width: 6, height: 10 }])],
    ['gif con un frame en y=65535 de 1 px', gifAnimated(10, 10, [{ left: 0, top: 65_535, width: 1, height: 1 }])],
    ['webp VP8X 10×10 con un VP8 de 16383²', webpExtended(10, 10, { frame: [16_383, 16_383] })],
    ['webp VP8X 2^24² con un VP8 de 1×1', webpExtended(16_777_216, 16_777_216, { frame: [1, 1] })],
    ['webp VP8X con dos VP8', riff([webpStill.subarray(12, 30), vp8Chunk(10, 10), vp8Chunk(10, 10)])],
    ['webp ANMF en x=6 de 6 px en un lienzo de 10', webpAnimated(10, 10, [{ x: 6, y: 0, width: 6, height: 10 }])],
    ['webp ANMF en y=2^25 de 1 px', webpAnimated(10, 10, [{ x: 0, y: 33_554_430, width: 1, height: 1 }])],
    ['webp ANMF de 4×4 con un VP8 de 16383²', webpAnimated(10, 10, [{ x: 0, y: 0, width: 4, height: 4, bitstream: [16_383, 16_383] }])],
    ['webp ANMF con un EXIF dentro (se colaría entero)', webpAnimated(10, 10, [{ ...full, inner: [exifChunk] }])],
    ['webp ANMF con dos VP8', webpAnimated(10, 10, [{ ...full, inner: [vp8Chunk(10, 10)] }])],
    ['webp ANMF en una imagen fija (bit de animación apagado)', patched(animated, 20, (b) => (b[0] = 0))],
    ['webp animado con un VP8 fuera de los ANMF', riff([...[animated.subarray(12)], vp8Chunk(10, 10)])],
    ['apng con un fcTL en x=5 de 6 px en un IHDR de 10', apngImage(10, 10, [full, { x: 5, y: 0, width: 6, height: 10 }])],
    ['apng con un fcTL en x=2^32-1 de 1 px', apngImage(10, 10, [full, { x: 0xffff_ffff, y: 0, width: 1, height: 1 }])],
    ['apng con un fcTL de 0 px', apngImage(10, 10, [full, { x: 0, y: 0, width: 0, height: 10 }])],
    ['apng cuyo primer fcTL (la imagen por defecto) no llena el IHDR', apngImage(10, 10, [{ x: 0, y: 0, width: 5, height: 5 }])],
    ['apng cuyo acTL declara 2^32-1 frames y trae 2', apngImage(10, 10, [full, full], { declared: 0xffff_ffff })],
    ['apng con fcTL sin acTL', patched(apng, apng.indexOf('acTL'), (b) => b.write('tEXt', 'latin1'))],
    ['apng con dos acTL', Buffer.concat([apng.subarray(0, 33), apng.subarray(33, 53), apng.subarray(33)])],
  ];
  cases.forEach(([what, bytes]) => rejects(bytes, MEDIA_ERROR.malformed, what));
});

test(`animaciones: más de ${MEDIA_MAX_FRAMES} frames, o más de ${MEDIA_MAX_ANIMATION_PIXELS / 1e6} MP entre todos: too_many_pixels`, TIMEOUT, () => {
  const tiny = { x: 0, y: 0, width: 2, height: 2 };
  const many = MEDIA_MAX_FRAMES + 1;
  // 7000² (49 MP) pasa el tope por imagen; cuatro frames (196 MP) caben en el de la animación y cinco no.
  const side = 7000;
  const fullFrames = (n: number) => Array.from({ length: n }, () => ({ x: 0, y: 0, left: 0, top: 0, width: side, height: side }));
  const fits = [gifAnimated(side, side, fullFrames(4)), webpAnimated(side, side, fullFrames(4)), apngImage(side, side, fullFrames(4))];
  fits.forEach((bytes) => assert.ok(!(outcome(bytes) instanceof MediaError), `4 × 49 MP: ${(outcome(bytes) as MediaError).message}`));
  const cases: [string, Buffer][] = [
    [`gif con ${many} frames de 2×2`, gifAnimated(2, 2, Array.from({ length: many }, () => ({ left: 0, top: 0, width: 2, height: 2 })))],
    [`webp con ${many} frames de 2×2`, webpAnimated(2, 2, Array.from({ length: many }, () => tiny))],
    [`apng con ${many} frames de 2×2`, apngImage(2, 2, Array.from({ length: many }, () => tiny))],
    [`heic con una rejilla de 32×32 teselas de 1×1`, heifGrid({ rows: 32, columns: 32, tile: [1, 1], output: [32, 32] })],
    ['gif con 5 frames de 49 MP', gifAnimated(side, side, fullFrames(5))],
    ['webp con 5 frames de 49 MP', webpAnimated(side, side, fullFrames(5))],
    ['apng con 5 frames de 49 MP', apngImage(side, side, fullFrames(5))],
    ['apng de 49 MP cuya imagen por defecto no es frame, más 4 frames de 49 MP', apngImage(side, side, fullFrames(4), { defaultIsFrame: false })],
  ];
  cases.forEach(([what, bytes]) => {
    const started = performance.now();
    rejects(bytes, MEDIA_ERROR.tooManyPixels, what);
    assert.ok(performance.now() - started < 200, `${what}: lineal`);
  });
});

test('dimensiones enormes en ficheros diminutos: too_many_pixels sin decodificar nada', TIMEOUT, () => {
  const gif = gifImage(1, 1, { metadata: false });
  const frame = gif.lastIndexOf(0x2c);
  const cases: [string, Buffer][] = [
    ['png 100000²', pngImage(100_000, 100_000)],
    ['png 2^31-1 × 1', pngImage(0x7fff_ffff, 1)],
    ['jpeg 65535²', jpegImage(65_535, 65_535)],
    ['webp VP8X 16383² con su VP8 (lados bajo maxPx, 268 MP)', webpExtended(16_383, 16_383)],
    ['webp animado de 2^24² con un frame de 2×2', webpAnimated(16_777_216, 16_777_216, [{ x: 0, y: 0, width: 2, height: 2 }])],
    ['webp lossless 16384² (lados bajo maxPx, 268 MP)', webpLossless(16_384, 16_384)],
    ['gif con una pantalla de 65535² y un frame de 1×1', patched(gif, 6, (b) => (b.writeUInt16LE(65_535, 0), b.writeUInt16LE(65_535, 2)))],
    ['apng de 100000² con un frame de 1×1 que no es la imagen por defecto', apngImage(100_000, 100_000, [{ x: 0, y: 0, width: 1, height: 1 }], { defaultIsFrame: false })],
    ['avif con una ispe de 2^32-1', heifImage({ size: [0xffff_ffff, 0xffff_ffff] })],
    ['heic: rejilla de 20000² con 2×2 teselas de 10000² (cada una 100 MP)', heifGrid({ rows: 2, columns: 2, tile: [10_000, 10_000], output: [20_000, 20_000] })],
    ['heic: salida de 64×64 con una tesela de 30000²', heifGrid({ rows: 1, columns: 1, tile: [30_000, 30_000], output: [64, 64] })],
    ['heic: salida de 7000² con una tesela de 7000×8000 (bajo maxPx, 56 MP)', heifGrid({ rows: 1, columns: 1, tile: [7000, 8000], output: [7000, 7000] })],
    [
      'avif de 64² con un alfa de 30000²',
      heifFile({
        primary: 1,
        items: [
          { id: 1, type: 'av01', data: ascii('primario'), props: [ispe(64, 64)] },
          { id: 2, type: 'av01', data: ascii('alfa'), props: [ispe(30_000, 30_000), auxC(ALPHA_URN)] },
        ],
        refs: [{ type: 'auxl', from: 2, to: [1] }],
      }),
    ],
  ];
  cases.forEach(([what, bytes]) => {
    assert.ok(bytes.length < 1024, `${what}: diminuto`);
    const started = performance.now();
    rejects(bytes, MEDIA_ERROR.tooManyPixels, what);
    assert.ok(performance.now() - started < 50, `${what}: sin trabajo proporcional a los píxeles`);
  });
});

test('recuentos que prometen millones de piezas: lineal y rechazado (exif de 65535 entradas, 70k segmentos, 1 MB de 0xFF)', TIMEOUT, () => {
  const jpeg = jpegImage(8, 8);
  const evilExif = Buffer.from([0xff, 0xe1, 0x00, 0x12, ...Buffer.from('Exif\0\0', 'latin1'), 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0xff, 0xff]);
  const withSegments = (segments: Buffer): Buffer => Buffer.concat([jpeg.subarray(0, 20), segments, jpeg.subarray(20)]);
  const started = performance.now();
  // miles de APP1 exif cuyo IFD dice 65535 entradas: la orientación se lee acotada al segmento.
  const exifFlood = outcome(withSegments(Buffer.concat(Array.from({ length: 4000 }, () => evilExif))));
  assert.ok(!(exifFlood instanceof MediaError) && !exifFlood.bytes.includes('Exif', 0, 'latin1'));
  rejects(withSegments(Buffer.concat(Array.from({ length: 70_000 }, () => Buffer.from([0xff, 0xfe, 0x00, 0x02])))), MEDIA_ERROR.malformed, '70k COM');
  rejects(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(1 << 20, 0xff)]), MEDIA_ERROR.malformed, '1 MB de relleno 0xFF');
  rejects(pngImage(1, 1, { extra: Array.from({ length: 70_000 }, () => pngChunk('tEXt', Buffer.alloc(0))) }), MEDIA_ERROR.malformed, '70k chunks png');
  rejects(Buffer.concat([gifImage(1, 1, { metadata: false }).subarray(0, 19), Buffer.alloc(3 * 70_000, 0)]).fill(Buffer.from([0x21, 0xfe, 0x00]), 19), MEDIA_ERROR.malformed, '70k extensiones gif');
  // iloc de 100k items con 65535 extents de 0 bytes cada uno: se saltan en O(1), no se recorren.
  const ispe = fullBox('ispe', 0, u32be(8), u32be(8));
  const items = Buffer.concat(Array.from({ length: 100_000 }, () => Buffer.concat([u16be(1), u16be(0), u16be(0xffff)])));
  const ilocFlood = Buffer.concat([
    box('ftyp', ascii('avif'), u32be(0), ascii('mif1')),
    fullBox('meta', 0, fullBox('iinf', 0, u16be(0)), fullBox('iloc', 0, Buffer.from([0x00, 0x00]), u16be(0xffff), items), box('iprp', box('ipco', ispe))),
  ]);
  const flood = outcome(ilocFlood);
  assert.ok(!(flood instanceof MediaError) || flood.code === MEDIA_ERROR.malformed);
  assert.ok(performance.now() - started < 3000, `acotado al tamaño de la entrada (${Math.round(performance.now() - started)} ms)`);
});

// mulberry32: aleatorio reproducible.
const prng = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};
const SEED = 0x5eed_0001;
const MUTATIONS_PER_BASE = 1500;
const MAX_FLIPS = 4;
// valores que suelen romper longitudes: 0, 1, 0x7f, 0x80, 0xff.
const EDGE_BYTES = [0x00, 0x01, 0x7f, 0x80, 0xff];

test(`mutaciones aleatorias (semilla fija, ${MUTATIONS_PER_BASE} por base): solo MediaError, y lo que pasa es estable`, TIMEOUT, (t) => {
  const rand = prng(SEED);
  const int = (n: number): number => Math.floor(rand() * n);
  const extra: [string, Buffer][] = [['jpeg con secundaria', jpegImage(16, 16, { metadata: true })], ['gif con basura', gifImage(4, 4)], ['heic', heifImage({ brand: 'heic', compatible: ['mif1', 'heic'] })]];
  const tally = { ok: 0, rejected: 0 };
  [...BASES, ...extra].forEach(([name, base]) =>
    Array.from({ length: MUTATIONS_PER_BASE }).forEach(() => {
      const bytes = Buffer.from(base);
      Array.from({ length: 1 + int(MAX_FLIPS) }).forEach(() => (bytes[int(bytes.length)] = rand() < 0.5 ? EDGE_BYTES[int(EDGE_BYTES.length)]! : int(256)));
      const input = rand() < 0.2 ? bytes.subarray(0, int(bytes.length)) : bytes;
      const out = outcome(input);
      if (out instanceof MediaError) {
        tally.rejected += 1;
        return;
      }
      tally.ok += 1;
      const again = outcome(out.bytes);
      assert.ok(!(again instanceof MediaError), `${name}: la salida no se re-recorre (${again instanceof MediaError ? again.message : ''}) desde ${hex(input)}`);
      assert.deepEqual(again.bytes, out.bytes, `${name}: limpiar dos veces cambia algo desde ${hex(input)}`);
    }),
  );
  t.diagnostic(`aceptadas ${tally.ok}, rechazadas ${tally.rejected}`);
  assert.ok(tally.ok > 0 && tally.rejected > 0);
});
