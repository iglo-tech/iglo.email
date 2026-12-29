import { crc32, gunzipSync, inflateRawSync } from "node:zlib";

// A single XML member, stored or deflated. Read the central sizes so streaming
// writers using a data descriptor work. No paths ever reach the filesystem.
function unzip(bytes: Buffer, limit: number) {
  const end = bytes.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (
    end < 0 ||
    end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length ||
    bytes.readUInt32LE(end + 4) !== 0 ||
    bytes.readUInt16LE(end + 8) !== 1 ||
    bytes.readUInt16LE(end + 10) !== 1
  ) {
    return;
  }
  const central = bytes.readUInt32LE(end + 16);
  if (
    central + bytes.readUInt32LE(end + 12) !== end ||
    bytes.readUInt32LE(central) !== 0x02_01_4b_50 ||
    bytes.readUInt32LE(central + 42) !== 0 ||
    bytes.readUInt32LE(0) !== 0x04_03_4b_50
  ) {
    return;
  }
  const flags = bytes.readUInt16LE(central + 8);
  const method = bytes.readUInt16LE(central + 10);
  const length = bytes.readUInt32LE(central + 24);
  const packed = bytes.readUInt32LE(central + 20);
  const name = bytes.readUInt16LE(central + 28);
  const start = 30 + name + bytes.readUInt16LE(28);
  if (
    flags & ~0x8_0e ||
    flags !== bytes.readUInt16LE(6) ||
    method !== bytes.readUInt16LE(8) ||
    length > limit ||
    start + packed > central ||
    name !== bytes.readUInt16LE(26) ||
    central + 46 + name + bytes.readUInt16LE(central + 30) + bytes.readUInt16LE(central + 32) !==
      end ||
    !bytes.subarray(30, 30 + name).equals(bytes.subarray(central + 46, central + 46 + name)) ||
    !bytes
      .toString("utf-8", 30, 30 + name)
      .toLowerCase()
      .endsWith(".xml")
  ) {
    return;
  }
  const checksum = bytes.readUInt32LE(central + 16);
  const descriptor = start + packed;
  let sizes = 14;
  if (flags & 8) {
    sizes =
      descriptor +
      (central - descriptor === 16 && bytes.readUInt32LE(descriptor) === 0x08_07_4b_50 ? 4 : 0);
    if (sizes + 12 !== central) {
      return;
    }
  } else if (descriptor !== central) {
    return;
  }
  if (
    bytes.readUInt32LE(sizes) !== checksum ||
    bytes.readUInt32LE(sizes + 4) !== packed ||
    bytes.readUInt32LE(sizes + 8) !== length
  ) {
    return;
  }
  const compressed = bytes.subarray(start, start + packed);
  const data =
    method === 0
      ? compressed
      : method === 8
        ? inflateRawSync(compressed, { maxOutputLength: limit })
        : undefined;
  if (data?.length === length && crc32(data) === checksum) {
    return data;
  }
}

export function unpack(bytes: Uint8Array, limit: number) {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (input[0] === 31 && input[1] === 139) {
    return gunzipSync(input, { maxOutputLength: limit });
  }
  if (input[0] === 80 && input[1] === 75) {
    return unzip(input, limit);
  }
  return input.length <= limit ? input : undefined;
}
