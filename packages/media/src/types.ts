import type { ImageMime } from './constants.js';

export interface ImageDimensions {
  width: number;
  height: number;
}

/** una imagen recorrida entera: las dimensiones que se ven y sus bytes sin metadatos (perezosos: tras el tope). */
export interface ParsedImage extends ImageDimensions {
  // cada rectángulo que el decodificador decodifica aparte (los frames de una animación; la imagen, las teselas y el
  // alfa de una rejilla heif): cada uno pasa el mismo tope que la imagen, y entre todos el de frames y el de píxeles.
  parts: readonly ImageDimensions[];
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

export interface BlobStoreOptions {
  root: string;
}

export interface BlobStore {
  /** guarda los bytes y devuelve su sha256; si ya estaban, no escribe nada. */
  put(bytes: Uint8Array): Promise<string>;
  /** los bytes del blob o null si no existe. */
  get(sha256: string): Promise<Buffer | null>;
  has(sha256: string): Promise<boolean>;
  /** true si existía. */
  delete(sha256: string): Promise<boolean>;
  /** todos los sha256 guardados, para que la app barra los que no cita ninguna fila. */
  list(): AsyncIterable<string>;
}
