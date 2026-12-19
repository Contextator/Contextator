import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_EXTENSIONS,
  PathNotAllowedError,
  SUPPORTED_EXTENSIONS,
  isInside,
  normalizeRelativePath,
  resolveProjectRoot,
  walkMarkdown,
} from '../src/services/fs-scan.js';

describe('isInside', () => {
  it('accepts the directory itself and descendants', () => {
    expect(isInside('/docs', '/docs')).toBe(true);
    expect(isInside('/docs', '/docs/a/b.md')).toBe(true);
  });

  it('rejects siblings that merely share a prefix and parent traversal', () => {
    expect(isInside('/docs/a', '/docs/ab')).toBe(false);
    expect(isInside('/docs', '/docs/../etc')).toBe(false);
    expect(isInside('/docs', '/etc')).toBe(false);
  });

  it('is case-insensitive on Windows only', () => {
    const result = isInside('/Docs', '/docs/x');
    expect(result).toBe(process.platform === 'win32');
  });
});

describe('normalizeRelativePath', () => {
  it('normalises separators and strips leading ./ and /', () => {
    expect(normalizeRelativePath('.\\guides\\install.md')).toBe('guides/install.md');
    expect(normalizeRelativePath('/guides/install.md')).toBe('guides/install.md');
    expect(normalizeRelativePath('  ./a/b.md ')).toBe('a/b.md');
  });

  it('rejects traversal and empty paths', () => {
    expect(normalizeRelativePath('../secret.md')).toBeNull();
    expect(normalizeRelativePath('a/../../b.md')).toBeNull();
    expect(normalizeRelativePath('')).toBeNull();
    expect(normalizeRelativePath('a//b.md')).toBeNull();
  });
});

describe('resolveProjectRoot + walkMarkdown', () => {
  let root: string;
  let outside: string;

  beforeAll(async () => {
    // realpath: on macOS os.tmpdir() is a symlink (/var/... → /private/var/...) and
    // resolveProjectRoot returns real paths, so the comparison below needs one too.
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'contextator-root-')));
    outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'contextator-outside-')));
    await fs.mkdir(path.join(root, 'proj', 'guides'), { recursive: true });
    await fs.mkdir(path.join(root, 'proj', 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(root, 'proj', '.hidden'), { recursive: true });
    await fs.writeFile(path.join(root, 'proj', 'README.md'), '# Readme');
    await fs.writeFile(path.join(root, 'proj', 'guides', 'install.MDX'), '# Install');
    await fs.writeFile(path.join(root, 'proj', 'guides', 'CHANGELOG.md'), '# Changes');
    await fs.writeFile(path.join(root, 'proj', 'guides', 'notes.txt'), 'not markdown');
    await fs.writeFile(path.join(root, 'proj', 'guides', 'deck.pptx'), 'not a real deck');
    await fs.writeFile(path.join(root, 'proj', 'guides', 'stock.xlsx'), 'not a real workbook');
    await fs.writeFile(path.join(root, 'proj', 'node_modules', 'pkg', 'README.md'), '# dep');
    await fs.writeFile(path.join(root, 'proj', '.hidden', 'secret.md'), '# hidden');
    await fs.writeFile(path.join(outside, 'leak.md'), '# leak');
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('resolves a directory inside an allowed root', async () => {
    const real = await resolveProjectRoot(path.join(root, 'proj'), [root]);
    expect(isInside(root, real)).toBe(true);
  });

  it('rejects directories outside the allowed roots, traversal and missing paths', async () => {
    await expect(resolveProjectRoot(outside, [root])).rejects.toBeInstanceOf(PathNotAllowedError);
    await expect(resolveProjectRoot(path.join(root, 'proj', '..', '..'), [root])).rejects.toBeInstanceOf(PathNotAllowedError);
    await expect(resolveProjectRoot(path.join(root, 'does-not-exist'), [root])).rejects.toBeInstanceOf(PathNotAllowedError);
    await expect(resolveProjectRoot(path.join(root, 'proj', 'README.md'), [root])).rejects.toBeInstanceOf(PathNotAllowedError);
  });

  it('walks only markdown files, skipping node_modules, dotfiles and ignored globs', async () => {
    const found: string[] = [];
    for await (const f of walkMarkdown(path.join(root, 'proj'), { ignoreGlobs: ['**/CHANGELOG.md'] })) found.push(f.relativePath);
    expect([...found].sort()).toEqual(['README.md', 'guides/install.MDX']);
  });

  it('does not open a folder an ignored glob matches (#97)', async () => {
    const proj = path.join(root, 'ignored-dir');
    await fs.mkdir(path.join(proj, '#recycle', 'deep'), { recursive: true });
    await fs.mkdir(path.join(proj, 'sub', '#recycle'), { recursive: true });
    await fs.writeFile(path.join(proj, 'kept.md'), '# kept');
    await fs.writeFile(path.join(proj, '#recycle', 'deep', 'gone.md'), '# gone');
    await fs.writeFile(path.join(proj, 'sub', '#recycle', 'gone.md'), '# gone');
    // Unreadable as well as ignored: the glob has to keep the walk out, not only drop what it finds.
    await fs.chmod(path.join(proj, '#recycle'), 0o000);
    try {
      for (const ignoreGlobs of [['**/#recycle'], ['#recycle/**', 'sub/#recycle/**']]) {
        const found: string[] = [];
        const unreadable: string[] = [];
        for await (const f of walkMarkdown(proj, { ignoreGlobs, onUnreadableDir: (dir) => unreadable.push(dir) })) found.push(f.relativePath);
        expect(found).toEqual(['kept.md']);
        expect(unreadable).toEqual([]);
      }
    } finally {
      await fs.chmod(path.join(proj, '#recycle'), 0o755);
    }
  });

  // chmod does not take read access away on Windows, nor from root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'skips a folder it may not list and reports it, but still fails on an unreadable root (#97)',
    async () => {
      const proj = path.join(root, 'unreadable-dir');
      await fs.mkdir(path.join(proj, 'guides', 'locked'), { recursive: true });
      await fs.writeFile(path.join(proj, 'a.md'), '# a');
      await fs.writeFile(path.join(proj, 'guides', 'b.md'), '# b');
      await fs.writeFile(path.join(proj, 'guides', 'locked', 'c.md'), '# c');
      await fs.chmod(path.join(proj, 'guides', 'locked'), 0o000);
      try {
        const found: string[] = [];
        const unreadable: string[] = [];
        for await (const f of walkMarkdown(proj, { ignoreGlobs: [], onUnreadableDir: (dir) => unreadable.push(dir) })) found.push(f.relativePath);
        expect(found).toEqual(['a.md', 'guides/b.md']);
        expect(unreadable).toEqual(['guides/locked']);

        const walkLocked = async () => {
          for await (const _ of walkMarkdown(path.join(proj, 'guides', 'locked'))) void _;
        };
        await expect(walkLocked()).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await fs.chmod(path.join(proj, 'guides', 'locked'), 0o755);
      }
    },
  );

  it('keeps md and mdx as the defaults, so pptx and xlsx are opt-in per source (ADR-0115)', async () => {
    expect(DEFAULT_EXTENSIONS).toEqual(['md', 'mdx']);
    for (const ext of ['pptx', 'xlsx', 'ipynb', 'rst', 'adoc', 'asciidoc']) expect(SUPPORTED_EXTENSIONS).toContain(ext);

    const found: string[] = [];
    for await (const f of walkMarkdown(path.join(root, 'proj'), { ignoreGlobs: [], extensions: [] })) found.push(f.relativePath);
    expect(found.some((f) => /\.(pptx|xlsx)$/.test(f))).toBe(false);

    const opted: string[] = [];
    for await (const f of walkMarkdown(path.join(root, 'proj'), { ignoreGlobs: [], extensions: ['pptx', 'xlsx'] })) opted.push(f.relativePath);
    expect([...opted].sort()).toEqual(['guides/deck.pptx', 'guides/stock.xlsx']);
  });
});
