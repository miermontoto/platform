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

/** un frame de apng: el rectángulo de su fcTL. */
export interface PngFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

const fcTL = (sequence: number, f: PngFrame): Buffer =>
  pngChunk('fcTL', Buffer.concat([u32be(sequence), u32be(f.width), u32be(f.height), u32be(f.x), u32be(f.y), Buffer.from([0, 1, 0, 10, 0, 0])]));

/** apng: acTL (que declara `declared` o los que hay), el primer fcTL antes del IDAT si la imagen por defecto es frame, y
 * cada frame siguiente como fcTL + fdAT. */
export function apngImage(width: number, height: number, frames: PngFrame[], opts: { defaultIsFrame?: boolean; declared?: number } = {}): Buffer {
  const first = opts.defaultIsFrame ?? true;
  const ihdr = Buffer.concat([u32be(width), u32be(height), Buffer.from([8, 6, 0, 0, 0])]);
  const later = first ? frames.slice(1) : frames;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('acTL', Buffer.concat([u32be(opts.declared ?? frames.length), u32be(0)])),
    ...(first ? [fcTL(0, frames[0]!)] : []),
    PNG_IDAT,
    ...later.flatMap((f, i) => [fcTL(1 + 2 * i, f), pngChunk('fdAT', Buffer.concat([u32be(2 + 2 * i), PNG_IDAT.subarray(8, -4)]))]),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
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
export const riffChunk = (fourcc: string, data: Buffer): Buffer =>
  Buffer.concat([ascii(fourcc), u32le(data.length), data, data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
export const riff = (chunks: Buffer[]): Buffer => {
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

/** un frame de webp animado: su rectángulo en el ANMF, el tamaño de su bitstream y chunks de más dentro. */
export interface WebpFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  bitstream?: [number, number];
  inner?: Buffer[];
}

/** webp animado: VP8X con el bit de animación (y exif/xmp con `metadata`), ANIM y un ANMF por frame. */
export function webpAnimated(width: number, height: number, frames: WebpFrame[], opts: { metadata?: boolean } = {}): Buffer {
  const meta = opts.metadata ?? false;
  const flags = 0x02 | (meta ? 0x08 | 0x04 : 0);
  return riff([
    riffChunk('VP8X', Buffer.concat([Buffer.from([flags, 0, 0, 0]), u24le(width - 1), u24le(height - 1)])),
    riffChunk('ANIM', Buffer.from([0, 0, 0, 0, 0, 0])),
    ...frames.map((f) =>
      riffChunk(
        'ANMF',
        Buffer.concat([u24le(f.x / 2), u24le(f.y / 2), u24le(f.width - 1), u24le(f.height - 1), u24le(100), Buffer.from([0]), vp8Chunk(...(f.bitstream ?? [f.width, f.height])), ...(f.inner ?? [])]),
      ),
    ),
    ...(meta ? [riffChunk('EXIF', Buffer.concat([ascii('MM\0*'), ascii(METADATA_MARKER)]))] : []),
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

/** gif animado: pantalla lógica de ancho × alto y un frame (GCE + descriptor + datos) por rectángulo. */
export function gifAnimated(width: number, height: number, frames: { left: number; top: number; width: number; height: number }[]): Buffer {
  const still = gifImage(width, height, { metadata: false });
  const header = still.subarray(0, still.indexOf(Buffer.from([0x21, 0xf9])));
  return Buffer.concat([
    header,
    ...frames.map((f) =>
      Buffer.concat([Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c]), u16le(f.left), u16le(f.top), u16le(f.width), u16le(f.height), Buffer.from([0, 2]), subBlocks(Buffer.from([0x4c, 0x01]))]),
    ),
    Buffer.from([0x3b]),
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
export const ALPHA_URN = 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha';
export const DEPTH_URN = 'urn:mpeg:hevc:2015:auxid:2';

export const ispe = (width: number, height: number): Buffer => fullBox('ispe', 0, u32be(width), u32be(height));
export const irot = (angle: number): Buffer => box('irot', Buffer.from([angle]));
export const auxC = (urn: string): Buffer => fullBox('auxC', 0, ascii(`${urn}\0`));
/** datos de un item `grid`: versión 0, flags (1 = campos de 32 bits), filas-1, columnas-1, ancho y alto de salida. */
export const gridData = (rows: number, columns: number, width: number, height: number, wide = false): Buffer =>
  Buffer.concat([Buffer.from([0, wide ? 1 : 0, rows - 1, columns - 1]), ...(wide ? [u32be(width), u32be(height)] : [u16be(width), u16be(height)])]);

export interface HeifItem {
  id: number;
  type: string;
  data: Buffer;
  contentType?: string;
  // los datos van en el idat del meta (iloc v1, construcción 1) en vez del mdat.
  inIdat?: boolean;
  // las propiedades del ipco que le asocia el ipma (ispe, irot, auxC…).
  props?: Buffer[];
}

export interface HeifFile {
  // marca mayor de la ftyp (avif, heic, mif1…) y las compatibles.
  brand?: string;
  compatible?: string[];
  primary: number;
  items: HeifItem[];
  // iref: thmb, auxl, dimg, cdsc… (from → to).
  refs?: { type: string; from: number; to: number[] }[];
  // cajas de primer nivel tras el mdat (moov, uuid…).
  extraTop?: Buffer[];
}

const infe = (id: number, type: string, contentType?: string): Buffer =>
  fullBox('infe', 2, u16be(id), u16be(0), ascii(type), ascii('\0'), contentType ? ascii(`${contentType}\0`) : Buffer.alloc(0));

// offset de los datos de cada item dentro de su contenedor, en orden.
const offsets = (items: HeifItem[], start: number): Map<number, number> =>
  items.reduce((acc, it, i) => acc.set(it.id, i === 0 ? start : acc.get(items[i - 1]!.id)! + items[i - 1]!.data.length), new Map<number, number>());

/** heif/avif: ftyp, meta (hdlr, pitm, iinf, [iref], iloc, [idat], iprp con ipco e ipma) y mdat con los datos de cada item. */
export function heifFile(spec: HeifFile): Buffer {
  const ftyp = box('ftyp', ascii(spec.brand ?? 'avif'), u32be(0), ...(spec.compatible ?? ['mif1', 'miaf']).map(ascii));
  // índice (desde 1) de la primera propiedad de cada item en el ipco: los mismos offsets, contando propiedades.
  const firstProp = offsets(spec.items.map((it) => ({ ...it, data: Buffer.alloc(it.props?.length ?? 0) })), 1);
  const withProps = spec.items.filter((it) => (it.props?.length ?? 0) > 0);
  // más de 127 propiedades piden índices de 15 bits (flags & 1).
  const wide = spec.items.reduce((n, it) => n + (it.props?.length ?? 0), 0) > 0x7f;
  const index = (i: number): Buffer => (wide ? u16be(0x8000 | i) : Buffer.from([0x80 | i]));
  const ipma = box(
    'ipma',
    Buffer.from([0, 0, 0, wide ? 1 : 0]),
    u32be(withProps.length),
    ...withProps.map((it) => Buffer.concat([u16be(it.id), Buffer.from([it.props!.length]), ...it.props!.map((_, k) => index(firstProp.get(it.id)! + k))])),
  );
  const iref = spec.refs?.length ? [fullBox('iref', 0, ...spec.refs.map((r) => box(r.type, u16be(r.from), u16be(r.to.length), ...r.to.map(u16be))))] : [];
  const version = spec.items.some((it) => it.inIdat) ? 1 : 0;
  const inMdat = spec.items.filter((it) => !it.inIdat);
  const inIdat = spec.items.filter((it) => it.inIdat);
  // los offsets dependen del tamaño del meta, que no cambia con ellos: se construye dos veces.
  const metaBox = (mdatStart: number): Buffer => {
    const at = new Map([...offsets(inMdat, mdatStart), ...offsets(inIdat, 0)]);
    const loc = (it: HeifItem): Buffer => Buffer.concat([u16be(it.id), ...(version ? [u16be(it.inIdat ? 1 : 0)] : []), u16be(0), u16be(1), u32be(at.get(it.id)!), u32be(it.data.length)]);
    return fullBox(
      'meta',
      0,
      fullBox('hdlr', 0, u32be(0), ascii('pict'), Buffer.alloc(13)),
      fullBox('pitm', 0, u16be(spec.primary)),
      fullBox('iinf', 0, u16be(spec.items.length), ...spec.items.map((it) => infe(it.id, it.type, it.contentType))),
      ...iref,
      fullBox('iloc', version, Buffer.from([0x44, 0x00]), u16be(spec.items.length), ...spec.items.map(loc)),
      ...(inIdat.length > 0 ? [box('idat', ...inIdat.map((it) => it.data))] : []),
      box('iprp', box('ipco', ...spec.items.flatMap((it) => it.props ?? [])), ipma),
    );
  };
  const mdatStart = ftyp.length + metaBox(0).length + 8;
  return Buffer.concat([ftyp, metaBox(mdatStart), box('mdat', ...inMdat.map((it) => it.data)), ...(spec.extraTop ?? [])]);
}

export interface HeifOptions {
  brand?: string;
  compatible?: string[];
  // la ispe del primario.
  size?: [number, number];
  irotAngle?: number;
  // items Exif (con gps) y mime (xmp) que describen al primario; con `idat`, el Exif va en el idat del meta.
  metadata?: boolean;
  idat?: boolean;
  extraTop?: Buffer[];
}

/** el heif de siempre: primario (id 1) y, con metadatos, Exif (2) y xmp (3) en ese orden de iloc (v0 sin idat). */
export function heifImage(opts: HeifOptions = {}): Buffer {
  const meta = opts.metadata ?? true;
  const [width, height] = opts.size ?? [640, 480];
  const props = [ispe(width, height), ...(opts.irotAngle !== undefined ? [irot(opts.irotAngle)] : [])];
  return heifFile({
    brand: opts.brand,
    compatible: opts.compatible,
    primary: 1,
    items: [
      { id: 1, type: opts.brand === 'heic' ? 'hvc1' : 'av01', data: HEIF_IMAGE_DATA, props },
      ...(meta
        ? [
            { id: 2, type: 'Exif', data: heifExifData(), inIdat: opts.idat },
            { id: 3, type: 'mime', contentType: 'application/rdf+xml', data: heifXmpData() },
          ]
        : []),
    ],
    refs: meta ? [{ type: 'cdsc', from: 2, to: [1] }, { type: 'cdsc', from: 3, to: [1] }] : [],
    extraTop: opts.extraTop,
  });
}

export interface HeifGridOptions {
  rows: number;
  columns: number;
  tile: [number, number];
  output: [number, number];
  // campos de 32 bits en el grid.
  wide?: boolean;
  // tipo del primario (grid; iovl para un derivado que no se sabe medir).
  type?: string;
  irotAngle?: number;
}

/** heic cuyo primario (id 1) es un grid en idat con filas × columnas teselas hvc1 (ids 100…), referenciadas por dimg. */
export function heifGrid(opts: HeifGridOptions): Buffer {
  const ids = Array.from({ length: opts.rows * opts.columns }, (_, i) => 100 + i);
  const [outputWidth, outputHeight] = opts.output;
  return heifFile({
    brand: 'heic',
    compatible: ['mif1', 'heic'],
    primary: 1,
    items: [
      {
        id: 1,
        type: opts.type ?? 'grid',
        data: gridData(opts.rows, opts.columns, outputWidth, outputHeight, opts.wide),
        inIdat: true,
        props: [ispe(outputWidth, outputHeight), ...(opts.irotAngle !== undefined ? [irot(opts.irotAngle)] : [])],
      },
      ...ids.map((id) => ({ id, type: 'hvc1', data: Buffer.from(`tesela-${id}`, 'latin1'), props: [ispe(...opts.tile)] })),
    ],
    refs: [{ type: 'dimg', from: 1, to: ids }],
  });
}

/** caja ftyp con la marca mayor dada (heic, mif1…) y nada más, para el olfateo. */
export const ftypOnly = (major: string, compatible: string[] = []): Buffer =>
  Buffer.concat([box('ftyp', ascii(major), Buffer.alloc(4), ...compatible.map(ascii)), Buffer.alloc(8)]);
