// png: chunks de la firma a IEND, dimensiones del IHDR y limpieza sin pérdida. se quedan los críticos (IHDR, PLTE,
// IDAT, IEND) y los auxiliares de KEPT_ANCILLARY (color, transparencia, densidad, apng); eXIf, tEXt, iTXt, zTXt, tIME y
// cualquier otro (los privados: exIf, caBX…) fuera, igual que lo de después de IEND. el crc de cada chunk que se queda
// se comprueba (uno roto lo descarta el decodificador; aquí se rechaza), y un crítico desconocido también se rechaza: un
// lector no puede pintarlo.

import { crc32 } from 'node:zlib';
import { IMAGE_MIME } from './constants.js';
import { malformed } from './errors.js';
import type { ParsedImage } from './types.js';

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
    parts: [{ width, height }],
    strip: () => Buffer.concat([bytes.subarray(0, SIGNATURE_BYTES), ...chunks.filter((c) => kept(c.type)).map((c) => bytes.subarray(c.start, c.end))]),
  };
}
