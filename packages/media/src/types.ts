import type { ImageMime } from './constants.js';

export interface ImageDimensions {
  width: number;
  height: number;
}

/** una imagen recorrida entera: las dimensiones que se ven y sus bytes sin metadatos (perezosos: tras el tope). */
export interface ParsedImage extends ImageDimensions {
  strip(): Buffer;
}

/** recorre la estructura de un formato sin decodificarla; lanza MediaError(malformed) si no puede. nunca muta la entrada. */
export type ImageParser = (bytes: Buffer) => ParsedImage;

export interface PrepareImageOptions {
  // los tipos que admite la app; lo demás es type_not_allowed.
  allow: readonly ImageMime[];
  // tope por lado, en píxeles (el de ancho × alto es MEDIA_MAX_PIXELS).
  maxPx: number;
  maxBytes: number;
}

export interface PreparedImage {
  // lo que se guarda: sin metadatos.
  bytes: Buffer;
  // el olfateado, nunca el declarado.
  mime: ImageMime;
  // las que se ven (orientación aplicada).
  width: number;
  height: number;
  // de `bytes`, en hex.
  sha256: string;
}
