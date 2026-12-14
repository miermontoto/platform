// jpeg: estructura en piezas (marcadores con su segmento y los datos de entropía de cada scan) hasta el EOI de la
// imagen principal, dimensiones del SOFn y limpieza sin pérdida. de lo que no son píxeles sobrevive solo lo que cambia
// cómo se pinta:
//   - el APP0 jfif justo tras SOI (sin su miniatura, que puede ser del original sin recortar; otro APP0 es jfxx: fuera).
//   - APP2 ICC_PROFILE: sin él una foto display p3 se pinta como srgb (colores lavados). es el perfil genérico del
//     dispositivo (sin gps ni fechas de la toma).
//   - APP14 Adobe: la transformada de color (ycc/rgb, ycck/cmyk); sin ella un cmyk sale con los colores invertidos.
// fuera: APP1 (exif con gps, xmp), el resto de APPn (iptc, mpf, jumbf/c2pa, fabricante), COM, los JPGn y lo que va tras
// el EOI (secundarias mpf, mapas de ganancia, basura). si la orientación exif era ≠ 1 se re-inserta un APP1 mínimo con
// SOLO ella (sin él la foto saldría girada).
//
// footguns: dentro de un scan, 0xFF va seguido de 0x00 (relleno) o de un RSTn; cualquier otro par es un marcador real
// (progresivos: DHT/SOS entre scans, y metadatos que alguien metió tras el primer scan).

import { IMAGE_MIME } from './constants.js';
import { malformed } from './errors.js';
import type { ParsedImage } from './types.js';

const MIME = IMAGE_MIME.jpeg;
const MARKER_PREFIX = 0xff;
const STUFFED_ZERO = 0x00;
export const JPEG_MARKER = {
  soi: 0xd8,
  eoi: 0xd9,
  sos: 0xda,
  dqt: 0xdb,
  dnl: 0xdc,
  dri: 0xdd,
  dhp: 0xde,
  exp: 0xdf,
  dht: 0xc4,
  dac: 0xcc,
  app0: 0xe0,
  app1: 0xe1,
  app2: 0xe2,
  app14: 0xee,
  com: 0xfe,
} as const;
// marcadores sin longitud: TEM y los reinicios RST0..RST7.
const TEM = 0x01;
const RST_FIRST = 0xd0;
const RST_LAST = 0xd7;
// SOFn = C0..CF salvo DHT (C4), JPG (C8) y DAC (CC).
const SOF_FIRST = 0xc0;
const SOF_LAST = 0xcf;
const NOT_SOF: ReadonlySet<number> = new Set([JPEG_MARKER.dht, 0xc8, JPEG_MARKER.dac]);
// lo que necesita el decodificador además de los SOFn: tablas, reinicios y scans.
const RENDER_MARKERS: ReadonlySet<number> = new Set([
  JPEG_MARKER.soi,
  JPEG_MARKER.eoi,
  JPEG_MARKER.sos,
  JPEG_MARKER.dqt,
  JPEG_MARKER.dnl,
  JPEG_MARKER.dri,
  JPEG_MARKER.dhp,
  JPEG_MARKER.exp,
  JPEG_MARKER.dht,
  JPEG_MARKER.dac,
  TEM,
]);
const SEGMENT_LENGTH_BYTES = 2;
const MARKER_BYTES = 2;
// tope de piezas: un jpeg real tiene decenas; sin él, 10 MB de segmentos de 4 bytes serían millones de objetos.
const MAX_PIECES = 65_536;

export interface JpegPiece {
  // marcador (sin el 0xFF) o null = datos de entropía de un scan.
  marker: number | null;
  start: number;
  end: number;
  // inicio de los datos del segmento (tras marcador + longitud); = end en los marcadores sin longitud.
  dataStart: number;
}

const isStandalone = (m: number): boolean => m === TEM || (m >= RST_FIRST && m <= RST_LAST);

/** ¿es un SOFn (cabecera de frame con las dimensiones)? */
export const isSofMarker = (m: number | null): boolean => m !== null && m >= SOF_FIRST && m <= SOF_LAST && !NOT_SOF.has(m);

// fin de los datos de entropía que empiezan en `from`: el primer 0xFF seguido de un marcador real (o el final).
function entropyEnd(bytes: Buffer, from: number): number {
  let i = bytes.indexOf(MARKER_PREFIX, from);
  while (i !== -1 && i + 1 < bytes.length) {
    const next = bytes[i + 1]!;
    if (next === STUFFED_ZERO || (next >= RST_FIRST && next <= RST_LAST)) i = bytes.indexOf(MARKER_PREFIX, i + 2);
    else if (next === MARKER_PREFIX) i += 1;
    else return i;
  }
  return bytes.length;
}

/**
 * piezas de un jpeg de SOI al EOI de la imagen principal (lo de después no se devuelve). lanza malformed sin SOI, sin
 * EOI (truncado), con un segmento que se sale del fichero, bytes sueltos entre segmentos o demasiadas piezas.
 */
export function jpegStructure(bytes: Buffer): JpegPiece[] {
  if (bytes.length < MARKER_BYTES || bytes[0] !== MARKER_PREFIX || bytes[1] !== JPEG_MARKER.soi) throw malformed(MIME, 'no SOI');
  const pieces: JpegPiece[] = [{ marker: JPEG_MARKER.soi, start: 0, end: MARKER_BYTES, dataStart: MARKER_BYTES }];
  let pos = MARKER_BYTES;
  // cursor binario con salida temprana: un reduce aquí sería más confuso que el bucle.
  while (pos < bytes.length) {
    if (pieces.length > MAX_PIECES) throw malformed(MIME, `more than ${MAX_PIECES} segments`);
    if (bytes[pos] !== MARKER_PREFIX) throw malformed(MIME, `stray byte at ${pos}`);
    // bytes de relleno 0xFF antes del código del marcador.
    let m = pos;
    while (m + 1 < bytes.length && bytes[m + 1] === MARKER_PREFIX) m += 1;
    if (m + 1 >= bytes.length) break;
    const marker = bytes[m + 1]!;
    const codeEnd = m + MARKER_BYTES;
    if (marker === JPEG_MARKER.eoi) {
      pieces.push({ marker, start: pos, end: codeEnd, dataStart: codeEnd });
      return pieces;
    }
    if (isStandalone(marker)) {
      pieces.push({ marker, start: pos, end: codeEnd, dataStart: codeEnd });
      pos = codeEnd;
      continue;
    }
    if (codeEnd + SEGMENT_LENGTH_BYTES > bytes.length) break;
    const length = bytes.readUInt16BE(codeEnd);
    const end = codeEnd + length;
    if (length < SEGMENT_LENGTH_BYTES) throw malformed(MIME, `segment 0x${marker.toString(16)} declares length ${length}`);
    if (end > bytes.length) throw malformed(MIME, `segment 0x${marker.toString(16)} runs past the end of the file`);
    pieces.push({ marker, start: pos, end, dataStart: codeEnd + SEGMENT_LENGTH_BYTES });
    pos = end;
    if (marker === JPEG_MARKER.sos) {
      const scanEnd = entropyEnd(bytes, pos);
      if (scanEnd > pos) pieces.push({ marker: null, start: pos, end: scanEnd, dataStart: pos });
      pos = scanEnd;
    }
  }
  throw malformed(MIME, 'truncated: no EOI');
}

// --- exif: solo la orientación ---
const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const TIFF_LITTLE = 0x4949; // "II"
const TIFF_BIG = 0x4d4d; // "MM"
const TIFF_MAGIC = 42;
const TIFF_IFD0_OFFSET_AT = 4;
const TIFF_HEADER_BYTES = 8;
const IFD_COUNT_BYTES = 2;
const IFD_ENTRY_BYTES = 12;
const IFD_NEXT_BYTES = 4;
const IFD_ENTRY_TYPE_AT = 2;
const IFD_ENTRY_COUNT_AT = 4;
const IFD_ENTRY_VALUE_AT = 8;
const TIFF_TYPE_SHORT = 3;
const ORIENTATION_TAG = 0x0112;
/** orientación exif por defecto (sin girar) y la mayor válida. */
export const EXIF_ORIENTATION_NORMAL = 1;
const EXIF_ORIENTATION_MAX = 8;
// 5..8 transponen: el ancho y el alto que se ven son los del frame cruzados.
const EXIF_ORIENTATION_TRANSPOSED_FROM = 5;

const startsWith = (data: Buffer, prefix: Buffer): boolean => data.length >= prefix.length && data.subarray(0, prefix.length).equals(prefix);

/** ¿los datos de un APP1 son exif? */
export const isExifApp1 = (data: Buffer): boolean => startsWith(data, EXIF_HEADER);

/** orientación (1..8) del exif de un APP1 (sus datos, tras la longitud); null = sin tag o ilegible. */
export function exifOrientation(app1Data: Buffer): number | null {
  if (!isExifApp1(app1Data)) return null;
  const tiff = app1Data.subarray(EXIF_HEADER.length);
  if (tiff.length < TIFF_HEADER_BYTES) return null;
  const order = tiff.readUInt16BE(0);
  if (order !== TIFF_LITTLE && order !== TIFF_BIG) return null;
  const le = order === TIFF_LITTLE;
  const u16 = (at: number): number => (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number): number => (le ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  if (u16(2) !== TIFF_MAGIC) return null;
  const ifd = u32(TIFF_IFD0_OFFSET_AT);
  if (ifd + IFD_COUNT_BYTES > tiff.length) return null;
  // el recuento lo dice el fichero (hasta 0xFFFF): se acota a las entradas que caben en el segmento, o un APP1 de 18
  // bytes costaría 65535 iteraciones y mil de ellos congelarían el proceso.
  const fitting = Math.floor((tiff.length - ifd - IFD_COUNT_BYTES) / IFD_ENTRY_BYTES);
  const count = Math.min(u16(ifd), fitting);
  const entries = Array.from({ length: count }, (_, i) => ifd + IFD_COUNT_BYTES + i * IFD_ENTRY_BYTES);
  const entry = entries.find((at) => u16(at) === ORIENTATION_TAG && u16(at + IFD_ENTRY_TYPE_AT) === TIFF_TYPE_SHORT && u32(at + IFD_ENTRY_COUNT_AT) >= 1);
  if (entry === undefined) return null;
  const value = u16(entry + IFD_ENTRY_VALUE_AT);
  return value >= EXIF_ORIENTATION_NORMAL && value <= EXIF_ORIENTATION_MAX ? value : null;
}

// orientación del PRIMER APP1 exif (la que aplican los navegadores); solo lee ese segmento: con N APP1 metidos a
// propósito el coste sigue siendo lineal.
function jpegOrientation(bytes: Buffer, pieces: readonly JpegPiece[]): number | null {
  const exif = pieces
    .filter((p) => p.marker === JPEG_MARKER.app1)
    .map((p) => bytes.subarray(p.dataStart, p.end))
    .find(isExifApp1);
  return exif ? exifOrientation(exif) : null;
}

/** segmento APP1 mínimo (big-endian) con SOLO la orientación: lo que se re-inserta al quitar el exif. */
export function orientationApp1(orientation: number): Buffer {
  const tiff = Buffer.alloc(TIFF_HEADER_BYTES + IFD_COUNT_BYTES + IFD_ENTRY_BYTES + IFD_NEXT_BYTES);
  tiff.writeUInt16BE(TIFF_BIG, 0);
  tiff.writeUInt16BE(TIFF_MAGIC, 2);
  tiff.writeUInt32BE(TIFF_HEADER_BYTES, TIFF_IFD0_OFFSET_AT);
  tiff.writeUInt16BE(1, TIFF_HEADER_BYTES);
  const entry = TIFF_HEADER_BYTES + IFD_COUNT_BYTES;
  tiff.writeUInt16BE(ORIENTATION_TAG, entry);
  tiff.writeUInt16BE(TIFF_TYPE_SHORT, entry + IFD_ENTRY_TYPE_AT);
  tiff.writeUInt32BE(1, entry + IFD_ENTRY_COUNT_AT);
  tiff.writeUInt16BE(orientation, entry + IFD_ENTRY_VALUE_AT);
  // el siguiente IFD (0 = ninguno) ya va a cero por el alloc.
  const data = Buffer.concat([EXIF_HEADER, tiff]);
  const head = Buffer.from([MARKER_PREFIX, JPEG_MARKER.app1, 0, 0]);
  head.writeUInt16BE(SEGMENT_LENGTH_BYTES + data.length, MARKER_BYTES);
  return Buffer.concat([head, data]);
}

// --- limpieza ---
const FIRST_SEGMENT_INDEX = 1;
const ICC_HEADER = Buffer.from('ICC_PROFILE\0', 'latin1');
const ADOBE_HEADER = Buffer.from('Adobe', 'latin1');
const JFIF_HEADER = Buffer.from('JFIF\0', 'latin1');
// identificador (5) + versión (2) + unidades (1) + densidad x/y (4) = 12; luego ancho y alto de la miniatura (1 + 1).
const JFIF_THUMB_AT = 12;
const JFIF_BASE_BYTES = 14;
const JFIF_NO_THUMB = Buffer.from([0, 0]);

// el APP0 jfif tal cual si no trae miniatura; si la trae, el mismo sin ella. null = jfif ilegible (no hace falta).
function jfifWithoutThumbnail(raw: Buffer, data: Buffer): Buffer | null {
  if (data.length < JFIF_BASE_BYTES) return null;
  if (data.length === JFIF_BASE_BYTES && data.subarray(JFIF_THUMB_AT).equals(JFIF_NO_THUMB)) return raw;
  const head = Buffer.from([MARKER_PREFIX, JPEG_MARKER.app0, 0, 0]);
  head.writeUInt16BE(SEGMENT_LENGTH_BYTES + JFIF_BASE_BYTES, MARKER_BYTES);
  return Buffer.concat([head, data.subarray(0, JFIF_THUMB_AT), JFIF_NO_THUMB]);
}

// los bytes que se copian de una pieza, o null si se va (ver cabecera).
function keptPiece(bytes: Buffer, p: JpegPiece, index: number): Buffer | null {
  const raw = bytes.subarray(p.start, p.end);
  if (p.marker === null || RENDER_MARKERS.has(p.marker) || isStandalone(p.marker) || isSofMarker(p.marker)) return raw;
  const data = bytes.subarray(p.dataStart, p.end);
  if (p.marker === JPEG_MARKER.app0) return index === FIRST_SEGMENT_INDEX && startsWith(data, JFIF_HEADER) ? jfifWithoutThumbnail(raw, data) : null;
  if (p.marker === JPEG_MARKER.app2) return startsWith(data, ICC_HEADER) ? raw : null;
  if (p.marker === JPEG_MARKER.app14) return startsWith(data, ADOBE_HEADER) ? raw : null;
  return null;
}

function stripJpeg(bytes: Buffer, pieces: readonly JpegPiece[], orientation: number | null): Buffer {
  const kept = pieces.map((p, i) => keptPiece(bytes, p, i));
  const chunks = kept.filter((b): b is Buffer => b !== null);
  if (orientation === null || orientation === EXIF_ORIENTATION_NORMAL) return Buffer.concat(chunks);
  // el exif va justo tras SOI, o tras el APP0 jfif si se quedó (debe ser el primero).
  const at = kept[FIRST_SEGMENT_INDEX] !== null && pieces[FIRST_SEGMENT_INDEX]?.marker === JPEG_MARKER.app0 ? 2 : 1;
  return Buffer.concat([...chunks.slice(0, at), orientationApp1(orientation), ...chunks.slice(at)]);
}

// --- medida: SOFn = precisión (1) + alto (2) + ancho (2) + componentes (1) + 3 por componente ---
const SOF_HEIGHT_AT = 1;
const SOF_WIDTH_AT = 3;
const SOF_COMPONENTS_AT = 5;
const SOF_MIN_BYTES = 6;
const SOF_COMPONENT_BYTES = 3;

/** un frame (un SOFn) con al menos un scan y EOI; las dimensiones que se ven (orientación exif 5..8: cruzadas). */
export function parseJpeg(bytes: Buffer): ParsedImage {
  const pieces = jpegStructure(bytes);
  const sofs = pieces.filter((p) => isSofMarker(p.marker));
  if (sofs.length !== 1) throw malformed(MIME, `${sofs.length} frame headers (SOFn), expected 1`);
  const sof = sofs[0]!;
  if (!pieces.some((p) => p.marker === JPEG_MARKER.sos && p.start > sof.start)) throw malformed(MIME, 'no scan after the frame header');
  const sofBytes = sof.end - sof.dataStart;
  if (sofBytes < SOF_MIN_BYTES || sofBytes < SOF_MIN_BYTES + SOF_COMPONENT_BYTES * bytes[sof.dataStart + SOF_COMPONENTS_AT]!) {
    throw malformed(MIME, 'short frame header');
  }
  const width = bytes.readUInt16BE(sof.dataStart + SOF_WIDTH_AT);
  // alto 0 = lo define después un DNL: no se mide, así que no se admite.
  const height = bytes.readUInt16BE(sof.dataStart + SOF_HEIGHT_AT);
  if (width === 0 || height === 0) throw malformed(MIME, `frame is ${width}×${height}`);
  const orientation = jpegOrientation(bytes, pieces);
  const transposed = orientation !== null && orientation >= EXIF_ORIENTATION_TRANSPOSED_FROM;
  return {
    width: transposed ? height : width,
    height: transposed ? width : height,
    parts: [{ width, height }],
    strip: () => stripJpeg(bytes, pieces, orientation),
  };
}
