// barrel de @platform/media: prepareImage (subida → bytes sin metadatos, tipo real, dimensiones y sha256) y el almacén
// de blobs por contenido.
export { prepareImage } from './prepare-image.js';
export { sniffImage } from './sniff.js';
export { createBlobStore } from './blob-store.js';
export { MediaError } from './errors.js';
export { IMAGE_MIME, MEDIA_ERROR, MEDIA_MAX_ANIMATION_PIXELS, MEDIA_MAX_FRAMES, MEDIA_MAX_PIXELS, SHA256_HEX_RE, type ImageMime, type MediaErrorCode } from './constants.js';
export type { BlobStore, BlobStoreOptions, PreparedImage, PrepareImageOptions } from './types.js';
