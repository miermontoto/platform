// heic, heif y avif (iso-bmff/heif): cajas de primer nivel, dimensiones de las `ispe` del meta y limpieza sin pérdida
// EN SU SITIO: los bytes de cada item los localiza iloc con offsets absolutos, así que quitar uno movería todo lo de
// detrás. se quedan el item primario (pitm), lo que alcanza por `dimg` (las teselas de una rejilla) y su alfa (un
// `auxl` hacia el primario con el urn de alfa en su auxC: sin él no se pinta la transparencia). los datos de cualquier
// otro item (Exif con el gps, xmp, la miniatura `thmb` que puede ser del original sin recortar, mapas de profundidad o
// de ganancia hdr, mattes) se ponen a cero en su sitio: mismos tamaños, mismos offsets.
// fail closed (malformed): sin primario; un iloc, iref o ipma que no se recorre; un item que se queda sin datos que
// localizar; un item que no cae entero en un mdat o el idat; uno que se va y comparte bytes con uno que se queda
// (ponerlo a cero rompería el otro); una caja de primer nivel fuera de TOP_LEVEL (moov de las secuencias, uuid con xmp).
//
// la medida es la del primario: la salida de su `grid` (sus teselas, todas con la misma ispe, en filas × columnas que
// la cubren) o la ispe de un item codificado (CODED_TYPES), con ancho y alto cruzados si su `irot` gira 90° o 270°.
// cada tesela y el alfa van además en `parts`, para que prepareImage les aplique el mismo tope. un derivado que no se
// sabe medir (iovl, iden, tmap…) o una ispe corta: malformed.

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
const BOX = {
  ftyp: 'ftyp',
  meta: 'meta',
  mdat: 'mdat',
  pitm: 'pitm',
  iinf: 'iinf',
  infe: 'infe',
  iloc: 'iloc',
  iref: 'iref',
  idat: 'idat',
  iprp: 'iprp',
  ipco: 'ipco',
  ipma: 'ipma',
  ispe: 'ispe',
  irot: 'irot',
  auxC: 'auxC',
} as const;
const TOP_LEVEL: ReadonlySet<string> = new Set([BOX.ftyp, BOX.meta, BOX.mdat, 'free', 'skip']);
const REF = { derived: 'dimg', auxiliary: 'auxl' } as const;
// el auxC de un alfa (heif y la variante de hevc): esos auxiliares se quedan.
const ALPHA_URNS: ReadonlySet<string> = new Set(['urn:mpeg:mpegB:cicp:systems:auxiliary:alpha', 'urn:mpeg:hevc:2015:auxid:1']);
// imágenes codificadas, que se miden por su ispe; de los derivados solo se sabe medir `grid`.
const CODED_TYPES: ReadonlySet<string> = new Set(['av01', 'hvc1', 'avc1', 'vvc1', 'jpeg', 'j2k1', 'unci']);
const GRID_TYPE = 'grid';
// datos de un grid: versión (0), flags (bit 0: campos de 32 bits), filas-1, columnas-1, ancho y alto de salida.
const GRID_VERSION = 0;
const GRID_WIDE_FLAG = 0x01;
const GRID_FLAGS_AT = 1;
const GRID_ROWS_AT = 2;
const GRID_COLUMNS_AT = 3;
const GRID_SIZE_AT = 4;
// ispe (full box): ancho y alto u32.
const ISPE_WIDTH_AT = FULL_BOX_BYTES;
const ISPE_HEIGHT_AT = FULL_BOX_BYTES + 4;
const ISPE_BYTES = FULL_BOX_BYTES + 8;
// irot: el ángulo en los 2 bits bajos (×90°); 1 y 3 cruzan ancho y alto.
const IROT_TRANSPOSED_BIT = 0x01;
// infe v2: item_ID u16, protección u16, item_type; v3: item_ID u32. las versiones 0 y 1 no tienen tipo.
const INFE_MIN_VERSION = 2;
const INFE_V3 = 3;
const INFE_PROTECTION_BYTES = 2;
const TYPE_BYTES = 4;
// iloc: versiones 0..2; tamaños de campo de 0, 4 u 8 bytes.
const ILOC_MAX_VERSION = 2;
const ILOC_FIELD_SIZES: ReadonlySet<number> = new Set([0, 4, 8]);
const NIBBLE_BITS = 4;
const NIBBLE_MASK = 0x0f;
// ipma: el bit bajo de los flags pide índices de 15 bits (u16) en vez de 7 (u8); el alto de cada índice es «esencial».
const IPMA_MAX_VERSION = 1;
const IPMA_WIDE_FLAG = 0x01;
const IPMA_WIDE_INDEX_MASK = 0x7fff;
const IPMA_INDEX_MASK = 0x7f;
const U8_BYTES = 1;
const U16_BYTES = 2;
const U32_BYTES = 4;
const CONSTRUCTION = { file: 0, idat: 1 } as const;
// tope de extents entre todos los items: un heif real tiene uno por item (cientos de teselas como mucho).
const MAX_EXTENTS = 65_536;

interface Box {
  type: string;
  dataStart: number;
  end: number;
}

type Range = readonly [from: number, to: number];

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

// el payload de una full box, tras versión y flags; lanza si no le caben `min` bytes.
function fullBoxPayload(box: Box, mime: ImageMime, min: number): number {
  if (box.end - box.dataStart < FULL_BOX_BYTES + min) throw malformed(mime, `short ${box.type}`);
  return box.dataStart + FULL_BOX_BYTES;
}

// el tipo de cada item según iinf (null = infe v0/v1, sin tipo).
function itemTypes(bytes: Buffer, mime: ImageMime, iinf: Box | undefined): Map<number, string | null> {
  const types = new Map<number, string | null>();
  if (!iinf) return types;
  const countBytes = bytes[iinf.dataStart] === 0 ? U16_BYTES : U32_BYTES;
  isoBoxes(bytes, mime, fullBoxPayload(iinf, mime, countBytes) + countBytes, iinf.end)
    .filter((b) => b.type === BOX.infe)
    .forEach((e) => {
      const version = bytes[e.dataStart] ?? 0;
      const idBytes = version >= INFE_V3 ? U32_BYTES : U16_BYTES;
      const at = fullBoxPayload(e, mime, version >= INFE_MIN_VERSION ? idBytes + INFE_PROTECTION_BYTES + TYPE_BYTES : U16_BYTES);
      const id = bytes.readUIntBE(at, idBytes);
      if (types.has(id)) throw malformed(mime, `item ${id} listed twice in iinf`);
      const typeAt = at + idBytes + INFE_PROTECTION_BYTES;
      types.set(id, version >= INFE_MIN_VERSION ? bytes.toString('latin1', typeAt, typeAt + TYPE_BYTES) : null);
    });
  return types;
}

// el id del item primario (pitm v0: u16; v1: u32).
function primaryItem(bytes: Buffer, mime: ImageMime, pitm: Box | undefined): number {
  if (!pitm) throw malformed(mime, 'no primary item (pitm)');
  const idBytes = bytes[pitm.dataStart] === 0 ? U16_BYTES : U32_BYTES;
  return bytes.readUIntBE(fullBoxPayload(pitm, mime, idBytes), idBytes);
}

interface References {
  // derivado → sus entradas, en orden (las teselas de una rejilla).
  derived: Map<number, number[]>;
  auxiliary: { from: number; to: number[] }[];
}

// iref (v0: ids u16; v1: u32): cada hija es un tipo de referencia con from, recuento y los to, y nada más.
function itemReferences(bytes: Buffer, mime: ImageMime, iref: Box | undefined): References {
  const refs: References = { derived: new Map(), auxiliary: [] };
  if (!iref) return refs;
  const version = bytes[iref.dataStart];
  if (version !== 0 && version !== 1) throw malformed(mime, `iref version ${version}`);
  const idBytes = version === 0 ? U16_BYTES : U32_BYTES;
  childrenOf(bytes, mime, iref, FULL_BOX_BYTES).forEach((r) => {
    if (r.end - r.dataStart < idBytes + U16_BYTES) throw malformed(mime, `short ${r.type} reference`);
    const from = bytes.readUIntBE(r.dataStart, idBytes);
    const count = bytes.readUInt16BE(r.dataStart + idBytes);
    const first = r.dataStart + idBytes + U16_BYTES;
    if (r.end - first !== count * idBytes) throw malformed(mime, `${r.type} reference of item ${from} does not match its count`);
    const to = Array.from({ length: count }, (_, i) => bytes.readUIntBE(first + i * idBytes, idBytes));
    if (r.type === REF.derived) {
      if (refs.derived.has(from)) throw malformed(mime, `item ${from} has two dimg references`);
      refs.derived.set(from, to);
    }
    if (r.type === REF.auxiliary) refs.auxiliary.push({ from, to });
  });
  return refs;
}

// propiedades de cada item: ipma da índices (desde 1; 0 = ninguna) a las cajas del ipco.
function itemProperties(bytes: Buffer, mime: ImageMime, props: readonly Box[], ipma: Box | undefined): Map<number, Box[]> {
  const byItem = new Map<number, Box[]>();
  if (!ipma) return byItem;
  const version = bytes[ipma.dataStart]!;
  if (version > IPMA_MAX_VERSION) throw malformed(mime, `ipma version ${version}`);
  const wide = (bytes[ipma.dataStart + FULL_BOX_BYTES - 1]! & IPMA_WIDE_FLAG) !== 0;
  const idBytes = version === 0 ? U16_BYTES : U32_BYTES;
  const indexBytes = wide ? U16_BYTES : U8_BYTES;
  let p = fullBoxPayload(ipma, mime, U32_BYTES);
  const count = bytes.readUInt32BE(p);
  p += U32_BYTES;
  // cursor binario por entradas: cada una consume al menos 3 bytes, así que el recuento que miente acaba en un throw.
  for (let entry = 0; entry < count; entry += 1) {
    if (p + idBytes + U8_BYTES > ipma.end) throw malformed(mime, 'ipma runs past its box');
    const id = bytes.readUIntBE(p, idBytes);
    const n = bytes[p + idBytes]!;
    p += idBytes + U8_BYTES;
    if (p + n * indexBytes > ipma.end) throw malformed(mime, 'ipma runs past its box');
    const indexes = Array.from({ length: n }, (_, k) => (wide ? bytes.readUInt16BE(p + k * U16_BYTES) & IPMA_WIDE_INDEX_MASK : bytes[p + k]! & IPMA_INDEX_MASK));
    p += n * indexBytes;
    if (byItem.has(id)) throw malformed(mime, `item ${id} listed twice in ipma`);
    if (indexes.some((i) => i > props.length)) throw malformed(mime, `item ${id} points past ipco`);
    byItem.set(id, indexes.filter((i) => i > 0).map((i) => props[i - 1]!));
  }
  return byItem;
}

// el urn de un auxC (full box: aux_type terminado en NUL, luego el subtipo).
function auxType(bytes: Buffer, mime: ImageMime, auxC: Box): string {
  const data = bytes.subarray(fullBoxPayload(auxC, mime, 0), auxC.end);
  const nul = data.indexOf(0);
  return data.toString('latin1', 0, nul === -1 ? data.length : nul);
}

// un campo de iloc de 0, 4 u 8 bytes (0 = ausente, vale 0).
const field = (bytes: Buffer, at: number, size: number): number =>
  size === 0 ? 0 : size === U32_BYTES ? bytes.readUInt32BE(at) : Number(bytes.readBigUInt64BE(at));

// los tramos [inicio, fin) de los datos de cada item según iloc (iso/iec 14496-12 §8.11.3); cada uno entero en los datos
// de un mdat (construcción 0) o del idat (1): ponerlo a cero nunca toca una caja.
function itemLocations(bytes: Buffer, mime: ImageMime, iloc: Box | undefined, holders: { mdats: readonly Box[]; idat: Box | undefined }): Map<number, Range[]> {
  const byItem = new Map<number, Range[]>();
  if (!iloc) return byItem;
  const version = bytes[iloc.dataStart]!;
  if (version > ILOC_MAX_VERSION) throw malformed(mime, `iloc version ${version}`);
  const idBytes = version < ILOC_MAX_VERSION ? U16_BYTES : U32_BYTES;
  let p = fullBoxPayload(iloc, mime, U16_BYTES + idBytes);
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
  let extents = 0;
  // cursor binario por items: cada uno consume al menos 6 bytes y cada extent al menos 4 (sin longitud se rechaza), así
  // que un recuento que miente acaba en un throw.
  for (let item = 0; item < itemCount; item += 1) {
    if (p + idBytes + methodBytes + U16_BYTES + baseOffsetSize + U16_BYTES > iloc.end) throw malformed(mime, 'iloc runs past its box');
    const id = bytes.readUIntBE(p, idBytes);
    const method = methodBytes ? bytes.readUInt16BE(p + idBytes) & NIBBLE_MASK : CONSTRUCTION.file;
    const dataReference = bytes.readUInt16BE(p + idBytes + methodBytes);
    p += idBytes + methodBytes + U16_BYTES;
    const base = field(bytes, p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = bytes.readUInt16BE(p);
    p += U16_BYTES;
    if (p + extentCount * extentBytes > iloc.end) throw malformed(mime, 'iloc extents run past its box');
    if (byItem.has(id)) throw malformed(mime, `item ${id} listed twice in iloc`);
    extents += extentCount;
    if (extents > MAX_EXTENTS) throw malformed(mime, `more than ${MAX_EXTENTS} extents`);
    const regions = method === CONSTRUCTION.file ? holders.mdats : method === CONSTRUCTION.idat && holders.idat ? [holders.idat] : null;
    // longitud 0 = «hasta el final», y una referencia ≠ 0 = otro fichero: datos que no se pueden localizar aquí.
    if (extentCount > 0 && (!regions || lengthSize === 0 || dataReference !== 0)) throw malformed(mime, `item ${id} data cannot be located`);
    const origin = method === CONSTRUCTION.idat ? (holders.idat?.dataStart ?? 0) : 0;
    const ranges = Array.from({ length: extentCount }, (_, e): Range => {
      const at = p + e * extentBytes + indexSize;
      const from = origin + base + field(bytes, at, offsetSize);
      const to = from + field(bytes, at + offsetSize, lengthSize);
      if (to <= from || !regions!.some((r) => from >= r.dataStart && to <= r.end)) throw malformed(mime, `item ${id} points outside its data`);
      return [from, to];
    });
    byItem.set(id, ranges);
    p += extentCount * extentBytes;
  }
  return byItem;
}

// el primario, lo que alcanza por dimg (recorrido con pila: un ciclo no cuelga) y su alfa con lo que alcanza el alfa.
function keptItems(primary: number, refs: References, isAlpha: (id: number) => boolean): Set<number> {
  const kept = new Set<number>();
  const reach = (start: number): void => {
    const pending = [start];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (!kept.has(id)) {
        kept.add(id);
        pending.push(...(refs.derived.get(id) ?? []));
      }
    }
  };
  reach(primary);
  refs.auxiliary.filter((r) => r.to.includes(primary) && isAlpha(r.from)).forEach((r) => reach(r.from));
  return kept;
}

// ¿algún tramo que se va pisa uno que se queda? ordenados por inicio, basta el mayor fin visto de la otra clase.
function sharesBytes(kept: readonly Range[], dropped: readonly Range[]): boolean {
  const tagged = [...kept.map(([from, to]) => ({ from, to, kept: true })), ...dropped.map(([from, to]) => ({ from, to, kept: false }))].sort((a, b) => a.from - b.from);
  const seen = tagged.reduce(
    (s, r) => ({
      clash: s.clash || r.from < (r.kept ? s.droppedEnd : s.keptEnd),
      keptEnd: r.kept ? Math.max(s.keptEnd, r.to) : s.keptEnd,
      droppedEnd: r.kept ? s.droppedEnd : Math.max(s.droppedEnd, r.to),
    }),
    { clash: false, keptEnd: 0, droppedEnd: 0 },
  );
  return seen.clash;
}

interface Measure {
  size: ImageDimensions;
  parts: ImageDimensions[];
}

/** ftyp primero, un meta con un primario medible; la limpieza pone a cero los datos de los items que se van. */
export function parseIsoBmff(mime: ImageMime): (bytes: Buffer) => ParsedImage {
  return (bytes) => {
    const top = isoBoxes(bytes, mime, 0, bytes.length);
    if (top[0]?.type !== BOX.ftyp) throw malformed(mime, 'no leading ftyp');
    const odd = top.find((b) => !TOP_LEVEL.has(b.type));
    if (odd) throw malformed(mime, `unsupported top-level box ${odd.type}`);
    const meta = single(top, BOX.meta, mime);
    if (!meta) throw malformed(mime, 'no meta box');
    const children = childrenOf(bytes, mime, meta, FULL_BOX_BYTES);
    const one = (type: string): Box | undefined => single(children, type, mime);
    const iprp = childrenOf(bytes, mime, one(BOX.iprp));
    const props = childrenOf(bytes, mime, single(iprp, BOX.ipco, mime));
    // una ispe corta se rechaza aunque sea de un item que se va: nunca se ignora una medida.
    if (props.some((p) => p.type === BOX.ispe && p.end - p.dataStart < ISPE_BYTES)) throw malformed(mime, 'short ispe');
    const properties = itemProperties(bytes, mime, props, single(iprp, BOX.ipma, mime));
    const propsOf = (id: number, type: string): Box[] => (properties.get(id) ?? []).filter((p) => p.type === type);
    // cada auxC se lee una vez, aunque lo compartan mil items.
    const alphaProps = new Set(props.filter((p) => p.type === BOX.auxC && ALPHA_URNS.has(auxType(bytes, mime, p))));
    const isAlpha = (id: number): boolean => (properties.get(id) ?? []).some((p) => alphaProps.has(p));
    const primary = primaryItem(bytes, mime, one(BOX.pitm));
    const refs = itemReferences(bytes, mime, one(BOX.iref));
    const kept = keptItems(primary, refs, isAlpha);
    const locations = itemLocations(bytes, mime, one(BOX.iloc), { mdats: top.filter((b) => b.type === BOX.mdat), idat: one(BOX.idat) });
    const missing = [...kept].find((id) => (locations.get(id)?.length ?? 0) === 0);
    if (missing !== undefined) throw malformed(mime, `item ${missing} is kept but its data cannot be located`);
    const keptRanges = [...kept].flatMap((id) => locations.get(id)!);
    const dropped = [...locations].filter(([id]) => !kept.has(id)).flatMap(([, ranges]) => ranges);
    if (sharesBytes(keptRanges, dropped)) throw malformed(mime, 'a dropped item shares bytes with a kept one');

    const types = itemTypes(bytes, mime, one(BOX.iinf));
    const ispeOf = (id: number): ImageDimensions => {
      const found = propsOf(id, BOX.ispe);
      if (found.length !== 1) throw malformed(mime, `item ${id} has ${found.length} ispe`);
      const size = { width: bytes.readUInt32BE(found[0]!.dataStart + ISPE_WIDTH_AT), height: bytes.readUInt32BE(found[0]!.dataStart + ISPE_HEIGHT_AT) };
      if (size.width === 0 || size.height === 0) throw malformed(mime, `item ${id} ispe is ${size.width}×${size.height}`);
      return size;
    };
    const coded = (id: number): Measure => {
      if (!CODED_TYPES.has(types.get(id) ?? '') || refs.derived.has(id)) throw malformed(mime, `item ${id} (${types.get(id)}) cannot be measured`);
      const size = ispeOf(id);
      return { size, parts: [size] };
    };
    // un grid: su salida, y teselas codificadas iguales que la cubren entera.
    const grid = (id: number): Measure => {
      const data = Buffer.concat(locations.get(id)!.map(([from, to]) => bytes.subarray(from, to)));
      const fieldBytes = (data[GRID_FLAGS_AT]! & GRID_WIDE_FLAG) !== 0 ? U32_BYTES : U16_BYTES;
      if (data[0] !== GRID_VERSION || data.length !== GRID_SIZE_AT + 2 * fieldBytes) throw malformed(mime, `grid ${id} descriptor`);
      const rows = data[GRID_ROWS_AT]! + 1;
      const columns = data[GRID_COLUMNS_AT]! + 1;
      const size = { width: data.readUIntBE(GRID_SIZE_AT, fieldBytes), height: data.readUIntBE(GRID_SIZE_AT + fieldBytes, fieldBytes) };
      const tiles = (refs.derived.get(id) ?? []).map((t) => coded(t).size);
      const tile = tiles[0];
      if (tiles.length !== rows * columns || !tile) throw malformed(mime, `grid ${id} has ${tiles.length} tiles for ${rows}×${columns}`);
      if (tiles.some((t) => t.width !== tile.width || t.height !== tile.height)) throw malformed(mime, `grid ${id} tiles differ in size`);
      // cubren la salida, y ninguna fila o columna cae entera fuera (solo costaría decodificarla).
      const covers = (out: number, n: number, side: number): boolean => side * n >= out && side * (n - 1) < out;
      if (size.width === 0 || size.height === 0 || !covers(size.width, columns, tile.width) || !covers(size.height, rows, tile.height)) {
        throw malformed(mime, `grid ${id} output ${size.width}×${size.height} does not match ${rows}×${columns} tiles of ${tile.width}×${tile.height}`);
      }
      return { size, parts: tiles };
    };
    const measure = (id: number): Measure => (types.get(id) === GRID_TYPE ? grid(id) : coded(id));

    const image = measure(primary);
    // cada alfa una vez, aunque mil auxl lo repitan.
    const alphas = [...new Set(refs.auxiliary.filter((r) => r.to.includes(primary) && isAlpha(r.from)).map((r) => r.from))].map(measure);
    const rotation = propsOf(primary, BOX.irot);
    if (rotation.length > 1 || rotation.some((r) => r.end <= r.dataStart)) throw malformed(mime, 'irot of the primary item');
    const transposed = rotation.some((r) => (bytes[r.dataStart]! & IROT_TRANSPOSED_BIT) !== 0);
    return {
      width: transposed ? image.size.height : image.size.width,
      height: transposed ? image.size.width : image.size.height,
      parts: [...image.parts, ...alphas.flatMap((a) => a.parts)],
      strip: () => dropped.reduce((out, [from, to]) => out.fill(0, from, to), Buffer.from(bytes)),
    };
  };
}
