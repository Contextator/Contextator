import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';

export class PathNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathNotAllowedError';
  }
}

export interface ScannedFile {
  /** posix-style path relative to the project root, e.g. `guides/install.md` */
  relativePath: string;
  absolutePath: string;
  /**
   * Size and modification time, taken during the walk.
   *
   * **The size is here so that a ceiling can be applied before the file is read**
   * ([ADR-0056](../../.ssot/ADR.md#adr-0056)). `readAndHash` puts the whole file in the heap; a limit
   * checked on the buffer it returns is a limit that has already been exceeded. One `stat` per file is
   * what `directoryRevision` was paying anyway, and it now pays it once instead of twice.
   */
  sizeBytes: number;
  mtimeMs: number;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'vendor', '__pycache__']);
const MARKDOWN_EXT = /\.(md|mdx)$/i;

/**
 * File extensions a source may index (lower-case, without the dot).
 *
 * **Every one of them is a Markdown document by the time the chunker sees it**
 * ([ADR-0056](../../.ssot/ADR.md#adr-0056)). The list is the registry's key set — `services/doc-types`
 * holds one transform per entry and the compiler checks the two agree — so adding a type here without
 * a transform for it does not compile.
 */
export const SUPPORTED_EXTENSIONS = [
  'md',
  'mdx',
  'txt',
  'html',
  'htm',
  'csv',
  'docx',
  'pdf',
  'pptx',
  'xlsx',
  'ipynb',
  'rst',
  'adoc',
  'asciidoc',
] as const;
export type SupportedExtension = (typeof SUPPORTED_EXTENSIONS)[number];
export const DEFAULT_EXTENSIONS: SupportedExtension[] = ['md', 'mdx'];

/**
 * `allowed` widens the value set for a flavor whose own reader takes extensions no document type does
 * — `.yaml` and `.json` under `openapi` ([ADR-0057](../../.ssot/ADR.md#adr-0057)). Defaulting it to
 * `SUPPORTED_EXTENSIONS` is what keeps those extensions unreachable everywhere else: a source that
 * stored `yaml` and then had its flavor changed back to `plain` scans no YAML, rather than scanning it
 * and reporting a file per line that nothing can read.
 */
export function extensionMatcher(extensions: readonly string[], allowed: readonly string[] = SUPPORTED_EXTENSIONS): RegExp {
  const list = extensions.filter((e) => allowed.includes(e));
  return new RegExp(`\\.(${(list.length ? list : DEFAULT_EXTENSIONS).join('|')})$`, 'i');
}

function comparable(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `child` is `parent` or lives underneath it. Prefix-safe (`/docs/a` is not inside `/docs/ab`). */
export function isInside(parent: string, child: string): boolean {
  const p = comparable(parent);
  const c = comparable(child);
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

/**
 * Resolves a user-supplied project root to its real path and verifies it lies inside one of
 * the allowed roots. Rejects `..` escapes, symlinks pointing elsewhere, and non-directories.
 */
export async function resolveProjectRoot(rootPath: string, allowedRoots: string[]): Promise<string> {
  if (!rootPath || !rootPath.trim()) throw new PathNotAllowedError('A directory path is required');
  const resolved = path.resolve(rootPath.trim());

  let real: string;
  try {
    real = await fs.realpath(resolved);
  } catch {
    throw new PathNotAllowedError(`Directory does not exist or is not accessible: ${rootPath}`);
  }
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) throw new PathNotAllowedError(`Not a directory: ${rootPath}`);

  for (const allowed of allowedRoots) {
    let allowedReal: string;
    try {
      allowedReal = await fs.realpath(path.resolve(allowed));
    } catch {
      continue; // allowed root itself is missing; skip it
    }
    if (isInside(allowedReal, real)) return real;
  }
  throw new PathNotAllowedError(`Directory is outside the allowed document roots (${allowedRoots.join(', ')}): ${rootPath}`);
}

const listDir = (dirAbs: string) => fs.readdir(dirAbs, { withFileTypes: true });

export interface WalkOptions {
  ignoreGlobs: string[];
  extensions?: readonly string[];
  allowedExtensions?: readonly string[];
  /**
   * Called once for each folder below the root that the process is not allowed to list (`EACCES` /
   * `EPERM`), with its posix path relative to the root. The folder is left out and the walk goes on.
   */
  onUnreadableDir?: (relativePath: string) => void;
}

/**
 * Yields document files (`.md` / `.mdx` by default) under `rootReal`, skipping dotfiles, build dirs, symlinks and ignored globs.
 *
 * **An ignored glob is asked of a folder before the folder is opened**, so `IGNORE_GLOBS` can keep the
 * walk out of a tree and not only drop the files found in it. **A folder below the root that cannot be
 * listed is skipped** and reported through `onUnreadableDir`: a share is somebody else's directory, and
 * one `#recycle` the server may not read is no reason to index nothing of what it may. The root itself
 * still throws, because a source whose root cannot be read has not been scanned at all.
 */
export async function* walkMarkdown(rootReal: string, opts: WalkOptions = { ignoreGlobs: [] }): AsyncGenerator<ScannedFile> {
  const isIgnored: (p: string) => boolean = opts.ignoreGlobs.length ? picomatch(opts.ignoreGlobs, { dot: true }) : () => false;
  const matchesExt = opts.extensions ? extensionMatcher(opts.extensions, opts.allowedExtensions) : MARKDOWN_EXT;

  async function* walk(dirAbs: string, relParts: string[]): AsyncGenerator<ScannedFile> {
    let entries: Awaited<ReturnType<typeof listDir>>;
    try {
      entries = await listDir(dirAbs);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (relParts.length === 0 || (code !== 'EACCES' && code !== 'EPERM')) throw err;
      opts.onUnreadableDir?.(relParts.join('/'));
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const abs = path.join(dirAbs, entry.name);
      const rel = [...relParts, entry.name];
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || isIgnored(rel.join('/'))) continue;
        yield* walk(abs, rel);
        continue;
      }
      if (!entry.isFile() || !matchesExt.test(entry.name)) continue;
      const relativePath = rel.join('/');
      if (isIgnored(relativePath)) continue;
      // A file that disappears between `readdir` and this `stat` is simply not in the scan, which is
      // the same answer the walk would have given a moment earlier.
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(abs);
      } catch {
        continue;
      }
      yield { relativePath, absolutePath: abs, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
    }
  }

  yield* walk(rootReal, []);
}

/**
 * The file's bytes, its sha256 and its size.
 *
 * **Bytes and not a string, since [ADR-0056](../../.ssot/ADR.md#adr-0056).** Half the types a source
 * may now index — `.pdf`, `.docx` — are not text at all, and `buf.toString('utf8')` on one of them is
 * a lossy decode that the extractor then has to undo. The hash is over the raw bytes exactly as
 * before, because that is what decides whether a file changed ([ADR-0014](../../.ssot/ADR.md#adr-0014));
 * what those bytes *say* is `extractDocument`'s question, and it is asked after this one.
 */
export async function readAndHash(absolutePath: string): Promise<{ bytes: Buffer; hash: string; sizeBytes: number }> {
  const buf = await fs.readFile(absolutePath);
  return {
    bytes: buf,
    hash: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength,
  };
}

/**
 * Normalises a client-supplied document path to the posix form stored in the database.
 * Returns null for anything that is empty or tries to traverse (`..`).
 */
export function normalizeRelativePath(input: string): string | null {
  let p = input.trim().replace(/\\/g, '/');
  p = p.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!p) return null;
  const segments = p.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null;
  return segments.join('/');
}
