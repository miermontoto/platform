// webp: chunks dentro del RIFF, dimensiones (VP8, VP8L o el lienzo del VP8X) y limpieza sin pérdida. se quedan los
// chunks que pinta un decodificador (KEPT: bitstream, alfa, animación y el perfil icc); EXIF, `XMP ` y cualquier otro
// fuera, con el tamaño RIFF rehecho y los bits exif/xmp del VP8X apagados. lo que va tras el RIFF no se copia.

import { IMAGE_MIME } from './constants.js';
import { malformed } from './errors.js';
import type { ImageDimensions, ParsedImage } from './types.js';

const MIME = IMAGE_MIME.webp;
const RIFF_HEADER_BYTES = 12;
const RIFF_SIZE_AT = 4;
const RIFF_SIZE_BASE = 8;
const CHUNK_HEADER_BYTES = 8;
const CHUNK_SIZE_AT = 4;
const FOURCC_BYTES = 4;
const CHUNK = { vp8: 'VP8 ', vp8l: 'VP8L', vp8x: 'VP8X', alph: 'ALPH', anim: 'ANIM', anmf: 'ANMF', iccp: 'ICCP' } as const;
const KEPT: ReadonlySet<string> = new Set(Object.values(CHUNK));
// tope de chunks: un webp real tiene unos pocos (más un ANMF por frame).
const MAX_CHUNKS = 65_536;

// bits del primer byte del VP8X: ·|·|ICC|alpha|EXIF|XMP|anim|·
const VP8X_EXIF_FLAG = 0x08;
const VP8X_XMP_FLAG = 0x04;
const VP8X_ANIMATION_FLAG = 0x02;
const VP8X_BYTES = 10;
const VP8X_WIDTH_AT = 4;
const VP8X_HEIGHT_AT = 7;
const U24_BYTES = 3;
// VP8 (lossy): frame tag (3, bit 0 = 0 en un keyframe) + start code (3) + ancho y alto (14 bits + 2 de escala).
const VP8_START_CODE = Buffer.from([0x9d, 0x01, 0x2a]);
const VP8_START_CODE_AT = 3;
const VP8_WIDTH_AT = 6;
const VP8_HEIGHT_AT = 8;
const VP8_BYTES = 10;
const VP8_INTERFRAME_BIT = 0x01;
const VP8_SIZE_MASK = 0x3fff;
// VP8L (lossless): firma 0x2f + ancho-1 (14) + alto-1 (14) + alfa (1) + versión (3, siempre 0).
const VP8L_SIGNATURE = 0x2f;
const VP8L_BITS_AT = 1;
const VP8L_BYTES = 5;
const VP8L_SIZE_BITS = 14;
const VP8L_VERSION_SHIFT = 29;
// ANMF: x/2, y/2, ancho-1, alto-1 (u24 cada uno) + duración (3) + flags (1), y luego los datos del frame.
const ANMF_X_AT = 0;
const ANMF_Y_AT = 3;
const ANMF_WIDTH_AT = 6;
const ANMF_HEIGHT_AT = 9;
const ANMF_HEADER_BYTES = 16;
const ANMF_OFFSET_SCALE = 2;

export interface WebpChunk {
  fourcc: string;
  start: number;
  dataStart: number;
  // con el byte de relleno a par.
  end: number;
  size: number;
}

/** chunks de un webp dentro de su RIFF; lanza malformed si el RIFF o un chunk se salen del fichero. */
export function webpChunks(bytes: Buffer): WebpChunk[] {
  if (bytes.length < RIFF_HEADER_BYTES) throw malformed(MIME, 'truncated RIFF header');
  const riffEnd = RIFF_SIZE_BASE + bytes.readUInt32LE(RIFF_SIZE_AT);
  if (riffEnd > bytes.length) throw malformed(MIME, 'truncated: the RIFF runs past the end of the file');
  const chunks: WebpChunk[] = [];
  let pos = RIFF_HEADER_BYTES;
  // cursor binario: cada chunk dice su tamaño (con relleno a par).
  while (pos < riffEnd) {
    if (chunks.length > MAX_CHUNKS) throw malformed(MIME, `more than ${MAX_CHUNKS} chunks`);
    if (pos + CHUNK_HEADER_BYTES > riffEnd) throw malformed(MIME, `stray bytes at ${pos}`);
    const fourcc = bytes.toString('latin1', pos, pos + FOURCC_BYTES);
    const size = bytes.readUInt32LE(pos + CHUNK_SIZE_AT);
    const dataStart = pos + CHUNK_HEADER_BYTES;
    const end = dataStart + size + (size % 2);
    if (end > riffEnd) throw malformed(MIME, `chunk ${fourcc.trim()} runs past the end of the RIFF`);
    chunks.push({ fourcc, start: pos, dataStart, end, size });
    pos = end;
  }
  if (chunks.length === 0) throw malformed(MIME, 'no chunks');
  return chunks;
}

const u24 = (bytes: Buffer, at: number): number => bytes.readUIntLE(at, U24_BYTES);

// ancho y alto del bitstream de un chunk VP8 o VP8L.
function bitstreamDimensions(bytes: Buffer, c: WebpChunk): ImageDimensions {
  const d = c.dataStart;
  if (c.fourcc === CHUNK.vp8) {
    if (c.size < VP8_BYTES || bytes[d]! & VP8_INTERFRAME_BIT || !bytes.subarray(d + VP8_START_CODE_AT, d + VP8_START_CODE_AT + VP8_START_CODE.length).equals(VP8_START_CODE)) {
      throw malformed(MIME, 'bad VP8 frame header');
    }
    return { width: bytes.readUInt16LE(d + VP8_WIDTH_AT) & VP8_SIZE_MASK, height: bytes.readUInt16LE(d + VP8_HEIGHT_AT) & VP8_SIZE_MASK };
  }
  if (c.size < VP8L_BYTES || bytes[d] !== VP8L_SIGNATURE) throw malformed(MIME, 'bad VP8L header');
  const bits = bytes.readUInt32LE(d + VP8L_BITS_AT);
  if (bits >>> VP8L_VERSION_SHIFT !== 0) throw malformed(MIME, 'unknown VP8L version');
  return { width: (bits & VP8_SIZE_MASK) + 1, height: ((bits >>> VP8L_SIZE_BITS) & VP8_SIZE_MASK) + 1 };
}

// la caja que cubre el lienzo del VP8X, su bitstream (imagen fija) y cada frame (animada): el decodificador debería
// rechazar lo que se sale del lienzo, pero el tope mira la caja entera.
function extendedDimensions(bytes: Buffer, chunks: readonly WebpChunk[], vp8x: WebpChunk): ImageDimensions {
  if (vp8x.size < VP8X_BYTES) throw malformed(MIME, 'short VP8X');
  const d = vp8x.dataStart;
  const canvas = { width: u24(bytes, d + VP8X_WIDTH_AT) + 1, height: u24(bytes, d + VP8X_HEIGHT_AT) + 1 };
  const animated = (bytes[d]! & VP8X_ANIMATION_FLAG) !== 0;
  const parts = animated
    ? chunks.filter((c) => c.fourcc === CHUNK.anmf).map((c) => {
        if (c.size < ANMF_HEADER_BYTES) throw malformed(MIME, 'short ANMF');
        const f = c.dataStart;
        return {
          width: u24(bytes, f + ANMF_X_AT) * ANMF_OFFSET_SCALE + u24(bytes, f + ANMF_WIDTH_AT) + 1,
          height: u24(bytes, f + ANMF_Y_AT) * ANMF_OFFSET_SCALE + u24(bytes, f + ANMF_HEIGHT_AT) + 1,
        };
      })
    : chunks.filter((c) => c.fourcc === CHUNK.vp8 || c.fourcc === CHUNK.vp8l).map((c) => bitstreamDimensions(bytes, c));
  if (parts.length === 0) throw malformed(MIME, animated ? 'animation without frames' : 'VP8X without a bitstream');
  return parts.reduce((box, p) => ({ width: Math.max(box.width, p.width), height: Math.max(box.height, p.height) }), canvas);
}

/** webp simple (VP8 o VP8L primero) o extendido (VP8X primero). */
export function parseWebp(bytes: Buffer): ParsedImage {
  const chunks = webpChunks(bytes);
  const first = chunks[0]!;
  if (first.fourcc !== CHUNK.vp8 && first.fourcc !== CHUNK.vp8l && first.fourcc !== CHUNK.vp8x) throw malformed(MIME, `first chunk is ${first.fourcc.trim()}`);
  const { width, height } = first.fourcc === CHUNK.vp8x ? extendedDimensions(bytes, chunks, first) : bitstreamDimensions(bytes, first);
  if (width === 0 || height === 0) throw malformed(MIME, `bitstream is ${width}×${height}`);
  return { width, height, parts: [{ width, height }], strip: () => stripWebp(bytes, chunks) };
}

function stripWebp(bytes: Buffer, chunks: readonly WebpChunk[]): Buffer {
  const kept = chunks
    .filter((c) => KEPT.has(c.fourcc))
    .map((c) => {
      const raw = bytes.subarray(c.start, c.end);
      if (c.fourcc !== CHUNK.vp8x) return raw;
      // copia: nunca se muta la entrada.
      const fixed = Buffer.from(raw);
      fixed[CHUNK_HEADER_BYTES] = fixed[CHUNK_HEADER_BYTES]! & ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG);
      return fixed;
    });
  const body = Buffer.concat(kept);
  const header = Buffer.from(bytes.subarray(0, RIFF_HEADER_BYTES));
  header.writeUInt32LE(RIFF_HEADER_BYTES - RIFF_SIZE_BASE + body.length, RIFF_SIZE_AT);
  return Buffer.concat([header, body]);
}
