import type { Db } from '../db/client.js';
import type { ProjectRow } from '../db/schema.js';
import { getProjectById, normalizeScopeDescription } from '../services/projects.js';
import { listSources } from '../services/sources.js';
import { namedLanguageOf } from '../services/text-search.js';
import { listSourceDocumentVersions } from '../services/vector-store.js';

/**
 * What a project holds, as the project skill tells it ([ADR-0141](../../.ssot/ADR.md#adr-0141)): the operator's
 * description and source metadata, and nothing read from a document.
 *
 * **No value that moves with every index run** — no count and no date — so that the skill's digest changes only
 * when the description, the source list or the set of versions does.
 */
export interface ProjectScope {
  /** What the operator wrote; `null` when there is nothing but whitespace. */
  description: string | null;
  sources: ScopeSource[];
}

export interface ScopeSource {
  name: string;
  label: string;
  flavor: string;
  language: string | null;
  /**
   * The version labels of this source's documents in the live generation, which is what `search_docs` filters
   * on: not the source's `config.version`, which the next run stamps and the index may not carry yet.
   */
  versions: string[];
}

/**
 * The scope as one credential sees it: `sourceIds` is that credential's source scope
 * ([ADR-0133](../../.ssot/ADR.md#adr-0133)), filtered in SQL, so a source outside it cannot be told from one that
 * does not exist. `null` when the project is gone.
 */
export async function loadProjectScope(db: Db, project: Pick<ProjectRow, 'id'>, sourceIds: readonly string[] | null): Promise<ProjectScope | null> {
  // Re-read for the live generation and the current description, as `list_topics` does.
  const live = await getProjectById(db, project.id);
  if (!live) return null;
  const rows = await listSources(db, project.id, sourceIds);
  const versions = await listSourceDocumentVersions(db, project.id, live.liveGeneration, sourceIds);
  return {
    description: normalizeScopeDescription(live.scopeDescription),
    // Mount order, then name: sources created in one transaction (an import) share `created_at`, and the
    // database's order between them would be free to change the digest from one request to the next.
    sources: [...rows]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((row) => ({
        name: row.name,
        label: row.label,
        flavor: row.flavor,
        language: namedLanguageOf(row.config) ?? null,
        versions: versions.filter((v) => v.sourceId === row.id).map((v) => v.version),
      })),
  };
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** `list_topics`' source line, with the flavor where that line has the source type (ADR-0141 names the fields). */
function sourceLine({ name, label, flavor, language, versions }: ScopeSource): string {
  const title = oneLine(label);
  const releases = versions.length > 0 ? `, ${versions.length === 1 ? 'version' : 'versions'}: ${versions.map(oneLine).join(', ')}` : '';
  return `- ${name} (${flavor}${title ? `: ${title}` : ''}${language ? `, language: ${language}` : ''}${releases})`;
}

/** The scope as Markdown: the description (when there is one) and the sources, each with its versions. */
export function formatProjectScope(projectName: string, { description, sources }: ProjectScope): string {
  const blocks = [`# Scope of the ${projectName} documentation`];
  if (description !== null) blocks.push(description.replace(/\r\n?/g, '\n'));
  blocks.push('## Sources');
  if (sources.length === 0) {
    blocks.push('This endpoint lists no sources.');
  } else {
    blocks.push(
      'The first segment of a document path is the name of its source; narrow a `search_docs` call with `source` or `path_prefix`.',
      sources.map(sourceLine).join('\n'),
    );
  }
  if (sources.some((s) => s.versions.length > 0)) {
    blocks.push("Pass one of a source's versions to `search_docs` as `version`, or omit it to search all of them.");
  }
  return blocks.join('\n\n');
}
