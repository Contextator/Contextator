import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { requirePrincipal } from '../auth/plugin.js';
import {
  createMcpToken,
  listMcpTokens,
  McpScopeError,
  revokeMcpToken,
  setMcpTokenSources,
  setProjectMcpAuth,
  updateMcpTokenNetworks,
  type McpTokenView,
} from '../services/auth/mcp-tokens.js';
import { NotFoundError, SCOPE_DESCRIPTION_MAX, setProjectScopeDescription } from '../services/projects.js';
import { parseAllowedCidrs } from '../services/token-networks.js';
import type { AuditDetail } from '../auth/policy.js';

const ProjectParams = z.object({ id: z.uuid() });
const TokenParams = ProjectParams.extend({ tokenId: z.uuid() });
/** The lifetimes a static MCP token may be minted with, in days; `null` (not listed) never expires. */
export const TOKEN_LIFETIME_DAYS = [30, 90, 365] as const;

/**
 * `expiresInDays` is a lifetime rather than a date: a count of days cannot be in the past or in the
 * caller's time zone. It is one of `TOKEN_LIFETIME_DAYS`, the choices the panel offers; `null` (the
 * default) never expires.
 */
export const CreateBody = z.object({
  name: z.string().max(100).default(''),
  expiresInDays: z.literal(TOKEN_LIFETIME_DAYS).nullable().default(null),
  /** Client networks allowed to present the token ([ADR-0118](../../.ssot/ADR.md#adr-0118)); `null`, absent or empty means anywhere. */
  allowedCidrs: z.array(z.string().max(64)).max(32).nullable().default(null),
  /**
   * Source **names** this token is bound to ([ADR-0133](../../.ssot/ADR.md#adr-0133)). Absent or `null` reads the
   * whole project; `[]` is refused (`empty_scope`) and is **not** the same as absent. No `.default(null)`:
   * the parsed body keeps the shape it had before this field, and the route reads absent as `null`.
   */
  sources: z.array(z.string().min(1).max(100)).max(200).nullable().optional(),
});

/** `PATCH .../mcp-tokens/:tokenId`: replaces the token's network list; `null` or `[]` removes the restriction. */
export const UpdateNetworksBody = z.object({ allowedCidrs: z.array(z.string().max(64)).max(32).nullable() });

/** `PATCH .../mcp-tokens/:tokenId/sources`: replaces the token's sources; `null` removes the scope, `[]` is `400 empty_scope`. */
export const UpdateSourcesBody = z.object({ sources: z.array(z.string().min(1).max(100)).max(200).nullable() });

/** Status per scope refusal; the error code is the `McpScopeError`'s own (ADR-0133 decision 6). */
const SCOPE_STATUS = { empty_scope: 400, unknown_source: 400, not_static: 409 } as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The moment a token minted at `now` with this lifetime stops being accepted; `null` for never. */
export const expiryFromDays = (days: number | null, now: Date = new Date()): Date | null =>
  days === null ? null : new Date(now.getTime() + days * DAY_MS);

/** The refusals of a source scope as their own status and error code; anything else is the error handler's. */
function replyScopeError(reply: FastifyReply, err: unknown): FastifyReply {
  if (!(err instanceof McpScopeError)) throw err;
  return reply.code(SCOPE_STATUS[err.code]).send({ error: err.code, message: err.message });
}

/**
 * What the audit row says about a scope: whether there is one and, when there is, the names of its sources
 * as the database holds them — never the strings the request carried. An unscoped mint records nothing extra.
 */
function auditScope(req: { auditDetail?: AuditDetail | null; method: string }, view: McpTokenView): void {
  if (view.sources !== null) req.auditDetail = { scoped: true, sources: view.sources };
  else if (req.method === 'PATCH') req.auditDetail = { scoped: false };
}

/**
 * `/api/projects/:id/mcp-tokens/*`. The project guard in src/auth/plugin.ts has already decided
 * whether this principal reaches the project: reading the list is a viewer's, minting and revoking
 * an editor's. Turning the requirement on and off is a manager's, and lives on the project itself.
 */
export const mcpRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const { db, sessions } = ctx;

  app.get('/api/projects/:id/mcp-tokens', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return listMcpTokens(db, id);
  });

  app.post('/api/projects/:id/mcp-tokens', async (req, reply) => {
    const principal = requirePrincipal(req);
    const { id } = ProjectParams.parse(req.params);
    const { name, expiresInDays, allowedCidrs, sources } = CreateBody.parse(req.body ?? {});
    const cidrs = parseAllowedCidrs(allowedCidrs);
    try {
      const { token, view } = await createMcpToken(db, id, name, principal.userId, expiryFromDays(expiresInDays), cidrs, sources ?? null);
      auditScope(req, view);
      // Returned once and never again: the database holds only its hash.
      return reply.code(201).send({ token: view, secret: token });
    } catch (err) {
      return replyScopeError(reply, err);
    }
  });

  // Which networks may present one token. The list itself is not written to the audit trail: the event
  // says that it changed, and the token it changed, not what it now allows.
  app.patch('/api/projects/:id/mcp-tokens/:tokenId', async (req) => {
    const { id, tokenId } = TokenParams.parse(req.params);
    const { allowedCidrs } = UpdateNetworksBody.parse(req.body ?? {});
    return updateMcpTokenNetworks(db, id, tokenId, parseAllowedCidrs(allowedCidrs));
  });

  // Which sources one static token may read, or `null` for the whole project ([ADR-0133](../../.ssot/ADR.md#adr-0133)).
  // Takes effect on the token's next request: the token is resolved on every one (ADR-0099). The audit row carries
  // the names, which is where this differs from the network list above on purpose.
  app.patch('/api/projects/:id/mcp-tokens/:tokenId/sources', async (req, reply) => {
    const { id, tokenId } = TokenParams.parse(req.params);
    const { sources } = UpdateSourcesBody.parse(req.body ?? {});
    try {
      const view = await setMcpTokenSources(db, id, tokenId, sources);
      auditScope(req, view);
      return view;
    } catch (err) {
      return replyScopeError(reply, err);
    }
  });

  app.delete('/api/projects/:id/mcp-tokens/:tokenId', async (req, reply) => {
    const { id, tokenId } = TokenParams.parse(req.params);
    await revokeMcpToken(db, id, tokenId);
    // An open MCP session was authenticated once; close it so the revocation is immediate rather
    // than "on their next request".
    await sessions.closeForProject(id);
    return reply.code(204).send();
  });

  app.patch('/api/projects/:id/mcp-auth', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    // `account` since [ADR-0054](../../.ssot/ADR.md#adr-0054): a widening of this enum and not a
    // change to it, so a dashboard or script written against the previous version still sends a value
    // this route accepts and still means by it what it meant.
    const { mode } = z.object({ mode: z.enum(['open', 'token', 'account']) }).parse(req.body);
    const mcpAuth = await setProjectMcpAuth(db, id, mode);
    // Closing on the way in as well as out: a session opened while the endpoint was public should
    // not outlive the moment it stopped being public. `account` narrows further than `token` does,
    // so it closes for the same reason.
    if (mode !== 'open') await sessions.closeForProject(id);
    return { mcpAuth };
  });

  /**
   * What this project says it holds ([ADR-0141](../../.ssot/ADR.md#adr-0141)), told to agents in the endpoint's
   * `instructions`. `null` (or only whitespace) clears it. `manager`, by its row in `PROJECT_ROUTE_OVERRIDES`.
   *
   * The audit event carries the length before and after and never the text, which is typed and free: both
   * are computed here from the row the transaction locked, not read from the body (ADR-0121's pattern).
   */
  app.patch('/api/projects/:id/scope-description', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { scopeDescription } = z
      .object({ scopeDescription: z.string().trim().max(SCOPE_DESCRIPTION_MAX).nullable() })
      .strict()
      .parse(req.body);
    const row = await setProjectScopeDescription(db, id, scopeDescription);
    if (!row) throw new NotFoundError('Project not found');
    req.auditDetail = { lengthFrom: row.previousLength, lengthTo: row.scopeDescription?.length ?? 0 };
    return { scopeDescription: row.scopeDescription };
  });
};
