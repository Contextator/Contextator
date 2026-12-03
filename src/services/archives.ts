import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import StreamZip from 'node-stream-zip';
import * as tar from 'tar';
import { transformPath, type Flavor } from './flavors.js';
import { extensionMatcher, isInside, normalizeRelativePath } from './fs-scan.js';
import { ValidationError } from './projects.js';

/**
 * Archive extraction for uploads. Every format is first unpacked into a scratch directory with the
 * library's own path protection, then `importTree` copies only acceptable document files into the
 * destination (extension filter, flavor path cleanup, dot-directories skipped, Windows-portable names,
 * entry/size caps). Nested archives (Notion exports ship `Part-1.zip` inside the zip) are unpacked one level deep.
 */

export const ARCHIVE_RE = /\.(zip|tar|tgz|tar\.gz|rar)$/i;
export const isArchiveName = (name: string): boolean => ARCHIVE_RE.test(name);

export interface ImportLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  extensions: readonly string[];
  /**
   * Whose path cleanup to apply — Notion's page ids, Obsidian's nothing.
   *
   * **Separate from `allowedExtensions`, and the separation is the point**
   * ([ADR-0057](../../.ssot/ADR.md#adr-0057)). These were one field until a content type started
   * deciding which extensions exist at all, and then they meant two things at once: `transfer/import`
   * passes `plain` here **deliberately**, because the tree inside a project tarball is the
   * *materialised* tree whose paths a flavor has already been applied to once. Reading the extension
   * permission off the same field made that deliberate `plain` also say "this source indexes Markdown",
   * and a restored `openapi` source silently arrived with none of its specifications in it.
   */
  pathFlavor: Flavor;
  /** Which extensions may be carried in, widened by the source's real content type (ADR-0057). */
  allowedExtensions: readonly string[];
}

export interface ImportStats {
  files: number;
  skipped: number;
  bytes: number;
  /**
   * When present, the absolute path of every file `importTree` writes is appended to it. An upload request
   * that goes over its quota uses it to take back exactly the files that request added
   * ([ADR-0117](../../.ssot/ADR.md#adr-0117)); nothing else sets it.
   */
  added?: string[];
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const BAD_CHARS = /[<>:"|?*\x00-\x1f]/;

/** Rejects names that cannot be created on every platform the data directory may live on. */
export function isPortableSegment(segment: string): boolean {
  return segment.length > 0 && segment.length <= 255 && !BAD_CHARS.test(segment) && !WINDOWS_RESERVED.test(segment) && !/[. ]$/.test(segment);
}

/**
 * Validates and cleans an uploaded/extracted entry path: normalises separators, rejects traversal and
 * non-portable names, drops dot-directories (`.obsidian/`, `.git/`), applies the flavor's path cleanup.
 * Returns null when the entry should be skipped.
 */
export function cleanEntryPath(raw: string, flavor: Flavor): string | null {
  const normalized = normalizeRelativePath(raw);
  if (!normalized) return null;
  const cleaned = transformPath(flavor, normalized);
  const segments = cleaned.split('/');
  if (segments.some((s) => s.startsWith('.') || !isPortableSegment(s))) return null;
  return segments.join('/');
}

export class ArchiveLimitError extends ValidationError {}

/** Runs `fn` with a fresh scratch directory that is removed however `fn` ends. */
export async function withScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'contextator-extract-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** Copies acceptable files from `from` into `dest` (both absolute), returning what was imported. */
export async function importTree(
  from: string,
  dest: string,
  limits: ImportLimits,
  stats: ImportStats = { files: 0, skipped: 0, bytes: 0 },
  depth = 0,
): Promise<ImportStats> {
  const matchesExt = extensionMatcher(limits.extensions, limits.allowedExtensions);
  const destReal = path.resolve(dest);

  async function walk(dirAbs: string, relParts: string[]): Promise<void> {
    for (const entry of await fs.readdir(dirAbs, { withFileTypes: true })) {
      const abs = path.join(dirAbs, entry.name);
      const relRaw = [...relParts, entry.name].join('/');
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await walk(abs, [...relParts, entry.name]);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isArchiveName(entry.name) && depth < 1) {
        // Nested archive: unpack next to where it sat.
        await extractArchive(abs, dest, limits, stats, depth + 1, relParts);
        continue;
      }
      if (!matchesExt.test(entry.name)) {
        stats.skipped++;
        continue;
      }
      const rel = cleanEntryPath(relRaw, limits.pathFlavor);
      if (!rel) {
        stats.skipped++;
        continue;
      }
      const { size } = await fs.stat(abs);
      if (size > limits.maxFileBytes) throw new ArchiveLimitError(`"${relRaw}" exceeds the per-file limit of ${limits.maxFileBytes} bytes`);
      if (stats.files + 1 > limits.maxEntries) throw new ArchiveLimitError(`Too many files (limit ${limits.maxEntries})`);
      if (stats.bytes + size > limits.maxTotalBytes) throw new ArchiveLimitError(`Total size exceeds ${limits.maxTotalBytes} bytes`);
      const target = path.resolve(destReal, ...rel.split('/'));
      if (!isInside(destReal, target)) throw new ArchiveLimitError(`"${relRaw}" escapes the destination directory`);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(abs, target);
      stats.added?.push(target);
      stats.files++;
      stats.bytes += size;
    }
  }

  await walk(from, []);
  return stats;
}

async function unpackZip(archive: string, scratch: string, limits: ImportLimits): Promise<void> {
  // Entry names are validated by us below (normalizeRelativePath + isInside); the library's own check
  // would reject the backslash separators that Windows-made zips contain.
  const zip = new StreamZip.async({ file: archive, skipEntryNameValidation: true });
  try {
    const entries = Object.values(await zip.entries());
    let total = 0;
    let count = 0;
    for (const e of entries) {
      if (e.isDirectory) continue;
      count++;
      total += e.size;
      if (count > limits.maxEntries) throw new ArchiveLimitError(`Archive has too many entries (limit ${limits.maxEntries})`);
      if (total > limits.maxTotalBytes) throw new ArchiveLimitError(`Archive expands beyond ${limits.maxTotalBytes} bytes`);
    }
    for (const e of entries) {
      if (e.isDirectory) continue;
      // Windows-made zips use backslashes; normalise ourselves and stream to a path we validated.
      const rel = normalizeRelativePath(e.name);
      if (!rel || rel.split('/').some((s) => !isPortableSegment(s) && !s.startsWith('.'))) continue;
      const target = path.resolve(scratch, ...rel.split('/'));
      if (!isInside(scratch, target)) continue;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await pipeline(await zip.stream(e), createWriteStream(target));
    }
  } finally {
    await zip.close();
  }
}

/**
 * Unpacks a `.tar`/`.tar.gz` into a scratch directory with the entry and size caps applied *during*
 * the walk, so an archive that lies about its size is stopped while it is being read rather than after.
 *
 * **Exported since [ADR-0051](../../.ssot/ADR.md#adr-0051)**, which is the project import: a tarball
 * an operator uploads is the largest untrusted-input surface this product has, and the second
 * implementation of an extractor is the one that gets the traversal check wrong. The import unpacks
 * with this and then hands the document trees inside it to `importTree`, which is where the extension
 * filter, the dot-directory skip, the Windows-portable names and the `isInside` containment live.
 */
export async function unpackTar(archive: string, scratch: string, limits: ImportLimits): Promise<void> {
  let count = 0;
  let total = 0;
  try {
    await tar.extract({
      file: archive,
      cwd: scratch,
      preservePaths: false, // strips absolute paths and `..` segments
      filter: (_p, entry) => {
        if (entry.type && entry.type !== 'File') return false;
        count++;
        total += entry.size ?? 0;
        // tar 8 treats a throw out of `filter` as an error that stops the extraction even without
        // `strict` (README, "strict"), so the entries after the one that tripped a cap are never written.
        if (count > limits.maxEntries) throw new ArchiveLimitError(`Archive has too many entries (limit ${limits.maxEntries})`);
        if (total > limits.maxTotalBytes) throw new ArchiveLimitError(`Archive expands beyond ${limits.maxTotalBytes} bytes`);
        return true;
      },
    });
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    const tarError = err as { tarCode?: unknown; message?: unknown };
    // tar 8 also stops a read whose decompressed size is more than `maxDecompressionRatio` (1000) times the
    // compressed size. That is a size cap like the two above, so it is reported as one rather than as
    // a library error.
    if (tarError.tarCode === 'TAR_ABORT' && typeof tarError.message === 'string' && tarError.message.includes('decompression ratio')) {
      throw new ArchiveLimitError('Archive expands far beyond its compressed size and was refused as a decompression bomb');
    }
    // A truncated or corrupt archive is the uploader's file, not a server fault. tar 8 throws for it even
    // without `strict` (a cut-off tar is `TAR_BAD_ARCHIVE`, a cut-off or corrupt gzip stream is `TAR_ABORT`);
    // left raw, it would reach the admin error handler as a 500.
    if (tarError.tarCode === 'TAR_BAD_ARCHIVE' || tarError.tarCode === 'TAR_ABORT') {
      throw new ValidationError(`${path.basename(archive)} is corrupt or truncated and cannot be read as a tar archive`);
    }
    throw err;
  }
}

async function unpackRar(archive: string, scratch: string, limits: ImportLimits): Promise<void> {
  const { createExtractorFromFile } = await import('node-unrar-js');
  const sanitize = (name: string): string => {
    const rel = normalizeRelativePath(name);
    return rel ?? `_rejected_/${Date.now()}`;
  };
  const extractor = await createExtractorFromFile({ filepath: archive, targetPath: scratch, filenameTransform: sanitize });
  const list = extractor.getFileList();
  if (list.arcHeader.flags.volume) throw new ValidationError('Multi-volume RAR archives are not supported; upload a single-volume archive');
  let count = 0;
  let total = 0;
  for (const h of list.fileHeaders) {
    if (h.flags.directory) continue;
    if (h.flags.encrypted) throw new ValidationError('Password-protected RAR archives are not supported');
    count++;
    total += h.unpSize;
    if (count > limits.maxEntries) throw new ArchiveLimitError(`Archive has too many entries (limit ${limits.maxEntries})`);
    if (total > limits.maxTotalBytes) throw new ArchiveLimitError(`Archive expands beyond ${limits.maxTotalBytes} bytes`);
  }
  // The generator must be consumed to the end so the WASM side frees its objects.
  for (const _file of extractor.extract({ files: (h) => !h.flags.directory }).files) void _file;
  await fs.rm(path.join(scratch, '_rejected_'), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Unpacks `archive` and imports its acceptable files into `dest` (under `subdir` parts when the archive
 * itself sat in a subdirectory of an upload).
 */
export async function extractArchive(
  archive: string,
  dest: string,
  limits: ImportLimits,
  stats: ImportStats = { files: 0, skipped: 0, bytes: 0 },
  depth = 0,
  subdir: string[] = [],
): Promise<ImportStats> {
  const lower = archive.toLowerCase();
  await withScratch(async (scratch) => {
    if (lower.endsWith('.zip')) await unpackZip(archive, scratch, limits);
    else if (lower.endsWith('.tar') || lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) await unpackTar(archive, scratch, limits);
    else if (lower.endsWith('.rar')) await unpackRar(archive, scratch, limits);
    else throw new ValidationError(`Unsupported archive type: ${path.basename(archive)}`);
    await importTree(scratch, subdir.length ? path.join(dest, ...subdir) : dest, limits, stats, depth);
  });
  return stats;
}
