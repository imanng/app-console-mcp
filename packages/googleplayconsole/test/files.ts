import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function testFiles() {
  const dir = mkdtempSync(join(tmpdir(), 'gp-files-'));
  const write = (name: string, content: Buffer | string) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  return {
    aab: write('app.aab', Buffer.concat([Buffer.from('PK'), Buffer.alloc(100_000, 7)])),
    apk: write('app.apk', Buffer.concat([Buffer.from('PK'), Buffer.alloc(50_000, 5)])),
    png: write('one.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2000, 1)])),
    jpg: write('two.jpg', Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(3000, 2)])),
    write,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
