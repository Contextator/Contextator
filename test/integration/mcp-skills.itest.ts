import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from '@modelcontextprotocol/client';
import { SkillsClient, SkillVerificationError } from '@modelcontextprotocol/client/ext/skills';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { PROJECT_NAME_RE } from '../../src/config.js';
import { documentSources, documents, projects, type ProjectRow } from '../../src/db/schema.js';
import { documentUri } from '../../src/mcp/resources.js';
import { createMcpToken } from '../../src/services/auth/mcp-tokens.js';
import { applySchema, createTestDatabase, dropTestDatabase, type TestDatabase } from './support/postgres.js';
import { seedDocument, seedProject, startMcpInstance, type LiveInstance } from './support/mcp-instance.js';

/**
 * The project skill ([ADR-0141](../../.ssot/ADR.md#adr-0141)) over the real MCP router against a real PostgreSQL:
 * which era declares the Skills extension (SEP-2640), what the one skill says and to whom, and when its digest
 * moves. The 2026-07-28 requests are raw JSON-RPC, so that no client cache stands between a change and its answer;
 * one test drives the SDK's own skills client, which verifies the digest and the frontmatter as a host would.
 */

const baseUrl = inject('postgresBaseUrl');
const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSION = '2025-11-25';
const EXTENSION = 'io.modelcontextprotocol/skills';
const DESCRIPTION = 'Operations handbook of the delivery pipeline: runbooks and on-call guides.';
/** 63 characters, the longest a project name may be. */
const LONG_NAME = `a${'_'.repeat(30)}${'b'.repeat(32)}`;
const URI = 'skill://skills-main/SKILL.md';

const GUIDE = `# Delivery guide

## Install

BODY-TEXT-MARKER: install the package from the registry before anything else.
`;

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: Array<{ uri: string; digest: string; size: number }>;
}

/** The fields of a result these tests read; which of them are there depends on the method. */
interface McpResult {
  capabilities: { extensions?: unknown; resources?: unknown };
  skills: SkillEntry[];
  skill: SkillEntry;
  contents: Array<{ text: string }>;
  content: Array<{ text: string }>;
  isError?: boolean;
  resources: Array<{ uri: string }>;
  resourceTemplates: Array<{ uriTemplate: string }>;
  cacheScope?: string;
  ttlMs?: number;
}

interface JsonRpcReply {
  result?: McpResult;
  error?: { code: number; message: string; data?: unknown };
}

let database: TestDatabase;
let live: LiveInstance;
let root: string;
let main: ProjectRow;
let scopedToken: string;
let wholeToken: string;

const endpoint = (name: string) => `${live.origin}/mcp/${name}`;

/** The last SSE event of an answer, or its JSON body. */
async function parse(res: Response): Promise<JsonRpcReply> {
  const text = await res.text();
  const payload = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .pop()
    : text;
  return payload ? (JSON.parse(payload) as JsonRpcReply) : {};
}

async function modern(
  method: string,
  params: Record<string, unknown> = {},
  { project = 'skills-main', token }: { project?: string; token?: string } = {},
): Promise<JsonRpcReply & { status: number }> {
  const res = await fetch(endpoint(project), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN_VERSION,
      'mcp-method': method,
      ...(method === 'resources/read' ? { 'mcp-name': String(params.uri) } : {}),
      ...(method === 'tools/call' ? { 'mcp-name': String(params.name) } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} } },
    }),
  });
  return { status: res.status, ...(await parse(res)) };
}

/** The one skill of a project's endpoint. */
async function onlySkill(options: { project?: string; token?: string } = {}): Promise<SkillEntry> {
  const reply = await modern('skills/list', {}, { token: wholeToken, ...options });
  expect(reply.error).toBeUndefined();
  const skills = reply.result?.skills ?? [];
  expect(skills).toHaveLength(1);
  return skills[0];
}

async function readText(uri: string, options: { project?: string; token?: string } = {}): Promise<string> {
  const reply = await modern('resources/read', { uri }, { token: wholeToken, ...options });
  expect(reply.error).toBeUndefined();
  return reply.result?.contents[0].text ?? '';
}

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** A legacy-era session: `initialize`, then one request, then the session is ended. */
async function legacy(method: string, params: Record<string, unknown> = {}): Promise<{ initialize: JsonRpcReply; reply: JsonRpcReply }> {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${wholeToken}` };
  const post = (session: string | null, body: Record<string, unknown>) =>
    fetch(endpoint('skills-main'), {
      method: 'POST',
      headers: session ? { ...headers, 'mcp-session-id': session, 'mcp-protocol-version': LEGACY_VERSION } : headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
  const opened = await post(null, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'skills-itest', version: '0.0.0' } },
  });
  const session = opened.headers.get('mcp-session-id');
  expect(session).toBeTruthy();
  const initialize = await parse(opened);
  await (await post(session, { method: 'notifications/initialized' })).text();
  const reply = await parse(await post(session, { id: 2, method, params }));
  await fetch(endpoint('skills-main'), { method: 'DELETE', headers: { ...headers, 'mcp-session-id': session ?? '' } });
  return { initialize, reply };
}

beforeAll(async () => {
  database = await createTestDatabase(baseUrl, 'mcp_skills');
  await applySchema(database);
  root = await mkdtemp(path.join(tmpdir(), 'contextator-mcp-skills-'));

  const seeded = await seedProject(database.db, 'skills-main', { path: 'handbook/guide.md', body: GUIDE });
  const [wiki] = await database.db
    .insert(documentSources)
    .values({
      projectId: seeded.id,
      type: 'local',
      name: 'wiki',
      label: 'Engineering wiki',
      flavor: 'obsidian',
      config: { path: '/docs', extensions: ['md'], language: 'english' },
    })
    .returning();
  await seedDocument(database.db, seeded.id, wiki.id, 'wiki/notes.md', '# Notes\n\nRelease checklist.\n');
  const [updated] = await database.db
    .update(projects)
    .set({ mcpAuth: 'token', scopeDescription: DESCRIPTION, documentCount: 2, lastIndexedAt: new Date(Date.now() - 60_000) })
    .where(eq(projects.id, seeded.id))
    .returning();
  main = updated;

  await seedProject(database.db, 'a_b', { path: 'handbook/guide.md', body: GUIDE });
  await seedProject(database.db, LONG_NAME, { path: 'handbook/guide.md', body: GUIDE });

  live = await startMcpInstance(database, { dataDir: path.join(root, '.data'), docRoot: root });
  wholeToken = (await createMcpToken(database.db, main.id, 'whole project', null)).token;
  scopedToken = (await createMcpToken(database.db, main.id, 'handbook only', null, null, null, ['handbook'])).token;
}, 180_000);

afterAll(async () => {
  await live?.close();
  await dropTestDatabase(baseUrl, database);
  await rm(root, { recursive: true, force: true });
});

describe('which era is told about skills', () => {
  it('the modern server/discover declares the extension', async () => {
    const reply = await modern('server/discover', {}, { token: wholeToken });
    expect(reply.result?.capabilities.extensions).toEqual({ [EXTENSION]: {} });
  });

  it('the legacy initialize does not, and serves no skill method or file', async () => {
    const list = await legacy('skills/list');
    expect(list.initialize.result?.capabilities.extensions).toBeUndefined();
    expect(list.initialize.result?.capabilities.resources).toEqual({ listChanged: false });
    expect(list.reply.error?.code).toBe(-32601);
    expect((await legacy('resources/read', { uri: URI })).reply.error?.code).toBe(-32602);
    const templates = (await legacy('resources/templates/list')).reply.result?.resourceTemplates;
    expect(templates?.map((t) => t.uriTemplate)).toEqual(['contextator://skills-main/{+path}']);
  });
});

describe('the one skill', () => {
  it('is listed alone, with the digest and size of the file a read returns', async () => {
    const skill = await onlySkill();
    expect(skill.uri).toBe(URI);
    expect(skill.frontmatter).toEqual({ name: 'skills-main', description: DESCRIPTION });
    const text = await readText(URI);
    expect(skill.resources).toEqual([{ uri: URI, digest: sha256(text), size: Buffer.byteLength(text) }]);
    expect((await modern('skills/get', { uri: URI }, { token: wholeToken })).result?.skill).toEqual(skill);
  });

  it('has the description, the sources and the tool guide in its body, and no document text or count', async () => {
    const text = await readText(URI);
    expect(text).toContain(DESCRIPTION);
    expect(text).toContain('- handbook (plain)\n- wiki (obsidian: Engineering wiki, language: english)');
    expect(text).toContain('# Using Contextator documentation tools');
    expect(text).not.toContain('BODY-TEXT-MARKER');
    expect(text).not.toContain('indexed chunks');
  });

  it('passes the SDK skills client’s own verification', async () => {
    const client = new ModernClient({ name: 'skills-itest', version: '0.0.0' }, { versionNegotiation: { mode: { pin: MODERN_VERSION } } });
    await client.connect(
      new ModernTransport(new URL(endpoint('skills-main')), { requestInit: { headers: { authorization: `Bearer ${wholeToken}` } } }),
    );
    try {
      const skills = new SkillsClient(client);
      expect(skills.supported).toBe(true);
      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      const file = await skills.read(listing.skills[0]);
      expect(file.verified).toBe(true);
      expect(file.text).toContain(DESCRIPTION);
    } finally {
      await client.close();
    }
  });

  it.each([
    ['a_b', 'a-b'],
    [LONG_NAME, `a-${'b'.repeat(32)}`],
  ])('has a valid name on the project %s', async (project, name) => {
    expect(project).toMatch(PROJECT_NAME_RE);
    // Both are `open`, so no token is presented.
    const skill = await onlySkill({ project, token: undefined });
    expect(skill.frontmatter.name).toBe(name);
    expect(skill.uri).toBe(`skill://${name}/SKILL.md`);
    expect(await readText(skill.uri, { project, token: undefined })).toContain('- handbook (plain)');
  });

  it('is served without the scope paragraph when nobody has described the project', async () => {
    const skill = await onlySkill({ project: 'a_b', token: undefined });
    expect(skill.frontmatter.description).toContain('a_b');
    expect(await readText(skill.uri, { project: 'a_b', token: undefined })).toContain('# Scope of the a_b documentation\n\n## Sources\n\n');
  });
});

describe('the credential', () => {
  it('a scoped token sees only its own source, and its answers are private', async () => {
    const text = await readText(URI, { token: scopedToken });
    expect(text).toContain('- handbook (plain)');
    expect(text).not.toContain('wiki');
    expect(await readText(URI)).toContain('wiki');
    expect((await onlySkill({ token: scopedToken })).resources[0].digest).toBe(sha256(text));
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: URI }],
      ['resources/read', { uri: URI }],
    ] as const) {
      expect((await modern(method, params, { token: scopedToken })).result?.cacheScope, method).toBe('private');
    }
  });

  it('a scoped answer on an open project is private too, and the anonymous one public', async () => {
    await database.db.update(projects).set({ mcpAuth: 'open' }).where(eq(projects.id, main.id));
    try {
      expect((await modern('skills/list', {}, { token: scopedToken })).result?.cacheScope).toBe('private');
      const anonymous = await modern('skills/list');
      expect(anonymous.result?.cacheScope).toBe('public');
      expect(anonymous.result?.ttlMs).toBe(0);
    } finally {
      await database.db.update(projects).set({ mcpAuth: 'token' }).where(eq(projects.id, main.id));
    }
  });

  it('a request with none is a 401 on a `token` project', async () => {
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: URI }],
      ['resources/read', { uri: URI }],
    ] as const) {
      expect((await modern(method, params)).status, method).toBe(401);
    }
  });
});

describe('the digest', () => {
  const digest = async () => (await onlySkill()).resources[0].digest;

  it('stays through a re-index and moves with the description', async () => {
    const before = await digest();

    // What a re-index writes: a changed file in the live generation, then the project's counts and run time.
    const [wiki] = await database.db.select().from(documentSources).where(eq(documentSources.name, 'wiki'));
    await seedDocument(database.db, main.id, wiki.id, 'wiki/notes.md', '# Notes\n\nRelease checklist, revised.\n');
    await database.db.update(projects).set({ documentCount: 2, chunkCount: 40, lastIndexedAt: new Date() }).where(eq(projects.id, main.id));
    expect(await digest()).toBe(before);

    await database.db.update(projects).set({ scopeDescription: 'Only the incident archive.' }).where(eq(projects.id, main.id));
    const described = await digest();
    expect(described).not.toBe(before);
    expect((await onlySkill()).frontmatter.description).toBe('Only the incident archive.');

    await database.db.update(projects).set({ scopeDescription: DESCRIPTION }).where(eq(projects.id, main.id));
    expect(await digest()).toBe(before);
  });
});

describe('what a client may reuse', () => {
  const describeAs = (scopeDescription: string) => database.db.update(projects).set({ scopeDescription }).where(eq(projects.id, main.id));

  it('is never the entry, and may be the file for as long as the project’s hint says', async () => {
    // Indexed a day ago: the project's hint is at its one-hour ceiling.
    await database.db
      .update(projects)
      .set({ lastIndexedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(projects.id, main.id));
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: URI }],
    ] as const) {
      expect((await modern(method, params, { token: wholeToken })).result, method).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
    }
    expect((await modern('resources/read', { uri: URI }, { token: wholeToken })).result?.ttlMs).toBe(3_600_000);
  });

  it('a file the SDK client cached is refetched when a new entry lists another; an entry held across an edit fails', async () => {
    await database.db
      .update(projects)
      .set({ lastIndexedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(projects.id, main.id));
    const client = new ModernClient({ name: 'skills-cache-itest', version: '0.0.0' }, { versionNegotiation: { mode: { pin: MODERN_VERSION } } });
    await client.connect(
      new ModernTransport(new URL(endpoint('skills-main')), { requestInit: { headers: { authorization: `Bearer ${wholeToken}` } } }),
    );
    try {
      const skills = new SkillsClient(client);
      const first = (await skills.list()).skills[0];
      expect((await skills.read(first)).verified).toBe(true);

      await describeAs('Only the incident archive.');
      const second = (await skills.list()).skills[0];
      expect(second.resources).not.toEqual(first.resources);
      // The client still holds the old file: a `resources/read` within its `ttlMs` answers from the cache.
      const cached = await client.readResource({ uri: URI });
      expect((cached.contents[0] as { text: string }).text).toContain(DESCRIPTION);
      // The skills client verifies it against the new entry, sees it came from the cache and reads it again.
      const file = await skills.read(second);
      expect(file.verified).toBe(true);
      expect(file.text).toContain('Only the incident archive.');

      // The other order, which no lifetime closes: the entry is older than the file.
      await describeAs(DESCRIPTION);
      await expect(skills.read(second, undefined, { cacheMode: 'refresh' })).rejects.toBeInstanceOf(SkillVerificationError);
    } finally {
      await describeAs(DESCRIPTION);
      await client.close();
    }
  });
});

describe('the versions of the sources', () => {
  it('are written beside their own source, as `search_docs` takes them, and move the digest', async () => {
    const before = (await onlySkill()).resources[0].digest;
    // Only this project's rows: the other two projects hold a `handbook/guide.md` of their own.
    const ofMain = (relativePath: string) => and(eq(documents.projectId, main.id), eq(documents.relativePath, relativePath));
    await database.db.update(documents).set({ version: 'v1' }).where(ofMain('handbook/guide.md'));
    await database.db.update(documents).set({ version: 'v2' }).where(ofMain('wiki/notes.md'));
    // The operator has since set another release on the source; no run has stamped it, so no search accepts it.
    await database.db
      .update(documentSources)
      .set({ config: { path: '/docs', extensions: ['md'], version: 'v9-next' } })
      .where(and(eq(documentSources.projectId, main.id), eq(documentSources.name, 'handbook')));
    try {
      const whole = await readText(URI);
      expect(whole).toContain('- handbook (plain, version: v1)\n- wiki (obsidian: Engineering wiki, language: english, version: v2)');
      expect(whole).not.toContain('v9-next');
      expect((await onlySkill()).resources[0].digest).toBe(sha256(whole));
      expect(sha256(whole)).not.toBe(before);

      // What the skill names beside a source is what a search of that source accepts, and nothing else is.
      const search = (source: string, version: string) =>
        modern('tools/call', { name: 'search_docs', arguments: { query: 'release checklist', source, version } }, { token: wholeToken });
      const accepted = await search('wiki', 'v2');
      expect(accepted.result?.isError).toBeFalsy();
      expect(accepted.result?.content[0].text).toContain('wiki/notes.md');
      const notYetIndexed = await search('handbook', 'v9-next');
      expect(notYetIndexed.result?.isError).toBe(true);
      expect(notYetIndexed.result?.content[0].text).toContain('has no documents at version "v9-next"');

      // The version of the source outside the scope appears nowhere in the scoped file.
      const scoped = await readText(URI, { token: scopedToken });
      expect(scoped).toContain('- handbook (plain, version: v1)');
      expect(scoped).not.toContain('v2');
      expect((await onlySkill({ token: scopedToken })).resources[0].digest).toBe(sha256(scoped));
    } finally {
      await database.db.update(documents).set({ version: '' }).where(eq(documents.projectId, main.id));
      await database.db
        .update(documentSources)
        .set({ config: { path: '/docs', extensions: ['md'] } })
        .where(and(eq(documentSources.projectId, main.id), eq(documentSources.name, 'handbook')));
    }
    expect((await onlySkill()).resources[0].digest).toBe(before);
  });
});

describe('contextator:// resources beside the skill', () => {
  it('are listed and read as before, and a skill is not among the listed ones', async () => {
    const list = await modern('resources/list', {}, { token: wholeToken });
    const uris = list.result?.resources.map((r) => r.uri);
    expect(uris).toEqual([documentUri(main.name, 'handbook/guide.md'), documentUri(main.name, 'wiki/notes.md')]);
    expect(await readText(documentUri(main.name, 'handbook/guide.md'))).toBe(GUIDE);
    const templates = await modern('resources/templates/list', {}, { token: wholeToken });
    expect(templates.result?.resourceTemplates.map((t) => t.uriTemplate)).toEqual(['contextator://skills-main/{+path}', 'skill://{+path}']);
    for (const uri of ['skill://other/SKILL.md', 'skill://skills-main/nope.md', documentUri(main.name, 'handbook/nope.md')]) {
      expect((await modern('resources/read', { uri }, { token: wholeToken })).error, uri).toMatchObject({ code: -32602, data: { uri } });
    }
  });
});
