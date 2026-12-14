// gif: bloques (extensiones, frames y trailer) tras la cabecera y su tabla global, dimensiones y limpieza sin pérdida.
// se quedan el control gráfico (GCE: tiempos y transparencia), el texto plano (es contenido que se pinta) y la
// extensión de aplicación del bucle; comentarios, xmp y cualquier otra extensión fuera, igual que lo de tras el trailer.
// la medida es la pantalla lógica; un frame que se sale de ella se rechaza (chromium lo decodificaría entero), y cada
// uno va en `parts` para el tope de frames y de píxeles de la animación.

import { IMAGE_MIME } from './constants.js';
import { malformed } from './errors.js';
import type { ParsedImage } from './types.js';

const MIME = IMAGE_MIME.gif;
const HEADER_BYTES = 6;
const LSD_BYTES = 7;
const LSD_WIDTH_AT = 6;
const LSD_HEIGHT_AT = 8;
const PACKED_AT = HEADER_BYTES + 4;
const COLOR_TABLE_FLAG = 0x80;
const COLOR_TABLE_SIZE_MASK = 0x07;
const RGB_BYTES = 3;
const EXTENSION = 0x21;
const IMAGE = 0x2c;
const TRAILER = 0x3b;
const IMAGE_DESCRIPTOR_BYTES = 10;
const IMAGE_PACKED_AT = 9;
const LZW_MIN_BYTES = 1;
const EXTENSION_LABEL_AT = 1;
const EXTENSION_DATA_AT = 2;
// posición del frame en el image descriptor (u16 little-endian tras el separador 0x2C).
const FRAME_LEFT_AT = 1;
const FRAME_TOP_AT = 3;
const FRAME_WIDTH_AT = 5;
const FRAME_HEIGHT_AT = 7;
const LABEL = { graphicControl: 0xf9, plainText: 0x01, application: 0xff } as const;
const KEPT_LABELS: ReadonlySet<number> = new Set([LABEL.graphicControl, LABEL.plainText]);
// el identificador de la extensión de aplicación (8 + 3 de autenticación) va tras 0x21 0xFF 0x0B.
const APP_ID_AT = 3;
const LOOP_APP_IDS: ReadonlySet<string> = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);
const APP_ID_BYTES = 11;
// tope de bloques: dos por frame (GCE + imagen) dan para 32k frames.
const MAX_BLOCKS = 65_536;

export const GIF_BLOCK = { extension: 'extension', image: 'image', trailer: 'trailer' } as const;
export type GifBlockKind = (typeof GIF_BLOCK)[keyof typeof GIF_BLOCK];

export interface GifBlock {
  kind: GifBlockKind;
  start: number;
  end: number;
  // etiqueta de una extensión (0xFE comentario, 0xFF aplicación…); null en frames y trailer.
  label: number | null;
}

export interface GifStructure {
  // fin de cabecera + pantalla lógica + tabla global: lo que se copia tal cual.
  headerEnd: number;
  blocks: GifBlock[];
}

const colorTableBytes = (packed: number): number => (packed & COLOR_TABLE_FLAG ? RGB_BYTES * 2 ** ((packed & COLOR_TABLE_SIZE_MASK) + 1) : 0);

// fin de una secuencia de sub-bloques (tamaño + datos, hasta un tamaño 0); null = se sale del fichero.
function subBlocksEnd(bytes: Buffer, from: number): number | null {
  let pos = from;
  while (pos < bytes.length && bytes[pos] !== 0) pos += bytes[pos]! + 1;
  return pos < bytes.length ? pos + 1 : null;
}

/** bloques de un gif hasta el trailer, incluido; lanza malformed si un bloque no se lee o no hay trailer. */
export function gifStructure(bytes: Buffer): GifStructure {
  const lsdEnd = HEADER_BYTES + LSD_BYTES;
  if (bytes.length < lsdEnd) throw malformed(MIME, 'truncated header');
  const headerEnd = lsdEnd + colorTableBytes(bytes[PACKED_AT]!);
  const blocks: GifBlock[] = [];
  let pos = headerEnd;
  // cursor binario por bloques, con salida en el trailer.
  while (pos < bytes.length) {
    if (blocks.length > MAX_BLOCKS) throw malformed(MIME, `more than ${MAX_BLOCKS} blocks`);
    const introducer = bytes[pos]!;
    if (introducer === TRAILER) {
      blocks.push({ kind: GIF_BLOCK.trailer, start: pos, end: pos + 1, label: null });
      return { headerEnd, blocks };
    }
    if (introducer === EXTENSION && pos + EXTENSION_DATA_AT <= bytes.length) {
      const end = subBlocksEnd(bytes, pos + EXTENSION_DATA_AT);
      if (end === null) throw malformed(MIME, `extension at ${pos} runs past the end of the file`);
      blocks.push({ kind: GIF_BLOCK.extension, start: pos, end, label: bytes[pos + EXTENSION_LABEL_AT]! });
      pos = end;
      continue;
    }
    if (introducer === IMAGE && pos + IMAGE_DESCRIPTOR_BYTES <= bytes.length) {
      const dataAt = pos + IMAGE_DESCRIPTOR_BYTES + colorTableBytes(bytes[pos + IMAGE_PACKED_AT]!) + LZW_MIN_BYTES;
      const end = dataAt <= bytes.length ? subBlocksEnd(bytes, dataAt) : null;
      if (end === null) throw malformed(MIME, `frame at ${pos} runs past the end of the file`);
      blocks.push({ kind: GIF_BLOCK.image, start: pos, end, label: null });
      pos = end;
      continue;
    }
    throw malformed(MIME, `unknown block 0x${introducer.toString(16)} at ${pos}`);
  }
  throw malformed(MIME, 'truncated: no trailer');
}

const keptBlock = (bytes: Buffer, b: GifBlock): boolean =>
  b.kind !== GIF_BLOCK.extension ||
  KEPT_LABELS.has(b.label!) ||
  (b.label === LABEL.application && LOOP_APP_IDS.has(bytes.toString('latin1', b.start + APP_ID_AT, b.start + APP_ID_AT + APP_ID_BYTES)));

/** al menos un frame y el trailer; la pantalla lógica, con cada frame dentro. */
export function parseGif(bytes: Buffer): ParsedImage {
  const { headerEnd, blocks } = gifStructure(bytes);
  const width = bytes.readUInt16LE(LSD_WIDTH_AT);
  const height = bytes.readUInt16LE(LSD_HEIGHT_AT);
  if (width === 0 || height === 0) throw malformed(MIME, `screen is ${width}×${height}`);
  const frames = blocks
    .filter((b) => b.kind === GIF_BLOCK.image)
    .map((b) => {
      const left = bytes.readUInt16LE(b.start + FRAME_LEFT_AT);
      const top = bytes.readUInt16LE(b.start + FRAME_TOP_AT);
      const frame = { width: bytes.readUInt16LE(b.start + FRAME_WIDTH_AT), height: bytes.readUInt16LE(b.start + FRAME_HEIGHT_AT) };
      if (left + frame.width > width || top + frame.height > height) throw malformed(MIME, `frame at ${b.start} falls outside the ${width}×${height} screen`);
      return frame;
    });
  if (frames.length === 0) throw malformed(MIME, 'no frames');
  return {
    width,
    height,
    parts: frames,
    strip: () => Buffer.concat([bytes.subarray(0, headerEnd), ...blocks.filter((b) => keptBlock(bytes, b)).map((b) => bytes.subarray(b.start, b.end))]),
  };
}
