import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ArchiveLimitError,
  cleanEntryPath,
  extractArchive,
  importTree,
  isArchiveName,
  isPortableSegment,
  unpackTar,
  type ImportLimits,
} from '../src/services/archives.js';
import { SUPPORTED_EXTENSIONS } from '../src/services/fs-scan.js';
import { ValidationError } from '../src/services/projects.js';

const FIXTURES = path.join(__dirname, 'fixtures');
const limits: ImportLimits = {
  maxEntries: 100,
  maxTotalBytes: 1024 * 1024,
  maxFileBytes: 64 * 1024,
  extensions: ['md', 'mdx', 'txt'],
  pathFlavor: 'plain',
  allowedExtensions: SUPPORTED_EXTENSIONS,
};

let tmp: string;
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'contextator-archives-'));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string, rel: string[]) {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(path.join(d, e.name), [...rel, e.name]);
      else out.push([...rel, e.name].join('/'));
    }
  }
  await walk(dir, []);
  return out.sort();
}

describe('entry path safety', () => {
  it('rejects traversal, absolute and non-portable names, drops dot-directories', () => {
    expect(cleanEntryPath('../evil.md', 'plain')).toBeNull();
    expect(cleanEntryPath('/etc/passwd.md', 'plain')).toBe('etc/passwd.md');
    expect(cleanEntryPath('a/../../b.md', 'plain')).toBeNull();
    expect(cleanEntryPath('.obsidian/app.md', 'plain')).toBeNull();
    expect(cleanEntryPath('dir/CON.md', 'plain')).toBeNull();
    expect(cleanEntryPath('dir/bad:name.md', 'plain')).toBeNull();
    expect(cleanEntryPath('guides\\install.md', 'plain')).toBe('guides/install.md');
    expect(isPortableSegment('trailing.')).toBe(false);
    expect(isArchiveName('x.tar.gz')).toBe(true);
    expect(isArchiveName('x.md')).toBe(false);
  });

  it('applies the notion-export flavor to paths', () => {
    expect(cleanEntryPath('Wiki 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d/Page 0123456789abcdef0123456789abcdef.md', 'notion-export')).toBe('Wiki/Page.md');
  });
});

describe('extractArchive', () => {
  it('unpacks a zip, keeps only document files and cleans Notion names', async () => {
    const dest = path.join(tmp, 'zip-out');
    const stats = await extractArchive(path.join(FIXTURES, 'docs.zip'), dest, { ...limits, pathFlavor: 'notion-export' });
    expect(await tree(dest)).toEqual(['README.md', 'Wiki/Getting started.md', 'notes.txt']);
    expect(stats.files).toBe(3);
    expect(stats.skipped).toBeGreaterThanOrEqual(1); // image.png
  });

  it('unpacks a tar.gz created with escaping paths without leaving the destination', async () => {
    const srcDir = path.join(tmp, 'tar-src');
    await fs.mkdir(path.join(srcDir, 'docs'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'docs', 'a.md'), '# A');
    await fs.writeFile(path.join(srcDir, 'docs', 'b.mdx'), '# B');
    const archive = path.join(tmp, 'docs.tgz');
    await tar.create({ gzip: true, file: archive, cwd: srcDir }, ['docs']);
    const dest = path.join(tmp, 'tar-out');
    const stats = await extractArchive(archive, dest, limits);
    expect(await tree(dest)).toEqual(['docs/a.md', 'docs/b.mdx']);
    expect(stats.files).toBe(2);
  });

  it('enforces entry and size limits', async () => {
    const dest = path.join(tmp, 'limited');
    await expect(extractArchive(path.join(FIXTURES, 'docs.zip'), dest, { ...limits, maxEntries: 1 })).rejects.toThrow(ArchiveLimitError);
    await expect(extractArchive(path.join(FIXTURES, 'docs.zip'), dest, { ...limits, maxTotalBytes: 5 })).rejects.toThrow(ArchiveLimitError);
  });

  it('importTree refuses files above the per-file limit', async () => {
    const from = path.join(tmp, 'big');
    await fs.mkdir(from, { recursive: true });
    await fs.writeFile(path.join(from, 'big.md'), 'x'.repeat(2000));
    await expect(importTree(from, path.join(tmp, 'big-out'), { ...limits, maxFileBytes: 100 })).rejects.toThrow(ArchiveLimitError);
  });
});

/**
 * `unpackTar` is the extractor behind every tarball an operator uploads ([ADR-0051](../.ssot/ADR.md#adr-0051)),
 * and the two things it promises are the two things a tar upgrade can silently take away: that a cap
 * *stops* the extraction rather than reporting after the bytes are on disk, and that nothing is written
 * outside the directory it was given.
 */
describe('unpackTar', () => {
  /** Builds a `.tar` (or `.tar.gz`) in memory-fed entries; `preservePaths` keeps the hostile names a test needs. */
  async function archiveOf(name: string, entries: Array<{ path: string; body: string }>, opts: { gzip?: boolean } = {}): Promise<string> {
    const file = path.join(tmp, name);
    await tar.create(
      { file, gzip: opts.gzip ?? false, preservePaths: true },
      entries.map((e) => new tar.WriteEntry({ path: e.path, size: Buffer.byteLength(e.body) }, e.body)),
    );
    return file;
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

  async function scratchDir(name: string): Promise<string> {
    const dir = path.join(tmp, name, 'scratch');
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  it('stops at the entry cap: the entries after it are never written', async () => {
    const archive = await archiveOf(
      'entry-cap.tar',
      Array.from({ length: 6 }, (_, i) => ({ path: `f${i + 1}.md`, body: `file ${i + 1}` })),
    );
    const scratch = await scratchDir('entry-cap');
    await expect(unpackTar(archive, scratch, { ...limits, maxEntries: 2 })).rejects.toThrow(ArchiveLimitError);
    // The third entry is the one that tripped the cap, so it and everything after it must be absent —
    // also after the library has had time to finish anything it was still writing.
    await settle();
    expect((await tree(scratch)).every((name) => ['f1.md', 'f2.md'].includes(name))).toBe(true);
  });

  it('stops at the size cap, on a gzipped archive as well', async () => {
    const archive = await archiveOf(
      'size-cap.tar.gz',
      Array.from({ length: 6 }, (_, i) => ({ path: `f${i + 1}.md`, body: 'x'.repeat(10) })),
      { gzip: true },
    );
    const scratch = await scratchDir('size-cap');
    await expect(unpackTar(archive, scratch, { ...limits, maxTotalBytes: 25 })).rejects.toThrow(/expands beyond 25 bytes/);
    await settle();
    expect((await tree(scratch)).every((name) => ['f1.md', 'f2.md'].includes(name))).toBe(true);
  });

  it('reports a decompression bomb as an archive limit, not as a library error', async () => {
    // tar 8's own `maxDecompressionRatio` (1000): eight MiB of zeros gzips to about eight KiB.
    const file = path.join(tmp, 'bomb.tar.gz');
    const zeros = Buffer.alloc(8 * 1024 * 1024);
    await tar.create({ file, gzip: { level: 9 } }, [new tar.WriteEntry({ path: 'zeros.md', size: zeros.length }, zeros)]);
    const scratch = await scratchDir('bomb');
    await expect(unpackTar(file, scratch, { ...limits, maxTotalBytes: 1024 * 1024 * 1024 })).rejects.toThrow(ArchiveLimitError);
  });

  it.each([
    ['a plain tar', 'truncated.tar', false],
    ['a gzipped tar', 'truncated.tar.gz', true],
  ])('reports %s that was cut off as a validation error, not a server fault', async (_label, name, gzip) => {
    const full = await archiveOf(`full-${name}`, [{ path: 'big.md', body: randomBytes(64 * 1024).toString('hex') }], { gzip });
    const bytes = await fs.readFile(full);
    const cut = path.join(tmp, name);
    await fs.writeFile(cut, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    const scratch = await scratchDir(`truncated-${gzip}`);
    const failure = await unpackTar(cut, scratch, limits).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(ValidationError);
    expect(failure).not.toBeInstanceOf(ArchiveLimitError);
    expect((failure as Error).message).toMatch(/corrupt or truncated/);
  });

  it('writes nothing outside the scratch directory for `..` and absolute entry names', async () => {
    const outside = path.join(tmp, 'traversal', 'outside.md');
    const absolute = path.join(tmp, 'traversal-absolute.md');
    const archive = await archiveOf('traversal.tar', [
      { path: '../outside.md', body: 'escaped' },
      { path: '../../traversal-up.md', body: 'escaped' },
      { path: absolute, body: 'escaped' },
      { path: 'kept.md', body: 'inside' },
    ]);
    const scratch = await scratchDir('traversal');
    await unpackTar(archive, scratch, limits);
    await expect(fs.access(outside)).rejects.toThrow();
    await expect(fs.access(path.join(tmp, 'traversal-up.md'))).rejects.toThrow();
    await expect(fs.access(absolute)).rejects.toThrow();
    expect(await tree(scratch)).toContain('kept.md');
    // Whatever else was kept (an absolute name may be rooted inside), none of it is outside.
    for (const written of await tree(scratch)) expect(path.resolve(scratch, written).startsWith(`${scratch}${path.sep}`)).toBe(true);
  });
});
