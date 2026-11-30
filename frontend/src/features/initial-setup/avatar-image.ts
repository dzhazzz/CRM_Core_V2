export const maxAvatarBytes = 5_000_000;
export const maxAvatarPixels = 16_000_000;

export type Crop = { x: number; y: number; size: number };
type Dimensions = { width: number; height: number };
export type AvatarImage = Dimensions & {
  file: File;
  preview: Blob;
  rawWidth: number;
  rawHeight: number;
  orientation: number;
};
export type CroppedAvatar = { image: AvatarImage; crop: Crop };
type Range = [number, number];
type Metadata = Dimensions & { orientation: number; exif: Range[]; type: string; extendedWebp?: number };

export class AvatarError extends Error {
  constructor(readonly code: 'invalid_length' | 'invalid_format') {
    super(code);
  }
}

function invalid(): never {
  throw new AvatarError('invalid_format');
}

export function quantizeCrop(image: Dimensions, x: number, y: number, size: number): Crop {
  const clamp = (value: number, start: number, end: number) => Math.min(end, Math.max(start, Math.round(value)));
  const side = clamp(size, 1, Math.min(image.width, image.height));
  return { x: clamp(x, 0, image.width - side), y: clamp(y, 0, image.height - side), size: side };
}

export function centerCrop(image: Dimensions): Crop {
  const size = Math.min(image.width, image.height);
  return quantizeCrop(image, (image.width - size) / 2, (image.height - size) / 2, size);
}

export function orientationTransform(orientation: number, width: number, height: number): string | undefined {
  switch (orientation) {
    case 2: return `matrix(-1 0 0 1 ${width} 0)`;
    case 3: return `matrix(-1 0 0 -1 ${width} ${height})`;
    case 4: return `matrix(1 0 0 -1 0 ${height})`;
    case 5: return 'matrix(0 1 1 0 0 0)';
    case 6: return `matrix(0 1 -1 0 ${height} 0)`;
    case 7: return `matrix(0 -1 -1 0 ${height} ${width})`;
    case 8: return `matrix(0 -1 1 0 0 ${width})`;
  }
}

function exifOrientation(bytes: DataView, start: number, end: number): number | undefined {
  if (end - start >= 6 && bytes.getUint32(start) === 0x45786966 && bytes.getUint16(start + 4) === 0) start += 6;
  if (end - start < 8) return;
  const order = bytes.getUint16(start);
  if (order !== 0x4949 && order !== 0x4d4d) return;
  const littleEndian = order === 0x4949;
  if (bytes.getUint16(start + 2, littleEndian) !== 42) return;
  const directory = start + bytes.getUint32(start + 4, littleEndian);
  if (directory < start + 8 || directory + 2 > end) return;
  const count = bytes.getUint16(directory, littleEndian);
  if (directory + 2 + count * 12 > end) return;
  for (let offset = directory + 2, index = 0; index < count; offset += 12, index++) {
    if (bytes.getUint16(offset, littleEndian) !== 0x112) continue;
    if (bytes.getUint16(offset + 2, littleEndian) !== 3 || bytes.getUint32(offset + 4, littleEndian) !== 1) return;
    const value = bytes.getUint16(offset + 8, littleEndian);
    return value >= 1 && value <= 8 ? value : undefined;
  }
}

function jpeg(bytes: DataView): Metadata {
  let width = 0, height = 0, orientation: number | undefined;
  const exif: Range[] = [];
  for (let offset = 2; offset + 3 < bytes.byteLength;) {
    const start = offset;
    if (bytes.getUint8(offset++) !== 0xff) invalid();
    while (offset < bytes.byteLength && bytes.getUint8(offset) === 0xff) offset++;
    if (offset + 2 >= bytes.byteLength) invalid();
    const marker = bytes.getUint8(offset++);
    if (marker === 0xda) return { width, height, orientation: orientation ?? 1, exif, type: 'image/jpeg' };
    const length = bytes.getUint16(offset);
    const data = offset + 2;
    const end = offset + length;
    if (length < 2 || end > bytes.byteLength) invalid();
    if (marker === 0xe1 && length >= 8 && bytes.getUint32(data) === 0x45786966 && bytes.getUint16(data + 4) === 0) {
      exif.push([start, end]);
      orientation ??= exifOrientation(bytes, data, end);
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      height = bytes.getUint16(data + 1);
      width = bytes.getUint16(data + 3);
    }
    offset = end;
  }
  return invalid();
}

function png(bytes: DataView): Metadata {
  if (bytes.byteLength < 33 || bytes.getUint32(8) !== 13 || bytes.getUint32(12) !== 0x49484452) invalid();
  const width = bytes.getUint32(16), height = bytes.getUint32(20);
  const exif: Range[] = [];
  let orientation: number | undefined;
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = bytes.getUint32(offset);
    const type = bytes.getUint32(offset + 4);
    const data = offset + 8;
    const end = data + length + 4;
    if (end > bytes.byteLength || [0x6163544c, 0x6663544c, 0x66644154].includes(type)) invalid();
    if (type === 0x65584966) {
      exif.push([offset, end]);
      orientation ??= exifOrientation(bytes, data, end - 4);
    }
    if (type === 0x49454e44 && length === 0 && end === bytes.byteLength) {
      return { width, height, orientation: orientation ?? 1, exif, type: 'image/png' };
    }
    offset = end;
  }
  return invalid();
}

function webp(bytes: DataView): Metadata {
  const endOfRiff = bytes.getUint32(4, true) + 8;
  if (endOfRiff !== bytes.byteLength) invalid();
  let width = 0, height = 0, extendedWebp: number | undefined, orientation: number | undefined;
  const exif: Range[] = [];
  const uint24 = (offset: number) => bytes.getUint16(offset, true) + bytes.getUint8(offset + 2) * 65536;
  let offset = 12;
  for (; offset + 8 <= endOfRiff;) {
    const type = bytes.getUint32(offset);
    const length = bytes.getUint32(offset + 4, true);
    const data = offset + 8;
    const end = data + length + (length % 2);
    if (end > endOfRiff || type === 0x414e494d || type === 0x414e4d46) invalid();
    if (type === 0x56503858 && length >= 10) {
      if (bytes.getUint8(data) & 2) invalid();
      extendedWebp = data;
      width = uint24(data + 4) + 1;
      height = uint24(data + 7) + 1;
    } else if (type === 0x56503820 && length >= 10 && extendedWebp === undefined) {
      width = bytes.getUint16(data + 6, true) & 0x3fff;
      height = bytes.getUint16(data + 8, true) & 0x3fff;
    } else if (type === 0x5650384c && length >= 5 && extendedWebp === undefined) {
      const dimensions = bytes.getUint32(data + 1, true);
      width = (dimensions & 0x3fff) + 1;
      height = ((dimensions >>> 14) & 0x3fff) + 1;
    } else if (type === 0x45584946) {
      exif.push([offset, end]);
      orientation ??= exifOrientation(bytes, data, data + length);
    }
    offset = end;
  }
  if (offset !== endOfRiff) invalid();
  return { width, height, orientation: orientation ?? 1, exif, type: 'image/webp', extendedWebp };
}

function readMetadata(bytes: DataView): Metadata {
  if (bytes.byteLength < 12) invalid();
  if (bytes.getUint16(0) === 0xffd8) return jpeg(bytes);
  if (bytes.getUint32(0) === 0x89504e47 && bytes.getUint32(4) === 0x0d0a1a0a) return png(bytes);
  if (bytes.getUint32(0) === 0x52494646 && bytes.getUint32(8) === 0x57454250) return webp(bytes);
  return invalid();
}

export async function prepareAvatar(file: File): Promise<AvatarImage> {
  if (file.size < 1 || file.size > maxAvatarBytes) throw new AvatarError('invalid_length');
  const buffer = await file.arrayBuffer();
  const { width, height, orientation, exif, type, extendedWebp } = readMetadata(new DataView(buffer));
  if (!width || !height || width * height > maxAvatarPixels) invalid();

  // Remove EXIF only from the local preview. The explicit SVG transform owns orientation in all browsers.
  // The original File is retained for the multipart request without rewriting any source bytes.
  const parts: BlobPart[] = [];
  let offset = 0;
  if (type === 'image/webp' && exif.length) {
    const header = buffer.slice(0, extendedWebp === undefined ? 12 : extendedWebp + 1);
    const view = new DataView(header);
    const removed = exif.reduce((size, [start, end]) => size + end - start, 0);
    view.setUint32(4, file.size - removed - 8, true);
    if (extendedWebp !== undefined) view.setUint8(extendedWebp, view.getUint8(extendedWebp) & ~8);
    parts.push(header);
    offset = header.byteLength;
  }
  for (const [start, end] of exif) {
    if (start < offset) invalid();
    parts.push(file.slice(offset, start));
    offset = end;
  }
  parts.push(file.slice(offset));
  const swapped = orientation >= 5;
  return { file, preview: new Blob(parts, { type }), rawWidth: width, rawHeight: height, orientation,
    width: swapped ? height : width, height: swapped ? width : height };
}
