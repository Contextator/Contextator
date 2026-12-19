import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { SESSION_COOKIE } from '../../src/auth/cookies.js';
import type { Config } from '../../src/config.js';
import { auditEvents, projects, type ProjectRow } from '../../src/db/schema.js';
import { createSession } from '../../src/services/auth/sessions.js';
import { setMemberRole } from '../../src/services/auth/memberships.js';
import { createUser } from '../../src/services/auth/users.js';
import { SCOPE_DESCRIPTION_MAX } from '../../src/services/projects.js';
import { exportProject } from '../../src/services/transfer/export.js';
import { importProject } from '../../src/services/transfer/import.js';
import { seedProject, startMcpInstance, STUB_MODEL_ID, type LiveInstance } from './support/mcp-instance.js';
import { applySchema, createTestDatabase, dropTestDatabase, TEST_EMBEDDING_DIMENSIONS, type TestDatabase } from './support/postgres.js';

/**
 * A project's scope description ([ADR-0141](../../.ssot/ADR.md#adr-0141)) through the real admin routes
 * against a real PostgreSQL: set, read back, clear, the length ceiling, who may write it, what the
 * audit row holds (lengths, never the text), and that an export carries it into an import.
 */

const baseUrl = inject('postgresBaseUrl');
// A cookie session's writes must look like the dashboard's ([ADR-0055](../../.ssot/ADR.md#adr-0055)).
const SAME_SITE = { 'sec-fetch-site': 'same-origin' };
const PASSWORD = 'a-long-enough-password-1!';
const DESCRIPTION = 'Operations handbook for the delivery pipeline: runbooks, on-call guides and the incident archive.';

let database: TestDatabase;
let live: LiveInstance;
let root: string;
let project: ProjectRow;
let adminCookie: string;
let viewerCookie: string;

const patch = (cookie: string, payload: unknown) =>
  live.app.inject({
    method: 'PATCH',
    url: `/api/projects/${project.id}/scope-description`,
    cookies: { [SESSION_COOKIE]: cookie },
    headers: SAME_SITE,
    payload: payload as object,
  });

const readProject = async () => {
  const res = await live.app.inject({ method: 'GET', url: `/api/projects/${project.id}`, cookies: { [SESSION_COOKIE]: adminCookie } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { scopeDescription: string | null };
};

beforeAll(async () => {
  database = await createTestDatabase(baseUrl, 'project_scope_description');
  await applySchema(database);
  root = await mkdtemp(path.join(tmpdir(), 'contextator-scope-'));
  project = await seedProject(database.db, 'handbook', { path: 'handbook/guide.md', body: '# Guide\n\n## Install\n\nInstall the package first.\n' });

  const admin = await createUser(database.db, { username: 'scope-admin', role: 'admin', password: PASSWORD });
  adminCookie = (await createSession(database.db, admin.id, 1, { userAgent: 'probe' })).token;
  const viewer = await createUser(database.db, { username: 'scope-viewer', role: 'member', password: PASSWORD });
  await setMemberRole(database.db, project.id, viewer.id, 'viewer', null);
  viewerCookie = (await createSession(database.db, viewer.id, 1, { userAgent: 'probe' })).token;

  live = await startMcpInstance(database, { dataDir: path.join(root, '.data'), docRoot: root });
});

afterAll(async () => {
  await live?.close();
  await dropTestDatabase(baseUrl, database);
  await rm(root, { recursive: true, force: true });
});

describe('PATCH /api/projects/:id/scope-description', () => {
  it('is empty on a project nobody has described', async () => {
    expect(project.scopeDescription).toBeNull();
    expect((await readProject()).scopeDescription).toBeNull();
  });

  it('sets the description and reads it back, trimmed', async () => {
    const res = await patch(adminCookie, { scopeDescription: `  ${DESCRIPTION}\n` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ scopeDescription: DESCRIPTION });
    expect((await readProject()).scopeDescription).toBe(DESCRIPTION);

    const list = await live.app.inject({ method: 'GET', url: '/api/projects', cookies: { [SESSION_COOKIE]: adminCookie } });
    const row = (list.json() as Array<{ id: string; scopeDescription: string | null }>).find((p) => p.id === project.id);
    expect(row?.scopeDescription).toBe(DESCRIPTION);
  });

  it('records the length before and after in the audit row, and never the text', async () => {
    await live.ctx.audit.settled();
    const rows = await database.db.select().from(auditEvents).where(eq(auditEvents.action, 'PATCH /api/projects/:id/scope-description'));
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).toEqual({ lengthFrom: 0, lengthTo: DESCRIPTION.length });
    expect(JSON.stringify(rows[0])).not.toContain('Operations handbook');
  });

  it('measures the ceiling on the stored text: 2000 characters and a trailing newline are accepted', async () => {
    const res = await patch(adminCookie, { scopeDescription: `${'y'.repeat(SCOPE_DESCRIPTION_MAX)}\n` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await readProject()).scopeDescription).toBe('y'.repeat(SCOPE_DESCRIPTION_MAX));
    const over = await patch(adminCookie, { scopeDescription: `${'y'.repeat(SCOPE_DESCRIPTION_MAX + 1)}\n` });
    expect(over.statusCode).toBe(400);
  });

  it('refuses a description over the ceiling with a 400 and leaves the stored one alone', async () => {
    const atLimit = await patch(adminCookie, { scopeDescription: 'x'.repeat(SCOPE_DESCRIPTION_MAX) });
    expect(atLimit.statusCode, atLimit.body).toBe(200);

    const over = await patch(adminCookie, { scopeDescription: 'x'.repeat(SCOPE_DESCRIPTION_MAX + 1) });
    expect(over.statusCode).toBe(400);
    expect((await readProject()).scopeDescription).toBe('x'.repeat(SCOPE_DESCRIPTION_MAX));

    const wrongShape = await patch(adminCookie, { scopeDescription: 7 });
    expect(wrongShape.statusCode).toBe(400);
    const unknownKey = await patch(adminCookie, { scopeDescription: 'a', extra: true });
    expect(unknownKey.statusCode).toBe(400);
  });

  it('refuses a viewer with a 403, and the description is unchanged', async () => {
    const res = await patch(viewerCookie, { scopeDescription: 'a viewer was here' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).not.toBe('csrf_blocked');
    expect((await readProject()).scopeDescription).toBe('x'.repeat(SCOPE_DESCRIPTION_MAX));
  });

  it('answers 404 for a project that does not exist', async () => {
    const res = await live.app.inject({
      method: 'PATCH',
      url: '/api/projects/3f2504e0-4f89-41d3-9a0c-0305e82c3301/scope-description',
      cookies: { [SESSION_COOKIE]: adminCookie },
      headers: SAME_SITE,
      payload: { scopeDescription: 'nobody home' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('clears it with null, and treats only whitespace as cleared too', async () => {
    const cleared = await patch(adminCookie, { scopeDescription: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toEqual({ scopeDescription: null });
    expect((await readProject()).scopeDescription).toBeNull();

    await patch(adminCookie, { scopeDescription: DESCRIPTION });
    const blank = await patch(adminCookie, { scopeDescription: '   \n ' });
    expect(blank.statusCode, blank.body).toBe(200);
    expect((await readProject()).scopeDescription).toBeNull();
  });
});

describe('export and import', () => {
  const config = (): Config => ({ ...live.ctx.config, EMBEDDING_DIMENSIONS: TEST_EMBEDDING_DIMENSIONS }) as Config;
  const embeddings = { id: STUB_MODEL_ID, dimensions: TEST_EMBEDDING_DIMENSIONS };

  const roundTrip = async (name: string) => {
    const [current] = await database.db.select().from(projects).where(eq(projects.id, project.id));
    const result = await exportProject({ db: database.db, config: config(), product: { name: 'contextator', version: '0.0.0-test' } }, current);
    const archive = path.join(root, `${name}.tar.gz`);
    await pipeline(result.stream, createWriteStream(archive));
    await result.cleanup();
    const report = await importProject({ db: database.db, config: config(), embeddings }, archive, name);
    const [landed] = await database.db.select().from(projects).where(eq(projects.id, report.projectId));
    return { manifest: result.manifest, landed };
  };

  it('carries the description into the imported project', async () => {
    await patch(adminCookie, { scopeDescription: DESCRIPTION });
    const { manifest, landed } = await roundTrip('handbook-copy');
    expect(manifest.project.scopeDescription).toBe(DESCRIPTION);
    expect(landed.scopeDescription).toBe(DESCRIPTION);
  }, 120_000);

  it('normalises padding and whitespace-only text on the way in, as the route does', async () => {
    // Written past the route, as a hand-edited row or manifest would be.
    await database.db
      .update(projects)
      .set({ scopeDescription: `  ${DESCRIPTION}  ` })
      .where(eq(projects.id, project.id));
    expect((await roundTrip('handbook-copy-padded')).landed.scopeDescription).toBe(DESCRIPTION);
    await database.db.update(projects).set({ scopeDescription: '   \n ' }).where(eq(projects.id, project.id));
    expect((await roundTrip('handbook-copy-blank')).landed.scopeDescription).toBeNull();
  }, 120_000);

  it('imports a project that had none as one that has none', async () => {
    await patch(adminCookie, { scopeDescription: null });
    const { manifest, landed } = await roundTrip('handbook-copy-2');
    expect(manifest.project.scopeDescription).toBeNull();
    expect(landed.scopeDescription).toBeNull();
  }, 120_000);
});
