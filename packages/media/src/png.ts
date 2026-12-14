// png: chunks de la firma a IEND, dimensiones del IHDR y limpieza sin pérdida. se quedan los críticos (IHDR, PLTE,
// IDAT, IEND) y los auxiliares de KEPT_ANCILLARY (color, transparencia, densidad, apng); eXIf, tEXt, iTXt, zTXt, tIME y
// cualquier otro (los privados: exIf, caBX…) fuera, igual que lo de después de IEND. el crc de cada chunk que se queda
// se comprueba (uno roto lo descarta el decodificador; aquí se rechaza), y un crítico desconocido también se rechaza: un
// lector no puede pintarlo. en un apng cada fcTL es un frame que debe caber en el IHDR, y acTL cuenta exactamente los
// fcTL; los frames van en `parts` para el tope de frames y de píxeles de la animación.

import { crc32 } from 'node:zlib';
import { IMAGE_MIME } from './constants.js';
import { malformed } from './errors.js';
import type { ImageDimensions, ParsedImage } from './types.js';

const MIME = IMAGE_MIME.png;
const SIGNATURE_BYTES = 8;
const LENGTH_BYTES = 4;
const TYPE_BYTES = 4;
const CRC_BYTES = 4;
const CHUNK_OVERHEAD = LENGTH_BYTES + TYPE_BYTES + CRC_BYTES;
// la spec limita longitudes, ancho y alto a 2^31 - 1.
const PNG_U31_MAX = 0x7fff_ffff;
const TYPE_RE = /^[A-Za-z]{4}$/;
const CRITICAL_RE = /^[A-Z]/;
const CHUNK = { ihdr: 'IHDR', plte: 'PLTE', idat: 'IDAT', iend: 'IEND' } as const;
const CRITICAL: ReadonlySet<string> = new Set(Object.values(CHUNK));
const KEPT_ANCILLARY: ReadonlySet<string> = new Set([
  'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'mDCV', 'cLLI', 'sBIT', 'pHYs', 'bKGD', 'hIST', 'sPLT', 'acTL', 'fcTL', 'fdAT',
]);
const IHDR_BYTES = 13;
const IHDR_WIDTH_AT = 0;
const IHDR_HEIGHT_AT = 4;
const ANIMATION = { control: 'acTL', frame: 'fcTL', data: 'fdAT' } as const;
// acTL: num_frames u32 + num_plays u32. fcTL: secuencia, ancho, alto, x, y (u32), retardo (2 × u16), dispose y blend.
const ACTL_BYTES = 8;
const FCTL_BYTES = 26;
const FCTL_WIDTH_AT = 4;
const FCTL_HEIGHT_AT = 8;
const FCTL_X_AT = 12;
const FCTL_Y_AT = 16;
// tope de chunks: un png real tiene decenas (cientos de IDAT como mucho).
const MAX_CHUNKS = 65_536;

export interface PngChunk {
  type: string;
  start: number;
  // inicio de los datos (tras longitud y tipo).
  dataStart: number;
  end: number;
}

const kept = (type: string): boolean => CRITICAL.has(type) || KEPT_ANCILLARY.has(type);
const dataBytes = (c: PngChunk): number => c.end - c.dataStart - CRC_BYTES;

// los frames de un apng (el IHDR solo si no lo es): cada fcTL cabe en el lienzo, y el que va antes del primer IDAT (la
// imagen por defecto como primer frame) lo llena entero.
function animationFrames(bytes: Buffer, chunks: readonly PngChunk[], canvas: ImageDimensions): ImageDimensions[] {
  const controls = chunks.filter((c) => c.type === ANIMATION.control);
  const frames = chunks.filter((c) => c.type === ANIMATION.frame);
  if (controls.length === 0) {
    if (frames.length > 0 || chunks.some((c) => c.type === ANIMATION.data)) throw malformed(MIME, 'fcTL or fdAT without acTL');
    return [canvas];
  }
  if (controls.length > 1 || dataBytes(controls[0]!) !== ACTL_BYTES) throw malformed(MIME, `${controls.length} acTL, or one that is not ${ACTL_BYTES} bytes`);
  const declared = bytes.readUInt32BE(controls[0]!.dataStart);
  if (declared === 0 || declared !== frames.length) throw malformed(MIME, `acTL declares ${declared} frames and there are ${frames.length} fcTL`);
  const firstData = chunks.findIndex((c) => c.type === CHUNK.idat);
  const defaultIsFrame = chunks.findIndex((c) => c.type === ANIMATION.frame) < firstData;
  const rects = frames.map((c) => {
    if (dataBytes(c) !== FCTL_BYTES) throw malformed(MIME, `fcTL at ${c.start} is not ${FCTL_BYTES} bytes`);
    const d = c.dataStart;
    const rect = {
      x: bytes.readUInt32BE(d + FCTL_X_AT),
      y: bytes.readUInt32BE(d + FCTL_Y_AT),
      width: bytes.readUInt32BE(d + FCTL_WIDTH_AT),
      height: bytes.readUInt32BE(d + FCTL_HEIGHT_AT),
    };
    if (rect.width === 0 || rect.height === 0 || rect.x + rect.width > canvas.width || rect.y + rect.height > canvas.height) {
      throw malformed(MIME, `fcTL at ${c.start} (${rect.width}×${rect.height} at ${rect.x},${rect.y}) does not fit the ${canvas.width}×${canvas.height} IHDR`);
    }
    return rect;
  });
  const first = rects[0]!;
  if (defaultIsFrame && (first.x !== 0 || first.y !== 0 || first.width !== canvas.width || first.height !== canvas.height)) {
    throw malformed(MIME, 'the default image is the first frame but its fcTL does not fill the IHDR');
  }
  const sizes = rects.map(({ width, height }) => ({ width, height }));
  return defaultIsFrame ? sizes : [canvas, ...sizes];
}

/** chunks de un png de la firma a IEND (lo de después no se devuelve); lanza malformed si no se recorre entero. */
export function pngChunks(bytes: Buffer): PngChunk[] {
  const chunks: PngChunk[] = [];
  let pos = SIGNATURE_BYTES;
  // cursor binario con salida en IEND.
  while (chunks.at(-1)?.type !== CHUNK.iend) {
    if (chunks.length > MAX_CHUNKS) throw malformed(MIME, `more than ${MAX_CHUNKS} chunks`);
    if (pos + CHUNK_OVERHEAD > bytes.length) throw malformed(MIME, 'truncated: no IEND');
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString('latin1', pos + LENGTH_BYTES, pos + LENGTH_BYTES + TYPE_BYTES);
    const dataStart = pos + LENGTH_BYTES + TYPE_BYTES;
    const end = dataStart + length + CRC_BYTES;
    if (!TYPE_RE.test(type)) throw malformed(MIME, `bad chunk type at ${pos}`);
    if (length > PNG_U31_MAX || end > bytes.length) throw malformed(MIME, `chunk ${type} runs past the end of the file`);
    if (CRITICAL_RE.test(type) && !CRITICAL.has(type)) throw malformed(MIME, `unknown critical chunk ${type}`);
    if (kept(type) && crc32(bytes.subarray(pos + LENGTH_BYTES, end - CRC_BYTES)) !== bytes.readUInt32BE(end - CRC_BYTES)) {
      throw malformed(MIME, `chunk ${type} fails its crc`);
    }
    chunks.push({ type, start: pos, dataStart, end });
    pos = end;
  }
  return chunks;
}

/** IHDR primero, al menos un IDAT e IEND; ancho y alto del IHDR. */
export function parsePng(bytes: Buffer): ParsedImage {
  const chunks = pngChunks(bytes);
  const ihdr = chunks[0]!;
  if (ihdr.type !== CHUNK.ihdr || ihdr.end - ihdr.dataStart - CRC_BYTES !== IHDR_BYTES) throw malformed(MIME, 'IHDR is not the first chunk');
  if (!chunks.some((c) => c.type === CHUNK.idat)) throw malformed(MIME, 'no IDAT');
  const width = bytes.readUInt32BE(ihdr.dataStart + IHDR_WIDTH_AT);
  const height = bytes.readUInt32BE(ihdr.dataStart + IHDR_HEIGHT_AT);
  if (width === 0 || height === 0 || width > PNG_U31_MAX || height > PNG_U31_MAX) throw malformed(MIME, `IHDR says ${width}×${height}`);
  return {
    width,
    height,
    parts: animationFrames(bytes, chunks, { width, height }),
    strip: () => Buffer.concat([bytes.subarray(0, SIGNATURE_BYTES), ...chunks.filter((c) => kept(c.type)).map((c) => bytes.subarray(c.start, c.end))]),
  };
}
