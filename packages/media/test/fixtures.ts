// imágenes mínimas construidas byte a byte: estructura válida de cada formato con los metadatos que la subida debe
// quitar (exif con gps, xmp, iptc, comentarios, texto png, exif webp, extensiones gif, items Exif/xmp de heif) marcados
// con METADATA_MARKER para buscarlos en la salida. nunca fotos reales: los píxeles son relleno.

import { crc32 } from 'node:zlib';

/** texto que llevan todos los metadatos de las fixtures: no debe sobrevivir a la subida. */
export const METADATA_MARKER = 'GPS-SECRETO-40.4168N';

export const ascii = (s: string): Buffer => Buffer.from(s, 'latin1');
export const u16be = (n: number): Buffer => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
export const u32be = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const u16le = (n: number): Buffer => Buffer.from([n & 0xff, (n >> 8) & 0xff]);
const u32le = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const u24le = (n: number): Buffer => Buffer.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff]);

// --- png ---
export const pngChunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([ascii(type), data]);
  return Buffer.concat([u32be(data.length), body, u32be(crc32(body))]);
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** IDAT de relleno (un zlib vacío): los tests buscan que llegue intacto. */
export const PNG_IDAT = pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]));

/** png con IHDR, los chunks `extra` antes de IDAT, un IDAT de relleno, IEND y `trailer` detrás. */
export function pngImage(width: number, height: number, opts: { extra?: Buffer[]; trailer?: Buffer } = {}): Buffer {
  const ihdr = Buffer.concat([u32be(width), u32be(height), Buffer.from([8, 6, 0, 0, 0])]);
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), ...(opts.extra ?? []), PNG_IDAT, pngChunk('IEND', Buffer.alloc(0)), opts.trailer ?? Buffer.alloc(0)]);
}

/** los chunks de metadatos de png que la subida quita (eXIf, tEXt, iTXt, zTXt, tIME), todos con el marcador. */
export const pngMetadataChunks = (): Buffer[] => [
  pngChunk('eXIf', Buffer.concat([ascii('MM\0*'), ascii(METADATA_MARKER)])),
  pngChunk('tEXt', ascii(`Comment\0${METADATA_MARKER}`)),
  pngChunk('iTXt', ascii(`Author\0\0\0\0\0${METADATA_MARKER}`)),
  pngChunk('zTXt', ascii(`Raw\0\0${METADATA_MARKER}`)),
  pngChunk('tIME', Buffer.from([0x07, 0xea, 10, 29, 12, 0, 0])),
];

// --- exif (jpeg APP1 y item Exif de heif) ---
// tiff big-endian: IFD0 con la orientación y un puntero al IFD gps, que lleva el marcador como texto.
function exifTiff(orientation: number | null): Buffer {
  const entries: Buffer[] = [];
  const ifd0Count = (orientation !== null ? 1 : 0) + 1;
  const ifd0Size = 2 + ifd0Count * 12 + 4;
  const gpsIfdOffset = 8 + ifd0Size;
  if (orientation !== null) entries.push(Buffer.concat([u16be(0x0112), u16be(3), u32be(1), u16be(orientation), u16be(0)]));
  entries.push(Buffer.concat([u16be(0x8825), u16be(4), u32be(1), u32be(gpsIfdOffset)]));
  const marker = ascii(`${METADATA_MARKER}\0`);
  const gpsValueOffset = gpsIfdOffset + 2 + 12 + 4;
  const gpsIfd = Buffer.concat([u16be(1), u16be(0x0001), u16be(2), u32be(marker.length), u32be(gpsValueOffset), u32be(0)]);
  return Buffer.concat([ascii('MM'), u16be(42), u32be(8), u16be(ifd0Count), ...entries, u32be(0), gpsIfd, marker]);
}

// --- jpeg ---
export const jpegSegment = (marker: number, data: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker]), u16be(data.length + 2), data]);
const exifApp1 = (orientation: number | null): Buffer => jpegSegment(0xe1, Buffer.concat([ascii('Exif\0\0'), exifTiff(orientation)]));

/** datos de entropía de relleno con un 0xFF de relleno (FF 00) y un reinicio (FF D0): no son marcadores. */
export const JPEG_SCAN_DATA = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78]);
/** perfil icc (APP2 ICC_PROFILE) y APP14 Adobe: se conservan. */
export const JPEG_ICC_SEGMENT = jpegSegment(0xe2, Buffer.concat([ascii('ICC_PROFILE\0'), Buffer.from([1, 1]), ascii('perfil-de-color')]));
export const JPEG_ADOBE_SEGMENT = jpegSegment(0xee, Buffer.concat([ascii('Adobe'), Buffer.from([0, 100, 0, 0, 0, 0, 1])]));
const JFIF_BASE = Buffer.concat([ascii('JFIF\0'), Buffer.from([1, 1, 0, 0, 1, 0, 1])]);
/** APP0 jfif sin miniatura: tal cual se queda. */
export const JPEG_JFIF_SEGMENT = jpegSegment(0xe0, Buffer.concat([JFIF_BASE, Buffer.from([0, 0])]));
// miniatura jfif de 8×1 (24 bytes rgb) con el marcador dentro.
const JFIF_THUMB_WIDTH = 8;
const jfifWithThumbnail = (): Buffer => {
  const rgb = Buffer.alloc(JFIF_THUMB_WIDTH * 3);
  ascii(METADATA_MARKER).copy(rgb);
  return jpegSegment(0xe0, Buffer.concat([JFIF_BASE, Buffer.from([JFIF_THUMB_WIDTH, 1]), rgb]));
};

export interface JpegOptions {
  orientation?: number | null;
  // exif/xmp/iptc/comentario/mpf con el marcador, y una imagen secundaria tras el EOI.
  metadata?: boolean;
  // el APP0 jfif trae una miniatura (con el marcador).
  jfifThumbnail?: boolean;
}

/** jpeg baseline mínimo: SOI, APP0, [metadatos], APP2 icc, APP14, DQT, SOF0 (w×h), DHT, SOS + scan, EOI [+ secundaria]. */
export function jpegImage(width: number, height: number, opts: JpegOptions = {}): Buffer {
  const meta = opts.metadata ?? false;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    opts.jfifThumbnail ? jfifWithThumbnail() : JPEG_JFIF_SEGMENT,
    ...(meta || opts.orientation != null ? [exifApp1(opts.orientation ?? null)] : []),
    ...(meta
      ? [
          jpegSegment(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${METADATA_MARKER}</x:xmpmeta>`)),
          jpegSegment(0xed, ascii(`Photoshop 3.0\0${METADATA_MARKER}`)),
          jpegSegment(0xfe, ascii(METADATA_MARKER)),
          jpegSegment(0xe2, ascii(`MPF\0${METADATA_MARKER}`)),
        ]
      : []),
    JPEG_ICC_SEGMENT,
    JPEG_ADOBE_SEGMENT,
    jpegSegment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    jpegSegment(0xc0, Buffer.concat([Buffer.from([8]), u16be(height), u16be(width), Buffer.from([1, 1, 0x11, 0])])),
    jpegSegment(0xc4, Buffer.concat([Buffer.from([0]), Buffer.alloc(16, 0)])),
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    JPEG_SCAN_DATA,
    Buffer.from([0xff, 0xd9]),
    ...(meta ? [Buffer.concat([Buffer.from([0xff, 0xd8]), exifApp1(1), Buffer.from([0xff, 0xd9])])] : []),
  ]);
}

// --- webp ---
const riffChunk = (fourcc: string, data: Buffer): Buffer =>
  Buffer.concat([ascii(fourcc), u32le(data.length), data, data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
const riff = (chunks: Buffer[]): Buffer => {
  const body = Buffer.concat([ascii('WEBP'), ...chunks]);
  return Buffer.concat([ascii('RIFF'), u32le(body.length), body]);
};

/** fotograma VP8 (keyframe) con start code y w×h (14 bits). */
export const vp8Chunk = (width: number, height: number): Buffer =>
  riffChunk('VP8 ', Buffer.concat([Buffer.from([0x10, 0x02, 0x00]), Buffer.from([0x9d, 0x01, 0x2a]), u16le(width), u16le(height), Buffer.alloc(6, 7)]));

/** webp simple (solo VP8). */
export const webpSimple = (width: number, height: number): Buffer => riff([vp8Chunk(width, height)]);

/** webp lossless (VP8L: firma 0x2f + 14 bits ancho-1 + 14 bits alto-1). */
export function webpLossless(width: number, height: number): Buffer {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return riff([riffChunk('VP8L', Buffer.concat([Buffer.from([0x2f]), u32le(bits >>> 0), Buffer.alloc(4, 1)]))]);
}

/** VP8X (icc + exif + xmp, o solo icc) + ICCP + VP8 [+ EXIF + `XMP ` impar, con relleno]; el VP8 mide `frame` si se da. */
export function webpExtended(width: number, height: number, opts: { metadata?: boolean; frame?: [number, number] } = {}): Buffer {
  const meta = opts.metadata ?? true;
  const flags = meta ? 0x08 | 0x04 | 0x20 : 0x20;
  const [fw, fh] = opts.frame ?? [width & 0x3fff, height & 0x3fff];
  return riff([
    riffChunk('VP8X', Buffer.concat([Buffer.from([flags, 0, 0, 0]), u24le(width - 1), u24le(height - 1)])),
    riffChunk('ICCP', ascii('perfil')),
    vp8Chunk(fw, fh),
    ...(meta ? [riffChunk('EXIF', Buffer.concat([ascii('MM\0*'), ascii(METADATA_MARKER)])), riffChunk('XMP ', ascii(`${METADATA_MARKER}x`))] : []),
  ]);
}

// --- gif ---
const subBlocks = (data: Buffer): Buffer => Buffer.concat([Buffer.from([data.length]), data, Buffer.from([0])]);

/** gif89a w×h con tabla global, NETSCAPE2.0 (se conserva), xmp y comentario (se quitan), GCE, un frame y basura tras el trailer. */
export function gifImage(width: number, height: number, opts: { metadata?: boolean } = {}): Buffer {
  const meta = opts.metadata ?? true;
  return Buffer.concat([
    ascii('GIF89a'),
    u16le(width),
    u16le(height),
    Buffer.from([0x80, 0, 0]),
    Buffer.from([0, 0, 0, 255, 255, 255]),
    Buffer.from([0x21, 0xff, 11]),
    ascii('NETSCAPE2.0'),
    Buffer.from([3, 1, 0, 0, 0]),
    ...(meta
      ? [Buffer.concat([Buffer.from([0x21, 0xff, 11]), ascii('XMP DataXMP'), subBlocks(ascii(METADATA_MARKER))]), Buffer.concat([Buffer.from([0x21, 0xfe]), subBlocks(ascii(METADATA_MARKER))])]
      : []),
    Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]),
    Buffer.from([0x2c]),
    u16le(0),
    u16le(0),
    u16le(width),
    u16le(height),
    Buffer.from([0]),
    Buffer.from([2]),
    subBlocks(Buffer.from([0x4c, 0x01])),
    Buffer.from([0x3b]),
    ...(meta ? [ascii(METADATA_MARKER)] : []),
  ]);
}

// --- heif / avif (iso-bmff) ---
export const box = (type: string, ...children: Buffer[]): Buffer => {
  const body = Buffer.concat(children);
  return Buffer.concat([u32be(8 + body.length), ascii(type), body]);
};
export const fullBox = (type: string, version: number, ...children: Buffer[]): Buffer => box(type, Buffer.from([version, 0, 0, 0]), ...children);

/** los bytes del item de imagen (un bitstream de relleno): la limpieza no debe tocarlos. */
export const HEIF_IMAGE_DATA = Buffer.from('bitstream-de-relleno-0123456789', 'latin1');
export const heifExifData = (): Buffer => Buffer.concat([u32be(0), exifTiff(6)]);
export const heifXmpData = (): Buffer => ascii(`<x:xmpmeta>${METADATA_MARKER}</x:xmpmeta>`);

export interface HeifOptions {
  // marca mayor de la ftyp (avif, heic, mif1…) y las compatibles.
  brand?: string;
  compatible?: string[];
  // las ispe del ipco (la primera es la del item de imagen).
  sizes?: [number, number][];
  irotAngle?: number;
  // items Exif (con gps) y mime (xmp); con `idat`, el Exif va en el idat del meta (iloc v1, construcción 1).
  metadata?: boolean;
  idat?: boolean;
  // cajas de primer nivel tras el meta (moov, uuid…).
  extraTop?: Buffer[];
}

const infe = (id: number, type: string, contentType?: string): Buffer =>
  fullBox('infe', 2, u16be(id), u16be(0), ascii(type), ascii('\0'), contentType ? ascii(`${contentType}\0`) : Buffer.alloc(0));

/** heif/avif: ftyp, meta (hdlr, pitm, iinf, iloc, [idat], iprp con ispe/irot e ipma) y mdat con el item de imagen y los de metadatos. */
export function heifImage(opts: HeifOptions = {}): Buffer {
  const meta = opts.metadata ?? true;
  const exif = heifExifData();
  const xmp = heifXmpData();
  const ftyp = box('ftyp', ascii(opts.brand ?? 'avif'), u32be(0), ...(opts.compatible ?? ['mif1', 'miaf']).map(ascii));
  const sizes = opts.sizes ?? [[640, 480]];
  const props = [...sizes.map(([w, h]) => fullBox('ispe', 0, u32be(w), u32be(h))), ...(opts.irotAngle !== undefined ? [box('irot', Buffer.from([opts.irotAngle]))] : [])];
  const ipma = fullBox('ipma', 0, u32be(1), u16be(1), Buffer.from([props.length, ...props.map((_, i) => 0x80 | (i + 1))]));
  const iloc = opts.idat ? 1 : 0;
  // el mdat: imagen, [exif si no va en idat], xmp; los offsets dependen del tamaño del meta, que no cambia con ellos.
  const mdatParts = [HEIF_IMAGE_DATA, ...(meta && !opts.idat ? [exif] : []), ...(meta ? [xmp] : [])];
  const metaBox = (mdatStart: number): Buffer => {
    const at = mdatParts.reduce<number[]>((acc, p, i) => [...acc, i === 0 ? mdatStart : acc[i - 1]! + mdatParts[i - 1]!.length], []);
    const loc = (id: number, method: number, offset: number, length: number): Buffer =>
      Buffer.concat([u16be(id), ...(iloc ? [u16be(method)] : []), u16be(0), u16be(1), u32be(offset), u32be(length)]);
    const items = [
      loc(1, 0, at[0]!, HEIF_IMAGE_DATA.length),
      ...(meta ? [opts.idat ? loc(2, 1, 0, exif.length) : loc(2, 0, at[1]!, exif.length), loc(3, 0, at.at(-1)!, xmp.length)] : []),
    ];
    return fullBox(
      'meta',
      0,
      fullBox('hdlr', 0, u32be(0), ascii('pict'), Buffer.alloc(13)),
      fullBox('pitm', 0, u16be(1)),
      fullBox('iinf', 0, u16be(meta ? 3 : 1), infe(1, opts.brand === 'heic' ? 'hvc1' : 'av01'), ...(meta ? [infe(2, 'Exif'), infe(3, 'mime', 'application/rdf+xml')] : [])),
      fullBox('iloc', iloc, Buffer.from([0x44, 0x00]), u16be(items.length), ...items),
      ...(meta && opts.idat ? [box('idat', exif)] : []),
      box('iprp', box('ipco', ...props), ipma),
    );
  };
  const mdatStart = ftyp.length + metaBox(0).length + 8;
  return Buffer.concat([ftyp, metaBox(mdatStart), box('mdat', ...mdatParts), ...(opts.extraTop ?? [])]);
}

/** caja ftyp con la marca mayor dada (heic, mif1…) y nada más, para el olfateo. */
export const ftypOnly = (major: string, compatible: string[] = []): Buffer =>
  Buffer.concat([box('ftyp', ascii(major), Buffer.alloc(4), ...compatible.map(ascii)), Buffer.alloc(8)]);
