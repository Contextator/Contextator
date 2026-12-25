# Connecting AI clients

Point Claude Code, Cursor, Claude Desktop or any other MCP client at `http://localhost:3444/mcp/<project>`
— the dashboard's **Connect** panel prints the exact snippet, token header included when the project
requires one. Four read-only tools are exposed: `search_docs` (hybrid search, ranked excerpts),
`list_topics` (the indexed document list), `read_document` (one file's Markdown, by path or heading
range) and `whats_new` (what was added, changed or removed since a point in time). A fifth, `report_gap`, lets an
agent tell the maintainers what the documentation did not answer; it writes to its own table (`reported_gaps`) under the query log's
retention and purge, never to documentation, and is absent while the query log is off. See [MCP access](mcp-access.md) for the auth modes and the tools' arguments.

Beside the tools, each project publishes its documents as MCP resources and two read-only **prompts**,
`answer_from_docs` (argument `question`) and `explore_topic` (argument `topic`). A prompt reads nothing and
changes nothing: it returns one user message telling the model which tools to call and to cite file paths.

**Two protocol eras on one URL.** `/mcp/<project>` serves MCP 2025-11-25 and 2026-07-28 side by side. A request
whose body carries the 2026 `_meta` envelope is answered statelessly — no `initialize`, no `Mcp-Session-Id`,
nothing held in the session registry — and a 2026 client can ask `server/discover` for the protocol versions and
capabilities the server offers before it calls `tools/call search_docs`. Every other request, an `initialize`
included, takes the session path as before, so a 1.x SDK client and a legacy SSE client keep working; 0.3.0 does change three things they can see (see the `CHANGELOG.md` **Breaking** entries): a missing resource is `-32602` where it was `-32002`, each tool's input schema is JSON Schema draft 2020-12 where it was draft-07 and no longer carries `execution.taskSupport`, and an input-validation error reads `Input validation error: Invalid arguments for tool search_docs: query: …`.
A 2026 request must repeat the protocol version in `MCP-Protocol-Version`, the method in `Mcp-Method` and, on
`tools/call`, `resources/read` and `prompts/get`, the tool name, URI or prompt name in `Mcp-Name`; the SDK
refuses one that does not. A 2025-11-25 request is asked for none of these.

**What differs for a 2026-07-28 client.** Its answers always carry each tool's `outputSchema` and
`structuredContent` beside the text, whatever `MCP_STRUCTURED_OUTPUT` says; that flag now governs 2025-11-25
clients only and is still off by default, so with it off a legacy answer gains no `outputSchema` or `structuredContent`. Its `tools/list`,
`resources/list` and `resources/read` carry a per-project cache hint: `ttlMs` is a tenth of the time since the
project's last successful index, capped at an hour and `0` while the project is indexing, before its first
index or after a failed index run, and `cacheScope` is `public` only for an `open` project and `private` otherwise (and
always `private` for a [source-bound token](mcp-access.md#binding-a-static-token-to-some-of-a-projects-sources)).
`skills/list` and `skills/get` always say `ttlMs: 0`, so they are not cached. Deleting a source,
changing a project's MCP access or editing the scope description does not reset the hint, so a client can see the
earlier answer for up to an hour. A legacy answer gains none of this.

## Connecting to more than one project

Each project is its own MCP server, so a client that needs two of them gets two entries, each with its own name, URL
and, where the project requires one, token:

```bash
claude mcp add --transport http billing-docs http://localhost:3444/mcp/billing \
  --header "Authorization: Bearer <billing token>"
claude mcp add --transport http mobile-docs http://localhost:3444/mcp/mobile \
  --header "Authorization: Bearer <mobile token>"
```

```json
{ "mcpServers": {
  "billing-docs": { "url": "http://localhost:3444/mcp/billing",
    "headers": { "Authorization": "Bearer <billing token>" } },
  "mobile-docs": { "url": "http://localhost:3444/mcp/mobile",
    "headers": { "Authorization": "Bearer <mobile token>" } } } }
```

The endpoints offer the same tools, but a search on one never returns another's documents. What tells
an agent which to ask is what each project says about itself.

## What a client is told about a project

**`instructions`, both eras.** The server's instructions name the project and its document and chunk counts. When the
operator has written a [scope description](mcp-access.md#telling-agents-what-a-project-holds), it follows as:

```text
Scope, as the operator of this project describes it: Billing service: invoicing, payment providers and the public billing API.
```

A 2026-07-28 client receives the instructions from `server/discover`, a 2025-11-25 one from `initialize`. They name no
source and no version, and they are the same for every token.

**A skill, 2026-07-28 only.** The endpoint also serves one skill through the MCP Skills extension
(`io.modelcontextprotocol/skills`), declared in `server/discover` and reached with `skills/list`, `skills/get` and
`resources/read`. It is a single file, `skill://<name>/SKILL.md`, where `<name>` is the project name with each run of
`_` and `-` turned into one `-` and a trailing one dropped. For a project named `billing` with three sources it begins
like this, and the tool-use guide follows:

```markdown
---
name: "billing"
description: "Billing service: invoicing, payment providers and the public billing API."
---

# Scope of the billing documentation

Billing service: invoicing, payment providers and the public billing API.

## Sources

The first segment of a document path is the name of its source; narrow a `search_docs` call with `source` or `path_prefix`.

- handbook (plain: Handbook, language: english)
- api-v2 (openapi: Billing API v2, version: v2)
- api-v3 (openapi: Billing API v3, version: v3)

Pass one of a source's versions to `search_docs` as `version`, or omit it to search all of them.
```

- **Each source line** gives the source's name, content type, label, language when one is set, and version when it has
  one. A source is configured with a single version, so each release is its own source. The versions listed are those of the documents currently indexed, which is what `search_docs` filters on: a version
  just entered on a source appears after an index run has applied it.
- **`description`** is the scope description on one line, cut at a word to 300 characters; a cut one ends in `…`, which
  is not counted in the 300. Without a scope description it is a fixed sentence naming the project, and the file has no scope paragraph.
- **A [source-bound token](mcp-access.md#binding-a-static-token-to-some-of-a-projects-sources)** is listed only its
  own sources and versions.
- **No document text and no counts or dates** are in the file, so its digest does not move with every index run.
- **The list is not cached; the file may be.** `resources/read` carries the project's cache hint, so a client that
  holds an older copy of the file, which no longer matches the digest it was just given, has to read it again.

A 2025-11-25 client is offered no skill: it learns the scope from `instructions`, and finds the sources with
`list_topics`.

**Client support varies.** Whether `instructions` reach the model, and whether a client loads skills served over MCP at
all, is up to the client. The tools work the same either way.

Ready-to-paste config for every client, structured output, MCP resources and the relevance floor:
[Connecting AI Clients](https://contextator.com/en/docs/connecting-ai-clients/) and
[MCP Tools](https://contextator.com/en/docs/mcp-tools/).
