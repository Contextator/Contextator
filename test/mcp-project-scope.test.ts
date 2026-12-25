import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client.js';
import { formatProjectScope, loadProjectScope, type ProjectScope } from '../src/mcp/project-scope.js';
import { getProjectById } from '../src/services/projects.js';
import { listSources } from '../src/services/sources.js';
import { listSourceDocumentVersions } from '../src/services/vector-store.js';

/**
 * A project's scope as the skill tells it ([ADR-0141](../.ssot/ADR.md#adr-0141)): which reads are made with the
 * credential's source scope, and the text made of them. The SQL behind the three reads is held by the
 * integration suites; here they are stubbed.
 */

vi.mock('../src/services/projects.js', async (original) => ({ ...(await original<object>()), getProjectById: vi.fn() }));
vi.mock('../src/services/sources.js', async (original) => ({ ...(await original<object>()), listSources: vi.fn() }));
vi.mock('../src/services/vector-store.js', async (original) => ({ ...(await original<object>()), listSourceDocumentVersions: vi.fn() }));

const db = {} as Db;
const project = { id: 'project-1' };

const source = (name: string, over: Record<string, unknown> = {}) => ({
  id: `id-${name}`,
  name,
  label: '',
  flavor: 'plain',
  config: {},
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

beforeEach(() => {
  vi.mocked(getProjectById).mockReset();
  vi.mocked(listSources).mockReset();
  vi.mocked(listSourceDocumentVersions).mockReset();
  vi.mocked(getProjectById).mockResolvedValue({ scopeDescription: '  Runbooks.  ', liveGeneration: 3 } as never);
  vi.mocked(listSources).mockResolvedValue([] as never);
  vi.mocked(listSourceDocumentVersions).mockResolvedValue([]);
});

describe('loadProjectScope', () => {
  it('hands the credential’s source scope to both reads, on the live generation', async () => {
    await loadProjectScope(db, project, ['a', 'b']);
    expect(listSources).toHaveBeenCalledWith(db, 'project-1', ['a', 'b']);
    expect(listSourceDocumentVersions).toHaveBeenCalledWith(db, 'project-1', 3, ['a', 'b']);
  });

  it('keeps the metadata of a source and nothing else of the row', async () => {
    vi.mocked(listSources).mockResolvedValue([
      source('handbook', { label: 'Operations', flavor: 'obsidian', config: { language: 'english', path: '/srv/secret' }, secretEnc: 'x' }),
    ] as never);
    expect(await loadProjectScope(db, project, null)).toEqual({
      description: 'Runbooks.',
      sources: [{ name: 'handbook', label: 'Operations', flavor: 'obsidian', language: 'english', versions: [] }],
    });
  });

  it('gives each source the versions of its own documents, and not the configured one the index may not carry yet', async () => {
    vi.mocked(listSources).mockResolvedValue([source('handbook', { config: { version: 'v9-next' } }), source('wiki'), source('archive')] as never);
    vi.mocked(listSourceDocumentVersions).mockResolvedValue([
      { sourceId: 'id-handbook', version: 'v1' },
      { sourceId: 'id-wiki', version: 'v2' },
      { sourceId: 'id-handbook', version: 'v3' },
    ]);
    const scope = await loadProjectScope(db, project, null);
    expect(Object.fromEntries(scope?.sources.map((s) => [s.name, s.versions]) ?? [])).toEqual({
      archive: [],
      handbook: ['v1', 'v3'],
      wiki: ['v2'],
    });
  });

  it('orders sources by mount time and then by name, so that a tie cannot reorder the file between requests', async () => {
    const later = new Date('2026-02-01T00:00:00Z');
    vi.mocked(listSources).mockResolvedValue([source('zeta', { createdAt: later }), source('beta'), source('alpha')] as never);
    const scope = await loadProjectScope(db, project, null);
    expect(scope?.sources.map((s) => s.name)).toEqual(['alpha', 'beta', 'zeta']);
  });

  it('reads a description of only whitespace as none, and a project that is gone as no scope', async () => {
    vi.mocked(getProjectById).mockResolvedValue({ scopeDescription: ' \n ', liveGeneration: 0 } as never);
    expect((await loadProjectScope(db, project, null))?.description).toBeNull();
    vi.mocked(getProjectById).mockResolvedValue(undefined);
    expect(await loadProjectScope(db, project, null)).toBeNull();
  });
});

describe('formatProjectScope', () => {
  const scope: ProjectScope = {
    description: 'Runbooks and on-call guides.\r\n\r\nThe incident archive.',
    sources: [
      { name: 'handbook', label: 'Operations\nhandbook', flavor: 'plain', language: 'english', versions: ['v1'] },
      { name: 'wiki', label: '', flavor: 'obsidian', language: null, versions: ['v2', 'v3'] },
      { name: 'archive', label: '', flavor: 'plain', language: null, versions: [] },
    ],
  };

  it('writes the description, the path rule and one line per source with that source’s versions', () => {
    expect(formatProjectScope('dispatch', scope)).toBe(
      [
        '# Scope of the dispatch documentation',
        'Runbooks and on-call guides.\n\nThe incident archive.',
        '## Sources',
        'The first segment of a document path is the name of its source; narrow a `search_docs` call with `source` or `path_prefix`.',
        '- handbook (plain: Operations handbook, language: english, version: v1)\n- wiki (obsidian, versions: v2, v3)\n- archive (plain)',
        "Pass one of a source's versions to `search_docs` as `version`, or omit it to search all of them.",
      ].join('\n\n'),
    );
  });

  it('leaves out the scope paragraph without a description, and the version sentence without any version', () => {
    expect(formatProjectScope('dispatch', { description: null, sources: [] })).toBe(
      '# Scope of the dispatch documentation\n\n## Sources\n\nThis endpoint lists no sources.',
    );
    const unversioned = [{ name: 'handbook', label: '', flavor: 'plain', language: null, versions: [] }];
    expect(formatProjectScope('dispatch', { description: null, sources: unversioned })).not.toContain('version');
  });
});
