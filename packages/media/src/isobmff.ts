// heic, heif y avif (iso-bmff/heif): cajas de primer nivel, dimensiones de las `ispe` del meta y limpieza sin pérdida
// EN SU SITIO. los metadatos son items del meta (Exif con el gps, mime = xmp, uri) cuyos bytes localiza iloc con
// offsets absolutos: quitarlos movería todo lo de detrás. se ponen a cero sus extents (mismos tamaños, mismos offsets,
// ni un byte de imagen tocado). fail closed: una caja de primer nivel fuera de TOP_LEVEL (moov de las secuencias, uuid
// con xmp a la antigua), un iloc/iinf que no se recorre o un item de metadatos que no cae entero en un mdat o el idat
// (ponerlo a cero rompería una caja) se rechazan.
//
// la medida es la caja que cubre todas las `ispe` (la rejilla, sus teselas, miniaturas y auxiliares), con ancho y alto
// cruzados si un `irot` gira 90° o 270°.

import { malformed } from './errors.js';
import type { ImageMime } from './constants.js';
import type { ImageDimensions, ParsedImage } from './types.js';

const BOX_HEADER_BYTES = 8;
const BOX_TYPE_AT = 4;
const LARGE_SIZE_BYTES = 8;
const SIZE_LARGE = 1;
const SIZE_TO_END = 0;
const FULL_BOX_BYTES = 4;
const MAX_BOXES = 65_536;
const BOX = { ftyp: 'ftyp', meta: 'meta', mdat: 'mdat', iinf: 'iinf', infe: 'infe', iloc: 'iloc', idat: 'idat', iprp: 'iprp', ipco: 'ipco', ispe: 'ispe', irot: 'irot' } as const;
const TOP_LEVEL: ReadonlySet<string> = new Set([BOX.ftyp, BOX.meta, BOX.mdat, 'free', 'skip']);
const METADATA_ITEM_TYPES: ReadonlySet<string> = new Set(['Exif', 'mime', 'uri ']);
// ispe (full box): ancho y alto u32.
const ISPE_WIDTH_AT = FULL_BOX_BYTES;
const ISPE_HEIGHT_AT = FULL_BOX_BYTES + 4;
const ISPE_BYTES = FULL_BOX_BYTES + 8;
// irot: el ángulo en los 2 bits bajos (×90°); 1 y 3 cruzan ancho y alto.
const IROT_TRANSPOSED_BIT = 0x01;
// infe v2: item_ID u16, protección u16, item_type; v3: item_ID u32. las versiones 0 y 1 no tienen tipo.
const INFE_MIN_VERSION = 2;
const INFE_V3 = 3;
const INFE_ID_AT = FULL_BOX_BYTES;
const INFE_PROTECTION_BYTES = 2;
const TYPE_BYTES = 4;
// iloc: versiones 0..2; tamaños de campo de 0, 4 u 8 bytes.
const ILOC_MAX_VERSION = 2;
const ILOC_FIELD_SIZES: ReadonlySet<number> = new Set([0, 4, 8]);
const NIBBLE_BITS = 4;
const NIBBLE_MASK = 0x0f;
const U16_BYTES = 2;
const U32_BYTES = 4;
const CONSTRUCTION = { file: 0, idat: 1 } as const;

interface Box {
  type: string;
  dataStart: number;
  end: number;
}

// cajas que cubren entero el tramo [start, end); lanza si una se sale o queda un resto que no es caja.
function isoBoxes(bytes: Buffer, mime: ImageMime, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  // cursor binario: cada caja dice su tamaño (1 = u64 detrás, 0 = hasta el final del tramo).
  while (pos < end) {
    if (boxes.length > MAX_BOXES) throw malformed(mime, `more than ${MAX_BOXES} boxes`);
    if (pos + BOX_HEADER_BYTES > end) throw malformed(mime, `stray bytes at ${pos}`);
    const size32 = bytes.readUInt32BE(pos);
    const type = bytes.toString('latin1', pos + BOX_TYPE_AT, pos + BOX_HEADER_BYTES);
    const header = BOX_HEADER_BYTES + (size32 === SIZE_LARGE ? LARGE_SIZE_BYTES : 0);
    if (pos + header > end) throw malformed(mime, `box ${type} runs past its parent`);
    const size = size32 === SIZE_LARGE ? Number(bytes.readBigUInt64BE(pos + BOX_HEADER_BYTES)) : size32 === SIZE_TO_END ? end - pos : size32;
    if (size < header || pos + size > end) throw malformed(mime, `box ${type} runs past its parent`);
    boxes.push({ type, dataStart: pos + header, end: pos + size });
    pos += size;
  }
  return boxes;
}

// la única caja de un tipo entre sus hermanas (dos serían ambiguas: ¿cuál lee el decodificador?).
function single(boxes: readonly Box[], type: string, mime: ImageMime): Box | undefined {
  const found = boxes.filter((b) => b.type === type);
  if (found.length > 1) throw malformed(mime, `${found.length} ${type} boxes`);
  return found[0];
}

// hijas de una caja; `skip` salta la versión y los flags de una full box.
const childrenOf = (bytes: Buffer, mime: ImageMime, box: Box | undefined, skip = 0): Box[] =>
  box ? isoBoxes(bytes, mime, box.dataStart + skip, box.end) : [];

function dimensions(bytes: Buffer, mime: ImageMime, meta: readonly Box[]): ImageDimensions {
  const props = childrenOf(bytes, mime, single(childrenOf(bytes, mime, single(meta, BOX.iprp, mime)), BOX.ipco, mime));
  const sizes = props
    .filter((p) => p.type === BOX.ispe && p.end - p.dataStart >= ISPE_BYTES)
    .map((p) => ({ width: bytes.readUInt32BE(p.dataStart + ISPE_WIDTH_AT), height: bytes.readUInt32BE(p.dataStart + ISPE_HEIGHT_AT) }))
    .filter((d) => d.width > 0 && d.height > 0);
  if (sizes.length === 0) throw malformed(mime, 'no image spatial extents (ispe)');
  const width = sizes.reduce((w, d) => Math.max(w, d.width), 0);
  const height = sizes.reduce((h, d) => Math.max(h, d.height), 0);
  const transposed = props.some((p) => p.type === BOX.irot && p.end > p.dataStart && (bytes[p.dataStart]! & IROT_TRANSPOSED_BIT) !== 0);
  return transposed ? { width: height, height: width } : { width, height };
}

// ids de los items de metadatos (Exif, xmp, uri) según iinf.
function metadataItemIds(bytes: Buffer, mime: ImageMime, iinf: Box | undefined): Set<number> {
  if (!iinf) return new Set();
  const countBytes = bytes[iinf.dataStart] === 0 ? U16_BYTES : U32_BYTES;
  if (iinf.dataStart + FULL_BOX_BYTES + countBytes > iinf.end) throw malformed(mime, 'short iinf');
  const entries = isoBoxes(bytes, mime, iinf.dataStart + FULL_BOX_BYTES + countBytes, iinf.end).filter((b) => b.type === BOX.infe);
  return new Set(
    entries.flatMap((e) => {
      const version = bytes[e.dataStart]!;
      if (version < INFE_MIN_VERSION) return [];
      const idBytes = version >= INFE_V3 ? U32_BYTES : U16_BYTES;
      const typeAt = e.dataStart + INFE_ID_AT + idBytes + INFE_PROTECTION_BYTES;
      if (typeAt + TYPE_BYTES > e.end) throw malformed(mime, 'short infe');
      const id = bytes.readUIntBE(e.dataStart + INFE_ID_AT, idBytes);
      return METADATA_ITEM_TYPES.has(bytes.toString('latin1', typeAt, typeAt + TYPE_BYTES)) ? [id] : [];
    }),
  );
}

// un campo de iloc de 0, 4 u 8 bytes (0 = ausente, vale 0).
const field = (bytes: Buffer, at: number, size: number): number =>
  size === 0 ? 0 : size === U32_BYTES ? bytes.readUInt32BE(at) : Number(bytes.readBigUInt64BE(at));

// los tramos [inicio, fin) del fichero que ocupan los items de `ids`, según iloc (iso/iec 14496-12 §8.11.3).
// cada tramo debe caer en los datos de un mdat (construcción 0) o del idat (1): ponerlo a cero nunca toca una caja.
function metadataRanges(bytes: Buffer, mime: ImageMime, iloc: Box | undefined, holders: { mdats: readonly Box[]; idat: Box | undefined }, ids: ReadonlySet<number>): [number, number][] {
  if (!iloc || ids.size === 0) return [];
  const version = bytes[iloc.dataStart]!;
  if (version > ILOC_MAX_VERSION) throw malformed(mime, `iloc version ${version}`);
  let p = iloc.dataStart + FULL_BOX_BYTES;
  const idBytes = version < ILOC_MAX_VERSION ? U16_BYTES : U32_BYTES;
  if (p + U16_BYTES + idBytes > iloc.end) throw malformed(mime, 'short iloc');
  const offsetSize = bytes[p]! >> NIBBLE_BITS;
  const lengthSize = bytes[p]! & NIBBLE_MASK;
  const baseOffsetSize = bytes[p + 1]! >> NIBBLE_BITS;
  const indexSize = version > 0 ? bytes[p + 1]! & NIBBLE_MASK : 0;
  if (![offsetSize, lengthSize, baseOffsetSize, indexSize].every((s) => ILOC_FIELD_SIZES.has(s))) throw malformed(mime, 'iloc field sizes');
  p += U16_BYTES;
  const itemCount = bytes.readUIntBE(p, idBytes);
  p += idBytes;
  const methodBytes = version > 0 ? U16_BYTES : 0;
  const extentBytes = indexSize + offsetSize + lengthSize;
  const ranges: [number, number][] = [];
  // cursor binario por items: cada uno consume al menos 6 bytes, así que el recuento que miente acaba en un throw.
  for (let item = 0; item < itemCount; item += 1) {
    if (p + idBytes + methodBytes + U16_BYTES + baseOffsetSize + U16_BYTES > iloc.end) throw malformed(mime, 'iloc runs past its box');
    const id = bytes.readUIntBE(p, idBytes);
    const method = methodBytes ? bytes.readUInt16BE(p + idBytes) & NIBBLE_MASK : CONSTRUCTION.file;
    p += idBytes + methodBytes + U16_BYTES;
    const base = field(bytes, p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = bytes.readUInt16BE(p);
    p += U16_BYTES;
    if (p + extentCount * extentBytes > iloc.end) throw malformed(mime, 'iloc extents run past its box');
    if (ids.has(id)) {
      // los offsets cuentan desde el fichero (y caen en un mdat) o desde los datos del idat.
      const regions = method === CONSTRUCTION.file ? holders.mdats : method === CONSTRUCTION.idat && holders.idat ? [holders.idat] : null;
      if (!regions) throw malformed(mime, `metadata item ${id} uses construction method ${method}`);
      const origin = method === CONSTRUCTION.idat ? holders.idat!.dataStart : 0;
      // longitud 0 = «hasta el final»: en un item de metadatos no se acepta.
      if (lengthSize === 0 && extentCount > 0) throw malformed(mime, `metadata item ${id} has no extent lengths`);
      Array.from({ length: extentCount }, (_, e) => p + e * extentBytes + indexSize).forEach((at) => {
        const from = origin + base + field(bytes, at, offsetSize);
        const to = from + field(bytes, at + offsetSize, lengthSize);
        if (to <= from || !regions.some((r) => from >= r.dataStart && to <= r.end)) throw malformed(mime, `metadata item ${id} points outside its data`);
        ranges.push([from, to]);
      });
    }
    p += extentCount * extentBytes;
  }
  return ranges;
}

/** ftyp primero, un meta con al menos una ispe; la limpieza pone a cero los items de metadatos. */
export function parseIsoBmff(mime: ImageMime): (bytes: Buffer) => ParsedImage {
  return (bytes) => {
    const top = isoBoxes(bytes, mime, 0, bytes.length);
    if (top[0]?.type !== BOX.ftyp) throw malformed(mime, 'no leading ftyp');
    const odd = top.find((b) => !TOP_LEVEL.has(b.type));
    if (odd) throw malformed(mime, `unsupported top-level box ${odd.type}`);
    const meta = single(top, BOX.meta, mime);
    if (!meta) throw malformed(mime, 'no meta box');
    const children = childrenOf(bytes, mime, meta, FULL_BOX_BYTES);
    const { width, height } = dimensions(bytes, mime, children);
    const ids = metadataItemIds(bytes, mime, single(children, BOX.iinf, mime));
    const holders = { mdats: top.filter((b) => b.type === BOX.mdat), idat: single(children, BOX.idat, mime) };
    const ranges = metadataRanges(bytes, mime, single(children, BOX.iloc, mime), holders, ids);
    return {
      width,
      height,
      strip: () => ranges.reduce((out, [from, to]) => out.fill(0, from, to), Buffer.from(bytes)),
    };
  };
}
