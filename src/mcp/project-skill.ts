import { ProtocolError, ProtocolErrorCode, type ServerContext } from '@modelcontextprotocol/server';
import { type SkillSource, skillEntry } from '@modelcontextprotocol/server/ext/skills';
import type { ProjectRow } from '../db/schema.js';
import { callSourceScope } from './call-scope.js';
import { formatProjectScope, loadProjectScope, type ProjectScope } from './project-scope.js';
import { TOOL_GUIDE } from './tool-guide.js';
import type { ToolContext } from './tools.js';

/**
 * One skill per project endpoint, served through the MCP Skills extension (SEP-2640) to a 2026-07-28 client
 * ([ADR-0141](../../.ssot/ADR.md#adr-0141)): a single `SKILL.md` made of the project's scope and the tool-use
 * guide. It is built on every request, for that request's credential
 * ([ADR-0133](../../.ssot/ADR.md#adr-0133)), and nothing of it is kept between requests.
 */

export const SKILL_URI_PREFIX = 'skill://';

/** The short form of the operator's description the frontmatter carries; a client reads it to decide whether to load the skill. */
export const SKILL_DESCRIPTION_MAX_CHARS = 300;

const SKILL_FILE = 'SKILL.md';

/** A lone surrogate becomes U+FFFD, so that the bytes a digest is taken over are the text a read sends. */
const wellFormed = (text: string): string => Buffer.from(text, 'utf8').toString('utf8');

/**
 * The project name as a skill name: every run of `_` and `-` is one `-`, and a trailing one is dropped. A project
 * name is at most 63 characters and starts with a letter or digit (`PROJECT_NAME_RE`), so what is left is a valid
 * skill name. Two projects may map to one name; each endpoint serves only its own.
 */
export const skillName = (projectName: string): string => projectName.replace(/[_-]+/g, '-').replace(/-$/, '');

export const skillUri = (projectName: string): string => `${SKILL_URI_PREFIX}${skillName(projectName)}/${SKILL_FILE}`;

/** The operator's description on one line, cut at a word within the limit; a fixed sentence when there is none. */
export function skillDescription(projectName: string, description: string | null): string {
  // Control characters are spaces too: `\s` does not cover U+0085, a line break to some readers.
  const text = (description ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (!text) return `How to search and read the documentation of the ${projectName} project.`;
  // By code point, so that the cut cannot split a surrogate pair.
  const points = Array.from(text);
  if (points.length <= SKILL_DESCRIPTION_MAX_CHARS) return text;
  const head = points.slice(0, SKILL_DESCRIPTION_MAX_CHARS).join('');
  const space = head.lastIndexOf(' ');
  return `${(space > 0 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** The whole `SKILL.md`. Both frontmatter values are quoted: a project may be named `123` or `true`. */
export function buildSkillMarkdown(projectName: string, scope: ProjectScope): string {
  const frontmatter = [
    '---',
    `name: ${JSON.stringify(skillName(projectName))}`,
    `description: ${JSON.stringify(wellFormed(skillDescription(projectName, scope.description)))}`,
    '---',
  ].join('\n');
  return wellFormed(`${frontmatter}\n\n${formatProjectScope(projectName, scope)}\n\n${TOOL_GUIDE}`);
}

/**
 * The `SkillSource` of one project. The source scope is each call's own (`callSourceScope`); `fallbackScope` is for
 * a call with no HTTP request behind it.
 */
export function createProjectSkillSource(
  ctx: Pick<ToolContext, 'db' | 'log'>,
  project: Pick<ProjectRow, 'id' | 'name'>,
  opts: { fallbackScope?: string[] | null } = {},
): SkillSource {
  const uri = skillUri(project.name);

  /** The file as this call's credential sees it; `null` when the project is gone. */
  const load = async (method: string, call: ServerContext): Promise<string | null> => {
    try {
      const scope = await loadProjectScope(ctx.db, project, callSourceScope(call, opts.fallbackScope));
      return scope === null ? null : buildSkillMarkdown(project.name, scope);
    } catch (err) {
      // The database's message stays in the log: a protocol error's message reaches the client.
      ctx.log.error({ err, method, project: project.name }, 'skill handler failed');
      throw new ProtocolError(ProtocolErrorCode.InternalError, `${method} failed`);
    }
  };

  const entry = (markdown: string) => skillEntry(skillName(project.name), { [SKILL_FILE]: markdown });

  return {
    async list({ cursor }, call) {
      // One skill, one page: no cursor was ever issued.
      if (cursor !== undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'That cursor is not one this server issued.');
      const markdown = await load('skills/list', call);
      return { skills: markdown === null ? [] : [await entry(markdown)] };
    },
    async get(requested, call) {
      if (requested !== uri) return undefined;
      const markdown = await load('skills/get', call);
      return markdown === null ? undefined : entry(markdown);
    },
    async read(requested, call) {
      if (requested !== uri) return undefined;
      const markdown = await load('resources/read', call);
      return markdown === null ? undefined : { text: markdown, mimeType: 'text/markdown' };
    },
  };
}
