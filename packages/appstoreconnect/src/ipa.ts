import { open, type FileHandle } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

export interface IpaInfo {
  bundleId: string;
  version: string;
  buildNumber: string;
  platform: 'IOS' | 'TV_OS' | 'VISION_OS';
  size: number;
}

const PLATFORMS: Record<string, IpaInfo['platform']> = { iphoneos: 'IOS', appletvos: 'TV_OS', xros: 'VISION_OS' };

/** Reads the app's identity from the .ipa itself, so the upload can't be labelled with the wrong version. */
export async function readIpa(path: string): Promise<IpaInfo> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const plist = await readZipEntry(file, size, /^Payload\/[^/]+\.app\/Info\.plist$/);
    if (!plist) throw new Error(`${path} has no app inside. Is it an .ipa file?`);
    const info = parsePlist(plist);
    const read = (key: string) => {
      const value = info[key];
      if (typeof value !== 'string' || !value) throw new Error(`The app in ${path} has no ${key}.`);
      return value;
    };
    return {
      bundleId: read('CFBundleIdentifier'),
      version: read('CFBundleShortVersionString'),
      buildNumber: read('CFBundleVersion'),
      platform: PLATFORMS[String(info.DTPlatformName ?? 'iphoneos')] ?? 'IOS',
      size,
    };
  } finally {
    await file.close();
  }
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function readZipEntry(file: FileHandle, size: number, name: RegExp): Promise<Buffer | undefined> {
  const tailStart = Math.max(0, size - 65_557);
  const tail = await readAt(file, tailStart, size - tailStart);
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) return undefined;
  const directory = await readAt(file, tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));

  for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50; ) {
    const nameLength = directory.readUInt16LE(at + 28);
    const entryName = directory.toString('utf8', at + 46, at + 46 + nameLength);
    if (name.test(entryName)) {
      const method = directory.readUInt16LE(at + 10);
      const compressedSize = directory.readUInt32LE(at + 20);
      const header = directory.readUInt32LE(at + 42);
      const local = await readAt(file, header, 30);
      const body = await readAt(file, header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), compressedSize);
      return method === 0 ? body : inflateRawSync(body);
    }
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  return undefined;
}

export function parsePlist(data: Buffer): Record<string, unknown> {
  if (data.toString('latin1', 0, 6) === 'bplist') return parseBinaryPlist(data);
  const entries = data.toString('utf8').matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g);
  const result: Record<string, unknown> = {};
  for (const [, key, value] of entries) if (key && !(key in result)) result[key] = value;
  return result;
}

/** Reads the top-level dictionary of Apple's binary plist format. Only strings and integers are needed. */
function parseBinaryPlist(data: Buffer): Record<string, unknown> {
  const trailer = data.length - 32;
  const offsetSize = data.readUInt8(trailer + 6);
  const refSize = data.readUInt8(trailer + 7);
  const top = Number(data.readBigUInt64BE(trailer + 16));
  const table = Number(data.readBigUInt64BE(trailer + 24));
  const offsetOf = (index: number) => data.readUIntBE(table + index * offsetSize, offsetSize);

  const header = (index: number) => {
    const at = offsetOf(index);
    const marker = data.readUInt8(at);
    let count = marker & 0x0f;
    let start = at + 1;
    if (count === 0x0f) {
      const width = 1 << (data.readUInt8(start) & 0x0f);
      count = data.readUIntBE(start + 1, width);
      start += 1 + width;
    }
    return { kind: marker >> 4, count, start };
  };
  const scalar = (index: number): unknown => {
    const { kind, count, start } = header(index);
    if (kind === 0x5) return data.toString('latin1', start, start + count);
    if (kind === 0x6) return Buffer.from(data.subarray(start, start + count * 2)).swap16().toString('utf16le');
    return undefined;
  };

  const { kind, count, start } = header(top);
  if (kind !== 0xd) throw new Error('Info.plist is not a dictionary.');
  const result: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) {
    const key = scalar(data.readUIntBE(start + i * refSize, refSize));
    if (typeof key === 'string') result[key] = scalar(data.readUIntBE(start + (count + i) * refSize, refSize));
  }
  return result;
}
