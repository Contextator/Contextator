import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type AuthInfo, createMcpHandler, ProtocolErrorCode, type ServerContext } from '@modelcontextprotocol/server';
import { skillEntry } from '@modelcontextprotocol/server/ext/skills';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { loadConfig, PROJECT_NAME_RE } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import type { ProjectRow } from '../src/db/schema.js';
import {
  buildSkillMarkdown,
  createProjectSkillSource,
  SKILL_DESCRIPTION_MAX_CHARS,
  skillDescription,
  skillName,
  skillUri,
} from '../src/mcp/project-skill.js';
import { createProjectMcpServer, MAX_CACHE_TTL_MS } from '../src/mcp/server-factory.js';
import { TOOL_GUIDE } from '../src/mcp/tool-guide.js';
import { getProjectById } from '../src/services/projects.js';
import { listSources } from '../src/services/sources.js';
import { listSourceDocumentVersions } from '../src/services/vector-store.js';
import { SKILL_SCOPE } from './support/token-scope-inventory.js';

/**
 * The project's skill ([ADR-0141](../.ssot/ADR.md#adr-0141)): its name and frontmatter, what the source answers,
 * and — through the real factory and the SDK's modern handler — that the Skills extension and the low-level
 * resource handlers of `resources.ts` serve one server together. The database reads are stubbed.
 */

vi.mock('../src/services/projects.js', async (original) => ({ ...(await original<object>()), getProjectById: vi.fn() }));
vi.mock('../src/services/sources.js', async (original) => ({ ...(await original<object>()), listSources: vi.fn() }));
vi.mock('../src/services/vector-store.js', async (original) => ({ ...(await original<object>()), listSourceDocumentVersions: vi.fn() }));

const MODERN_VERSION = '2026-07-28';

const project = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'delivery_docs',
  documentCount: 1,
  chunkCount: 1,
  scopeDescription: 'Runbooks for delivery.',
  liveGeneration: 0,
  mcpAuth: 'open',
  status: 'idle',
  lastIndexedAt: null,
  queryLogEnabled: false,
} as unknown as ProjectRow;

const URI = 'skill://delivery-docs/SKILL.md';

const tmp = tmpdir();
const config = loadConfig({
  DATABASE_URL: 'postgres://unit:unit@localhost:5432/unit',
  ALLOWED_DOC_ROOTS: tmp,
  DATA_DIR: path.join(tmp, 'contextator-skill'),
  SECRET_KEY: '0'.repeat(64),
});
const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
const ctx = { db: {}, embeddings: {}, config, log, version: '0.0.0' } as unknown as AppContext;

const HANDBOOK = { name: 'handbook', label: '', flavor: 'plain', config: {}, createdAt: new Date('2026-01-01T00:00:00Z') };

beforeEach(() => {
  log.error.mockReset();
  log.warn.mockReset();
  vi.mocked(getProjectById).mockReset();
  vi.mocked(listSources).mockReset();
  vi.mocked(listSourceDocumentVersions).mockReset();
  vi.mocked(getProjectById).mockResolvedValue(project);
  vi.mocked(listSources).mockResolvedValue([HANDBOOK] as never);
  vi.mocked(listSourceDocumentVersions).mockResolvedValue([]);
});

const scoped = (ids: string[] | null): AuthInfo => ({
  token: 't',
  clientId: 't',
  scopes: [],
  extra: { tokenId: null, sourceScope: ids },
});
const call = (authInfo?: AuthInfo) => ({ http: authInfo ? { authInfo } : undefined }) as unknown as ServerContext;

/** The frontmatter as a YAML parser a host might use reads it. */
const frontmatterOf = (markdown: string): Record<string, unknown> => parseYaml(markdown.split('\n---\n')[0].slice(4)) as Record<string, unknown>;

describe('the skill name', () => {
  it.each([
    ['handbook', 'handbook'],
    ['a_b', 'a-b'],
    ['a__b--c_-d', 'a-b-c-d'],
    ['trailing_', 'trailing'],
    ['trailing-_-', 'trailing'],
    ['123', '123'],
    ['a'.repeat(63), 'a'.repeat(63)],
    [`a${'_'.repeat(62)}`, 'a'],
  ])('of the project %s is %s', (projectName, expected) => {
    expect(projectName).toMatch(PROJECT_NAME_RE);
    expect(skillName(projectName)).toBe(expected);
    expect(skillUri(projectName)).toBe(`skill://${expected}/SKILL.md`);
  });
});

describe('the skill description', () => {
  it('is the operator’s text on one line', () => {
    expect(skillDescription('p', 'Runbooks,\n\n  guides.')).toBe('Runbooks, guides.');
    // U+0085 is a control character `\s` does not cover: the words around it stay two.
    expect(skillDescription('p', 'Runbooks\u0085Guides\u0007\u0085 and more')).toBe('Runbooks Guides and more');
  });

  it('is a sentence naming the project when there is none', () => {
    expect(skillDescription('dispatch', null)).toContain('dispatch');
  });

  it('is cut at a word, or by code point when there is no word to cut at', () => {
    const cut = skillDescription('p', 'word '.repeat(200));
    expect(Array.from(cut).length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX_CHARS + 1);
    expect(cut.endsWith('word…')).toBe(true);
    const unbroken = skillDescription('p', '😀'.repeat(400));
    expect(unbroken).toBe(`${'😀'.repeat(SKILL_DESCRIPTION_MAX_CHARS)}…`);
  });
});

describe('the skill file', () => {
  it.each([
    'Plain.',
    'He said "no": a \\ backslash, a # hash and a: colon',
    "---\nname: forged\n---\n'quoted'",
    'Tabs\tand\u0085control\u0007characters and a line separator\u2028here',
    'A lone surrogate \ud800 and a pair 😀',
    'x'.repeat(2000),
  ])('is a valid skill for the SDK whatever the description holds: %j', async (description) => {
    for (const name of ['delivery_docs', '123', 'true', 'null', `${'a'.repeat(62)}_`]) {
      const markdown = buildSkillMarkdown(name, { description, sources: [] });
      const entry = await skillEntry(skillName(name), { 'SKILL.md': markdown });
      expect(entry.frontmatter.name).toBe(skillName(name));
      expect(frontmatterOf(markdown)).toEqual(entry.frontmatter);
    }
  });

  it('is the frontmatter, the scope and the tool guide', () => {
    const markdown = buildSkillMarkdown('delivery_docs', { description: 'Runbooks.', sources: [] });
    expect(markdown.startsWith('---\nname: "delivery-docs"\ndescription: "Runbooks."\n---\n\n# Scope of the delivery_docs documentation\n\n')).toBe(
      true,
    );
    expect(markdown.endsWith(`\n\n${TOOL_GUIDE}`)).toBe(true);
  });
});

describe('the skill source', () => {
  const source = createProjectSkillSource(ctx, project);

  it('reads the source scope off the call’s own authInfo, and falls back only without one', async () => {
    const withFallback = createProjectSkillSource(ctx, project, { fallbackScope: ['fallback'] });
    await withFallback.read(URI, call(scoped(['own'])));
    expect(listSources).toHaveBeenLastCalledWith(ctx.db, project.id, ['own']);
    await withFallback.read(URI, call(scoped(null)));
    expect(listSources).toHaveBeenLastCalledWith(ctx.db, project.id, null);
    await withFallback.read(URI, call());
    expect(listSources).toHaveBeenLastCalledWith(ctx.db, project.id, ['fallback']);
    expect(listSourceDocumentVersions).toHaveBeenLastCalledWith(ctx.db, project.id, 0, ['fallback']);
  });

  it('lists one skill whose digest and size are those of the file a read returns', async () => {
    const { skills, nextCursor } = await source.list({}, call());
    expect(nextCursor).toBeUndefined();
    expect(skills).toHaveLength(1);
    const file = await source.read(URI, call());
    const text = file && 'text' in file ? file.text : '';
    expect(skills[0].resources).toEqual([
      { uri: URI, digest: `sha256:${createHash('sha256').update(text).digest('hex')}`, size: Buffer.byteLength(text) },
    ]);
    expect(await source.get(URI, call())).toEqual(skills[0]);
  });

  it('serves no other URI and no cursor', async () => {
    for (const uri of ['skill://delivery_docs/SKILL.md', 'skill://delivery-docs/other.md', 'skill://other/SKILL.md']) {
      expect(await source.get(uri, call())).toBeUndefined();
      expect(await source.read(uri, call())).toBeUndefined();
    }
    await expect(source.list({ cursor: 'x' }, call())).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
  });

  it('answers a failed read without the database’s message', async () => {
    vi.mocked(listSources).mockRejectedValue(new Error('relation "document_sources" does not exist'));
    await expect(source.list({}, call())).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError, message: 'skills/list failed' });
    expect(log.error).toHaveBeenCalled();
  });
});

/** The parts of a JSON-RPC answer these tests read; which fields a result has depends on the method. */
interface Reply {
  result: {
    capabilities: { extensions?: unknown; resources?: unknown };
    resourceTemplates: Array<{ uriTemplate: string }>;
    contents: unknown[];
    skills: Array<{ uri: string }>;
    cacheScope?: string;
    ttlMs?: number;
  };
  error: { code: number; data?: unknown };
}

/** One 2026-07-28 request through the SDK's own handler to the server the factory builds. */
async function modern(method: string, params: Record<string, unknown> = {}, authInfo?: AuthInfo, served: ProjectRow = project): Promise<Reply> {
  const handler = createMcpHandler(({ era, authInfo: auth }) => createProjectMcpServer(ctx, { project: served, era, auth }), { legacy: 'reject' });
  try {
    const response = await handler.fetch(
      new Request('http://localhost/mcp/delivery_docs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN_VERSION,
          'mcp-method': method,
          ...(typeof params.uri === 'string' && method === 'resources/read' ? { 'mcp-name': params.uri } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} },
          },
        }),
      }),
      { authInfo },
    );
    const text = await response.text();
    const payload = response.headers.get('content-type')?.includes('text/event-stream')
      ? (text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .pop() as string)
      : text;
    return JSON.parse(payload) as Reply;
  } finally {
    await handler.close();
  }
}

describe('the factory’s server in the modern era', () => {
  it('declares the extension and lists both URI templates', async () => {
    const discover = await modern('server/discover');
    expect(discover.result.capabilities.extensions).toEqual({ 'io.modelcontextprotocol/skills': {} });
    expect(discover.result.capabilities.resources).toEqual({ listChanged: false });
    const templates = await modern('resources/templates/list');
    expect(templates.result.resourceTemplates.map((t) => t.uriTemplate)).toEqual(['contextator://delivery_docs/{+path}', 'skill://{+path}']);
  });

  it('reads the skill file through the resource handler, and a contextator:// miss stays a miss', async () => {
    const read = await modern('resources/read', { uri: URI });
    expect(read.result.contents).toEqual([{ uri: URI, mimeType: 'text/markdown', text: expect.stringContaining('Runbooks for delivery.') }]);
    for (const uri of ['skill://delivery-docs/nope.md', 'contextator://elsewhere/handbook/guide.md']) {
      const miss = await modern('resources/read', { uri });
      expect(miss.error).toMatchObject({ code: -32602, data: { uri } });
    }
  });

  it('answers skills/list and skills/get, `private` for a scoped credential and `public` on an open project otherwise', async () => {
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: URI }],
      ['resources/read', { uri: URI }],
    ] as const) {
      expect((await modern(method, params)).result.cacheScope, method).toBe('public');
      expect((await modern(method, params, scoped(['a']))).result.cacheScope, method).toBe('private');
    }
    const list = await modern('skills/list', {}, scoped(['a']));
    expect(list.result.skills.map((s) => s.uri)).toEqual([URI]);
    expect(listSources).toHaveBeenLastCalledWith(ctx.db, project.id, ['a']);
    expect((await modern('skills/get', { uri: 'skill://other/SKILL.md' })).error.code).toBe(-32602);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('gives the entry no lifetime, and the file the project’s: a reused entry would carry an old digest', async () => {
    const indexed = { ...project, lastIndexedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) };
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: URI }],
    ] as const) {
      expect((await modern(method, params, undefined, indexed)).result, method).toMatchObject({ ttlMs: 0, cacheScope: 'public' });
      expect((await modern(method, params, scoped(['a']), indexed)).result, method).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
    }
    expect((await modern('resources/read', { uri: URI }, undefined, indexed)).result.ttlMs).toBe(MAX_CACHE_TTL_MS);
  });

  it('names each skill path in the token scope inventory', () => {
    expect(Object.keys(SKILL_SCOPE).sort()).toEqual(['skill file read', 'skills/get', 'skills/list']);
    expect(Object.values(SKILL_SCOPE).every((d) => d.applies)).toBe(true);
  });
});

describe('the factory’s server in the legacy era', () => {
  it('declares no extension and no skill', () => {
    const server = createProjectMcpServer(ctx, { project, era: 'legacy' });
    expect(server.server.getCapabilities().extensions).toBeUndefined();
    expect(server.server.getCapabilities().resources).toEqual({ listChanged: false });
  });
});
