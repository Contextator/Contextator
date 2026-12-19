/**
 * Document types: one transform per file extension, every one of them answering in Markdown
 * ([ADR-0056](../../../.ssot/ADR.md#adr-0056)).
 *
 * This is `services/flavors.ts`'s shape applied to a different question. A flavor asks *which tool
 * wrote this Markdown* and rewrites the dialect; a document type asks *what is this file at all* and
 * produces the Markdown in the first place. They compose in that order — extract, then flavor — and
 * the chunker below them keeps seeing exactly one input format, which is the whole point of doing the
 * work out here at the edge.
 *
 * **What comes out is read by a person, not only by an embedder.** Since
 * [ADR-0043](../../../.ssot/ADR.md#adr-0043) the string a transform returns is stored in
 * `documents.content` and served verbatim by `read_document`, so "good enough to embed" is no longer
 * the bar: a PDF flattened into a column-interleaved word soup would retrieve acceptably and read as
 * nonsense, and it is the reading that this module is written against.
 *
 * Every transform is lazily imported. A server that indexes Markdown should not pay for a PDF parser
 * at boot, and three of the four libraries here are large.
 */

import type { SupportedExtension } from '../fs-scan.js';

/**
 * A file that cannot be turned into Markdown at all — a PDF with no text layer, an encrypted one, a
 * `.docx` that is not a zip. The message is written to the owning source's `last_error` and shown in
 * the dashboard, so it is addressed to an operator and says what to do.
 *
 * **It is thrown rather than swallowed, and that is the decision.** The alternative — indexing the
 * empty string — produces a document that exists, is searchable, matches nothing, and reads as blank.
 * Nobody would ever look for the cause, because nothing would look wrong.
 */
export class DocumentExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentExtractionError';
  }
}

/** Takes the file's raw bytes, its stored path (for the title fallback) and the run's caps; answers Markdown. */
export type DocumentExtractor = (bytes: Buffer, relativePath: string, limits: ExtractLimits) => Promise<string>;

/**
 * What one file is allowed to cost while it is being converted
 * ([ADR-0056](../../../.ssot/ADR.md#adr-0056)).
 *
 * **These bound the indexer's own memory, and that is why they are not the upload limits.**
 * `UPLOAD_MAX_FILE_BYTES` governs what may be *stored*, and it only ever applied to the upload path —
 * a file reached through a local directory or a git checkout passed no size check at all. What runs
 * here is a parser holding a whole document in memory. Since
 * [ADR-0071](../../../.ssot/ADR.md#adr-0071) that is a worker thread rather than the thread serving
 * the dashboard and `/mcp`, which is why an exhausted heap is now one refused file — but the heap is
 * still this container's, so the ceiling that matters is still the one on what may be *parsed*, and it
 * still has to apply to every source type.
 */
export interface ExtractLimits {
  /** Raw bytes of a file of a converted type. `.md` and friends are not parsed and are not capped. */
  maxFileBytes: number;
  /** Pages a PDF may declare. A few kilobytes of PDF can claim a hundred thousand of them. */
  maxPdfPages: number;
  /** What an OOXML file's (`.docx`, `.pptx`, `.xlsx`) central directory may claim its parts unpack to — the ordinary zip bomb. */
  maxUnpackedBytes: number;
}

/** The extension of a stored path, lower-cased and without the dot; `''` when there is none. */
export function extensionOf(relativePath: string): string {
  const base = relativePath.split('/').pop() ?? relativePath;
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/** `quarterly-report.pdf` → `Quarterly Report`. The same rule `extractTitle` uses on a filename. */
export function titleFromPath(relativePath: string): string {
  const base = relativePath.split('/').pop() ?? relativePath;
  const stem = base.replace(/\.[^.]+$/, '');
  const words = stem.split(/[-_\s]+/).filter(Boolean);
  return words.length ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') : stem;
}

/** A UTF-8 BOM decodes to `﻿`, which is invisible and is enough to hide the `#` of a first heading. */
export function decodeUtf8(bytes: Buffer): string {
  return bytes.toString('utf8').replace(/^﻿/, '');
}

/**
 * Whether the Markdown already carries a top-level heading, ignoring the inside of fenced code blocks
 * — the same reading `chunkMarkdown`'s own `findFirstH1` does, and it has to be the same one or the
 * title we add below would lose to a `#` line in a code sample.
 */
function hasTopLevelHeading(markdown: string): boolean {
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (fence === null) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    if (/^#\s+\S/.test(line)) return true;
  }
  return false;
}

/**
 * Guarantees the converted document opens with an `# H1`.
 *
 * A `.pdf` or a `.csv` reaching `extractTitle` with no heading falls through to its filename — and
 * that fallback only strips `.md`, `.mdx` and `.txt`, so the title of `handbook.pdf` would be
 * "Handbook.pdf", extension and all. Naming the document here, where the extension is known and the
 * format's own idea of a title (a `<title>` element, a PDF's `Title` metadata) is in hand, is both the
 * correct place for it and the reason `services/chunker.ts` needs no change for any of this.
 */
export function withTitle(markdown: string, title: string): string {
  const body = markdown.replace(/^\n+/, '').trimEnd();
  if (hasTopLevelHeading(body)) return body;
  const heading = title.trim();
  return heading ? (body ? `# ${heading}\n\n${body}` : `# ${heading}`) : body;
}

/**
 * Removes the one character PostgreSQL will not store in a `text` column.
 *
 * U+0000 is valid UTF-8, so nothing upstream objects to it, and the database then refuses the whole
 * statement (`invalid byte sequence for encoding "UTF8": 0x00`). That is not a `DocumentExtractionError`,
 * so it failed the run rather than the file, on every run, for as long as the file stayed in the source
 * (#111). Scanner drivers pad a PDF's `Title` with it, a UTF-16 title read as bytes carries one between
 * every two letters, and a text file can simply contain it. It carries no meaning in any of those, so it
 * is dropped and the file is indexed. Every other character is left alone: the database takes them.
 */
export function stripNul(text: string): string {
  return text.includes('\u0000') ? text.replaceAll('\u0000', '') : text;
}

const text: DocumentExtractor = async (bytes) => bytes.toString('utf8');

/**
 * Extension → transform. `Record<SupportedExtension, …>` and not a `Map`, so that the compiler is the
 * thing that notices when `SUPPORTED_EXTENSIONS` grows an entry nobody wrote a transform for.
 *
 * `.md`, `.mdx` and `.txt` decode and stop — deliberately including the BOM, which they have always
 * carried; the types added by ADR-0056 strip it, because a BOM is what a spreadsheet export starts
 * with and it is not what the file says.
 */
const EXTRACTORS: Record<SupportedExtension, DocumentExtractor> = {
  md: text,
  mdx: text,
  txt: text,
  // html and csv take no limits: neither unpacks anything and neither can be asked to do more work
  // than its bytes, which `maxFileBytes` has already bounded by the time they are called.
  html: async (bytes, rel) => (await import('./html.js')).htmlToMarkdown(bytes, rel),
  htm: async (bytes, rel) => (await import('./html.js')).htmlToMarkdown(bytes, rel),
  csv: async (bytes, rel) => (await import('./csv.js')).csvToMarkdown(bytes, rel),
  docx: async (bytes, rel, limits) => (await import('./docx.js')).docxToMarkdown(bytes, rel, limits),
  pdf: async (bytes, rel, limits) => (await import('./pdf.js')).pdfToMarkdown(bytes, rel, limits),
  // The OOXML pair read their zip through `zip.ts`, which is where `maxUnpackedBytes` is enforced (ADR-0115).
  pptx: async (bytes, rel, limits) => (await import('./pptx.js')).pptxToMarkdown(bytes, rel, limits),
  xlsx: async (bytes, rel, limits) => (await import('./xlsx.js')).xlsxToMarkdown(bytes, rel, limits),
  // Plain-text formats that are still *converted*: JSON, reStructuredText and AsciiDoc are markup, not Markdown.
  ipynb: async (bytes, rel, limits) => (await import('./ipynb.js')).ipynbToMarkdown(bytes, rel, limits),
  rst: async (bytes, rel, limits) => (await import('./rst.js')).rstToMarkdown(bytes, rel, limits),
  adoc: async (bytes, rel, limits) => (await import('./adoc.js')).adocToMarkdown(bytes, rel, limits),
  asciidoc: async (bytes, rel, limits) => (await import('./adoc.js')).adocToMarkdown(bytes, rel, limits),
};

/**
 * The types that are *converted*, as opposed to the three that are already Markdown.
 *
 * The distinction earns its keep twice below: only these are parsed, so only these are capped; and an
 * empty result means something different for each side. An empty `.md` is an empty file, which is a
 * thing people commit and which this product has always skipped quietly. An empty `.pdf` is a
 * conversion that produced nothing from a file that plainly held something, and that is a failure.
 */
/** The types whose converted output is checked against `maxFileBytes` (ADR-0115 §4). */
const BOUNDED_OUTPUT: ReadonlySet<string> = new Set(['pptx', 'xlsx', 'ipynb', 'rst', 'adoc', 'asciidoc']);

const CONVERTED: ReadonlySet<string> = new Set(['html', 'htm', 'csv', 'docx', 'pdf', 'pptx', 'xlsx', 'ipynb', 'rst', 'adoc', 'asciidoc']);

/**
 * What an operator can do about a file of this type that carried no text, per type, because "it
 * converted to nothing" on its own is a diagnosis without a next step — and the next step is different
 * for each of them. A Word file of nothing but pictures is re-exported; a spreadsheet with no rows is
 * removed; a page that was all script was never a document.
 */
const REMEDY: Record<string, string> = {
  docx: 'A Word file whose content is entirely images or drawings has nothing to index; re-export it with its text, or remove it from the source.',
  pdf: 'Run it through OCR if it is a scan, or remove it from the source.',
  csv: 'A spreadsheet export with no rows has nothing to index; remove it from the source, or export it with its data.',
  html: 'A page whose whole body was script, style or images has no text to index; point the source at the rendered documentation instead.',
  htm: 'A page whose whole body was script, style or images has no text to index; point the source at the rendered documentation instead.',
  pptx: 'A deck of nothing but pictures has nothing to index; add the text (titles, bullets or speaker notes), or remove it from the source.',
  xlsx: 'A workbook whose visible sheets hold no values has nothing to index (hidden sheets are skipped); remove it from the source, or unhide the data.',
  ipynb: 'A notebook with no markdown or code cells (outputs are not indexed) has nothing to index; remove it from the source.',
  rst: 'A reStructuredText file that is only directives, comments or targets has no prose to index; remove it from the source.',
  adoc: 'An AsciiDoc file that is only attributes, includes or comments has no prose to index; remove it from the source.',
  asciidoc: 'An AsciiDoc file that is only attributes, includes or comments has no prose to index; remove it from the source.',
};

/**
 * Whether anything survives once the title this module may have added is taken back off.
 *
 * **Only the first line, and only when it is an `# H1`.** The earlier version excluded *every* heading
 * line, which made a document whose content is headings — an index page of `<h1>`/`<h2>` links, a Word
 * outline written entirely in heading styles — "converted to nothing" and refused. That is a real
 * document, and on a rebuild refusing it drops the one that was already indexed. It also counted a
 * `# comment` inside a fenced code block as a heading, which needed fence tracking to fix; taking one
 * line instead of a class of lines removes the question rather than answering it.
 */
function hasBodyText(markdown: string): boolean {
  const lines = markdown.split('\n');
  const body = lines.length > 0 && /^#\s+\S/.test(lines[0]) ? lines.slice(1) : lines;
  return body.some((line) => line.trim() !== '');
}

export function bytesLabel(count: number): string {
  return count >= 1024 * 1024 ? `${(count / (1024 * 1024)).toFixed(1)} MiB` : `${Math.ceil(count / 1024)} KiB`;
}

/** Whether a file of this type is parsed — and therefore capped — or merely decoded. */
export function isConvertedType(relativePath: string): boolean {
  return CONVERTED.has(extensionOf(relativePath));
}

/**
 * The byte ceiling, **checked against a `stat` before the file is read**.
 *
 * Reading first and refusing afterwards is not a cap at all: `fs.readFile` puts the whole file in the
 * heap and hashes it, so a gigabyte of PDF is a gigabyte of resident memory whatever this function
 * then says about it. The indexer calls this on the size the scan already knows; `extractDocument`
 * calls it again on the bytes it was handed, for callers that arrive with a buffer and no path on disk.
 */
export function checkFileSize(relativePath: string, sizeBytes: number, limits: ExtractLimits): void {
  if (!isConvertedType(relativePath) || sizeBytes <= limits.maxFileBytes) return;
  throw new DocumentExtractionError(
    `"${relativePath}" is ${bytesLabel(sizeBytes)}, over the ${bytesLabel(limits.maxFileBytes)} a file of this type may be when it is converted. ` +
      `Converting it happens on the server's conversion thread and its memory is the server's, so the limit is there to keep one document from exhausting it; ` +
      `raise MAX_CONVERTED_FILE_BYTES if this file is genuinely a document, or split it.`,
  );
}

/**
 * Anything the filesystem says while a file is being read, as a refusal that names the file.
 *
 * **The scan and the read are two moments, and the directory belongs to somebody else in between.** A
 * local source is a folder on a host this process does not control and a git source is a checkout the
 * driver may re-create: a file can be deleted (`ENOENT`), have its permissions changed (`EACCES`), or
 * be a size `fs.readFile` refuses to return at all (`ERR_FS_FILE_TOO_LARGE`, over 2 GiB). None of
 * those is a `DocumentExtractionError`, so before this existed each of them failed the *run* — and the
 * last one deterministically, on every run after it, which is the same defect the conversion boundary
 * was written to close, one line further up.
 */
export function readFailure(err: unknown, relativePath: string): DocumentExtractionError {
  const code = (err as { code?: string })?.code ?? '';
  if (code === 'ENOENT') {
    return new DocumentExtractionError(`"${relativePath}" disappeared between the scan and the read; the next run will index it if it comes back.`);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new DocumentExtractionError(
      `"${relativePath}" could not be read: permission denied. Give the server read access to it, or exclude it with IGNORE_GLOBS.`,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return new DocumentExtractionError(`"${relativePath}" could not be read from disk: ${message}`);
}

/**
 * The Markdown of one indexed file.
 *
 * **Every failure leaves here as a `DocumentExtractionError`, and that is the point of the boundary.**
 * Four third-party parsers run under this call, and between them they throw a catalogue nobody has
 * enumerated: a `FormatError` from a truncated cross-reference table, a DOM exception from a page that
 * ends mid-tag, whatever `jszip` says about a corrupt part. Any one of those escaping is not a bad
 * document, it is a **failed run** — `indexer.ts` rethrows what it does not recognise, the project goes
 * to `error`, and because the failure is deterministic the project cannot be indexed again until
 * somebody finds and deletes the file. Three hundred and ninety-nine healthy documents stop being
 * updated because of one. So the rule is that the only thing this function throws is the type the
 * indexer knows how to report, and the message always names the file — the library's own message
 * usually does not, and "Invalid XRef stream header" with no filename is not something an operator can
 * act on.
 */
export async function extractDocument(relativePath: string, bytes: Buffer, limits: ExtractLimits): Promise<string> {
  const ext = extensionOf(relativePath);
  const extractor = (EXTRACTORS as Record<string, DocumentExtractor | undefined>)[ext];
  if (!extractor) throw new DocumentExtractionError(`"${relativePath}" has no supported file type (".${ext}")`);

  const converted = CONVERTED.has(ext);
  // A backstop. The indexer has already refused this size against a `stat`, before the read that would
  // have made the bytes resident; a caller that arrives holding a buffer is checked here instead.
  checkFileSize(relativePath, bytes.byteLength, limits);

  let markdown: string;
  try {
    // Here, and not in each extractor: the title, the chunks and the stored content are all derived from
    // this one string, so this is the single place that covers the three of them for every type.
    markdown = stripNul(await extractor(bytes, relativePath, limits));
  } catch (err) {
    if (err instanceof DocumentExtractionError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new DocumentExtractionError(`"${relativePath}" could not be read as a ".${ext}" file: ${message}`);
  }

  // ADR-0115 §4: what a converted file renders to is bounded by the same ceiling as what it was read from.
  // The converters of these types stop earlier, while they build (`budget.ts`); this is the net under them.
  if (BOUNDED_OUTPUT.has(ext) && Buffer.byteLength(markdown) > limits.maxFileBytes) {
    throw new DocumentExtractionError(
      `"${relativePath}" renders to more than the ${bytesLabel(limits.maxFileBytes)} a converted file may be. ` +
        `Simplify the file, or raise MAX_CONVERTED_FILE_BYTES if the content is real.`,
    );
  }

  if (converted && !hasBodyText(markdown)) {
    throw new DocumentExtractionError(
      `"${relativePath}" converted to nothing — the file holds no text this product can index. ` +
        `${REMEDY[ext] ?? 'Export it in a form that carries its text, or remove it from the source.'} ` +
        `Indexing it anyway would add a document that is listed, matches nothing and reads as blank, which is the one failure nobody ever notices.`,
    );
  }
  return markdown;
}
