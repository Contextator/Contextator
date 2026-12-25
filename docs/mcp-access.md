# MCP access

A new project's MCP endpoint **requires a token**. Creating a project mints its first one and shows it once — that
string is what a client is configured with, and the server keeps only its hash. A project is therefore closed from its
first second, and the operator leaves the creation dialog holding the one thing that opens it.

**Upgrading changes nothing about a project that already exists.** A project configured **open** stays open, because
the agents configured against it were configured against that answer; the new default is the state a *new* project is
born in and nothing else.

Per project, you decide. **MCP access** on the project page offers three modes, and they narrow in this order:

| Mode | Who gets an answer | What it is for |
|------|--------------------|----------------|
| **open** | Anyone who can reach the URL | Documents nobody has to be anybody to read: a public handbook, or an instance already behind a VPN. Chosen deliberately — and what every project created before the default moved still is. |
| **token required** | A client presenting one of that project's tokens | One credential per agent, revocable one at a time. The token names nobody: whoever holds it reads everything indexed in that project. |
| **account required** | A client acting as an account that is a **member** of the project | The memberships on the project page, reaching the endpoint. An administrator reaches it because an administrator reaches every project. |

Switching to **token required** means a client has to present one of that project's tokens:

```bash
claude mcp add --transport http demo-docs http://localhost:3444/mcp/demo   --header "Authorization: Bearer ctxm_9f3a…"
```

```json
{ "mcpServers": { "demo-docs": { "url": "http://localhost:3444/mcp/demo",
  "headers": { "Authorization": "Bearer ctxm_9f3a…" } } } }
```

Tokens are per project, named so you can tell them apart, and shown exactly once — the server keeps only a hash, the
same as it does for passwords and sessions. Revoking one closes that project's open MCP sessions immediately rather
than waiting for the client's next request. Turning the requirement on does the same, so a session opened while the
endpoint was public does not outlive the moment it stopped being.

| | root | admin | editor | viewer |
|---|:--:|:--:|:--:|:--:|
| See a project's tokens (names, prefixes, last use) | ✓ | ✓ | ✓ | ✓ |
| Mint and revoke a token | ✓ | ✓ | ✓ | – |
| Require a token, or make the endpoint open again | ✓ | ✓ | – | – |

Deciding whether a project's documents are readable by anything that can reach the URL is the same class of decision
as creating the project in the first place, which is why it sits with `admin` rather than `editor`.

## The tools a client reaches

Every project publishes the same four read-only tools, plus `report_gap` while its query log is on, and all of them sit
behind the access mode above and the limits below. A token reads **everything indexed in that project**, and that
includes what `whats_new` remembers. No tool writes to the documentation; `report_gap` is the one that writes at all,
and what it writes is a report in the query log's own table ([below](#reporting-what-the-documentation-does-not-answer)).

| Tool | What it answers | Arguments |
|------|-----------------|-----------|
| `search_docs` | Ranked excerpts for a question or an identifier | `query`; optional `limit`, `source`, `path_prefix`, `version` |
| `list_topics` | The indexed documents, grouped by source and directory | optional `cursor`, `limit` |
| `read_document` | One file's Markdown, whole or by section or chunk range | `path`; optional `heading`, `from`, `to`, `max_tokens` |
| `whats_new` | What was added, changed or removed after a point in time | `since`; optional `source`, `version`, `limit` |
| `report_gap` | Tells the maintainers a question the documentation does not answer. Writes; absent from `tools/list` while the query log is off | `query`; optional `note` |

`whats_new` takes `since` as an ISO 8601 date or date-time (a date alone is midnight UTC; a date-time without an
offset is UTC; a time in the future is refused). It answers newest first, 50 changes by default and 200 at most, and
every answer carries two statements about the record itself. When more changes match than were returned, the answer
ends with a note saying the list was cut. At the 200 ceiling no larger `limit` exists, and a later `since` would hide
the older changes rather than show them, so narrow the question with `source` (or `version`) to reach them.

- `history_starts_at` (`historyStartsAt` in the structured answer) is the oldest moment the record can speak for:
  90 days ago, the moment this instance began recording, or the moment the project came to exist on this instance
  (an imported project has documents the record never saw), whichever is latest. The 90 days are fixed and are not
  an environment variable. Starting the server with `RESET_VECTORS=1` deletes every document and forgets the record,
  so it begins again from that moment.
- `complete` is true when `since` is not before that moment. When it is false an empty list does not mean nothing
  changed: it means nothing was recorded.

A document counts as changed when its **text** changed. A force re-index of unchanged content, a changed `language` or
`version` label on a source, and the other documents of an OpenAPI specification when one operation changed are not
changes. A removed document returns only its path and title. Only the latest change of each path is kept, so
"which documents did run X change" cannot be answered, and a path that was removed and came back inside the window is
reported as added. A document that existed before the upgrade to `0.5.0` is reported as modified, never as added,
because when it was added is not known. Deleting a source records its live documents as removed.

## Reporting what the documentation does not answer

`report_gap(query, note?)` is for an agent that searched, read what turned up and found the answer is not there: `query`
is at most 2,000 characters and `note` at most 1,000. The tool's description says to use it only then, not after every
search. It is annotated `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, which is what a client
that asks the user before a writing tool reads. A client that does ask will make the tool rare; the number of reports is
`contextator_mcp_gap_reports_total`.

- **It writes to its own table, `reported_gaps`**, and never to documentation or to `search_queries`. A report holds the
  project, the time, the token that made it (if any), the question as written, its normalised form, the note and the
  index generation the project was serving.
- **It answers "received" and nothing else**, the same words and the same structured `{ "status": "received" }` whether
  the report was stored, was over its limit or was dropped because the log is off. It never returns a report, a count or
  an identity, so an agent cannot read what another one wrote.
- **It follows the query log's switches.** It is not registered, so it is absent from `tools/list`, when
  `SEARCH_QUERY_LOG=0` or when the project's query log is off. `tools/list` is only a convenience: **every call reads the
  project's switch again**, so a report made after the switch was turned off, in a session that began before it, is not
  written (the answer is the same, the outcome is counted as `disabled`).
- **It has a limit of its own, on by default**: `MCP_REPORT_GAP_PER_HOUR` (default `20`, `0` switches the limit off) reports
  per credential in the last hour. Every anonymous caller of an **open** project shares one bucket of the same size, not
  one per address. The count is read from the table, so every replica agrees and there is no second counter; two calls
  made at the same moment can both pass it. Over the limit the tool answers as it does on success, writes nothing and
  counts `limited`. (An error would only teach an agent to retry; `MCP_RATE_LIMIT_TOOLS=report_gap=30` still gives one,
  per minute, through the request limiter.)
- **At most 2,000 reports are kept per project**, oldest removed first, whatever the limit says.
- **Retention is the query log's**: `SEARCH_QUERY_LOG_RETENTION_DAYS`, swept on the maintenance timer, and the sweep also
  runs while the query log is switched off, so switching it off does not stop the forgetting. **Purge** (`DELETE
  /api/projects/:id/query-log`) removes a project's reports with its queries. Reports are not exported with a project.
- **They are user content**: in every database dump, and readable by every viewer of the project in the Queries panel,
  under **Reported by agents** on the Questions tab. They are grouped by normalised question and never mixed into the
  ranking above them; an agent's note is shown as plain text.
- Metrics: `contextator_mcp_gap_reports_total{outcome}`, `outcome` being `accepted`, `limited`, `disabled` or `failed`.

## Telling agents what a project holds

Every project endpoint offers the same tools, so an agent connected to several of them needs to be told which one
covers what. **Scope description** is where you say it: a box under **MCP access** on the project page, one paragraph
of your own, at most 2,000 characters. Say what the documents cover and what they leave out:

> Billing service: invoicing, payment providers and the public billing API. Not covered: the mobile apps and the
> internal runbooks.

Writing it takes `root`, `admin` or `ADMIN_TOKEN`; everyone else who can open the project reads it. The same field is
set through the admin API:

```bash
curl -X PATCH http://localhost:3444/api/projects/<project-id>/scope-description \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"scopeDescription": "Billing service: invoicing, payment providers and the public billing API."}'
```

It answers `{ "scopeDescription": … }` with the text as stored, trimmed. `null` or a string of only whitespace clears
it. More than 2,000 characters after trimming, any other key or a value of another type is `400`; an unknown project
is `404`. The change is audited with the character count before and after, never the text. A project export carries the
description.

What a client is told:

| Where | What it holds | Who gets it |
|-------|---------------|-------------|
| The server's `instructions` | Of the project's scope, your description only: it follows the first sentence, with line breaks folded into spaces | Clients of both protocol eras |
| The project's skill | Your description, the list of sources with their indexed versions, and a guide to the tools | 2026-07-28 clients only |

- **Everyone who reaches the endpoint reads the whole description**, whatever sources their token is bound to, and on
  an **open** project that is anyone who can reach the URL. Put nothing in it that the narrowest of those readers
  should not see: no secrets, and no names of sources you hide from some tokens.
- **The source list is the token's own.** `instructions` names no source; the skill lists only what the credential may
  read ([below](#binding-a-static-token-to-some-of-a-projects-sources)).
- **An empty description adds nothing to `instructions`.** The skill is still served, with the sources and the guide.
- **An edit does not reach every client at once.** A legacy session keeps the `instructions` it was opened with and
  sees the change when it connects again. A 2026-07-28 client that has already read the skill file may keep that copy
  for up to an hour, and on an **open** project so may a shared cache.

What the skill looks like to an agent is in [Connecting AI clients](connecting-ai-clients.md#what-a-client-is-told-about-a-project).

## Limiting how much a client may ask for

Three optional limits sit in front of the tools, all counted per minute in a fixed one-minute window kept in the
database, so they hold across restarts and across replicas that share it:

| Variable | Counts | Default |
|----------|--------|---------|
| `MCP_RATE_LIMIT_PER_MINUTE` | requests per token (a static token, or the account behind an OAuth credential) | `0`, no limit |
| `MCP_RATE_LIMIT_ANON_PER_MINUTE` | requests per client address to an **open** project that arrive without a valid token | `60` |
| `MCP_RATE_LIMIT_TOOLS` | requests per token for one tool, e.g. `search_docs=30,read_document=60` | none |

Every JSON-RPC request message is one hit, so a batch of three costs three. Notifications, responses, `initialize`
and `ping` are free, and so is opening the event stream. The tool is the one named in the **body**, whatever the
`Mcp-Name` header says. A request over a limit is answered `429` with a `Retry-After` header (the seconds left in the
window) and a JSON-RPC `-32000` error whose `data` is `{ "error": "rate_limited", "retryAfterSec": 12, "scope": "token" }`;
`scope` is `token`, `anonymous` or `tool`.

- A request that fails authentication is not counted. A wrong or unknown token on a **token required** project is
  refused with `401` before any limit is looked at.
- An **open** project serves a request whatever its Bearer says, so a request with a token that means nothing is
  counted in the anonymous bucket of its address. A junk header is not a way round the address limit.
- IPv4-mapped IPv6 addresses are folded onto the IPv4 address, and an IPv6 address onto its `/64`.
- If the counter cannot be reached, the request is **served**, a warning is logged and
  `contextator_mcp_rate_limit_errors_total` is incremented. `MCP_RATE_LIMIT_FAIL_OPEN=0` answers `503` instead.
- The window is fixed, not sliding: a client can send up to twice the limit across a minute boundary.
- Counters are in the `mcp_rate_limits` table; rows older than ten minutes are removed by the maintenance sweep.
- Metrics: `contextator_mcp_rate_limited_total{scope}`.

Upgrading: with nothing set, token requests behave exactly as before. The one default that moves is the anonymous
limit of 60 requests a minute per address on an open project; `MCP_RATE_LIMIT_ANON_PER_MINUTE=0` restores the old
behaviour.

## Restricting a static token to a network

A static `ctxm_…` token can carry an allowlist of up to 32 addresses or CIDR ranges (`allowedCidrs`, set when the
token is created or later with `PATCH /api/projects/:id/mcp-tokens/:tokenId`). An empty or absent list means the token
works from anywhere, as before. `/0` is refused, and so is a CIDR with host bits set (`203.0.113.5/24`).

A request from outside the list is answered `403` with a JSON-RPC `-32000` error that names neither the address nor the
ranges; the server log names the token id and the address, and `contextator_mcp_access_denied_total{reason="network"}`
counts it. The check runs after the token is recognised and before the project's access mode is applied, so a token
that carries a list is bound on an open project too. Nothing is checked for OAuth access tokens, for an open project's
anonymous callers, or for a token with no list.

The address checked is the one the server believes the client has, which depends on `TRUST_PROXY`:

| `TRUST_PROXY` | Address checked | Use an allowlist? |
|---------------|-----------------|-------------------|
| `0` (default) | The socket's peer. `X-Forwarded-For` is ignored. | Yes, when clients connect directly. Behind a proxy every request appears to come from the proxy. |
| A list of proxy addresses or CIDRs | `X-Forwarded-For`, read right to left, skipping the listed proxies. A header sent by any other peer is ignored. | Yes. This is the setting meant for it: name the proxy, not your clients' network. |
| `loopback`, `linklocal` | As a list, for the proxy on the same host or link. | Yes. |
| `uniquelocal` | As a list, trusting every private (LAN) address as a proxy. | Only if no untrusted host can reach the server from those ranges, because any of them can write the header. |
| `1`, `true` (refused at startup since 0.5.0) | The server does not start: `1` believed every hop of `X-Forwarded-For`, so the **leftmost** value, which the client writes, became the address. | Not applicable. Before 0.5.0 the server refused to save a non-empty list under it, and answered `403` to a token that already carried one; with the value refused there is no instance in which either can happen. |

A request from an address that the list does not name, or from a peer the server does not trust that
writes `X-Forwarded-For` anyway, is answered `403` as above: the header of an untrusted peer is never read.

## Binding a static token to some of a project's sources

A project can mount several sources: a handbook, a Confluence space, a bucket, a repository's issues. A static `ctxm_…`
token can be bound to a list of them, so a CI job or an agent that needs one source is not handed all of them. Pick
**Only these sources** when you create the token, or send `sources` (source **names**) to
`POST /api/projects/:id/mcp-tokens`; change it later with
`PATCH /api/projects/:id/mcp-tokens/:tokenId/sources` and `{ "sources": ["handbook"] }`, or remove it with
`{ "sources": null }`. The change applies to the token's next request, because a token is resolved on every request.
Minting and changing it is an `editor`'s, as minting a token is, and both are audited with the source names in the
event's `detail`.

**A source outside the scope does not exist for the token.** Nothing of it is found: not a path, a title or a passage
in `search_docs`; not a file in `read_document` (by its path or by a path suffix, and a match outside the scope does not
make a suffix ambiguous); not a document, a source, a version or a total in `list_topics`; not an added, changed or
**removed** row in `whats_new`; not an entry in `resources/list` or a body in `resources/read`; not a source or a
version in the project's skill. The filter is in the
SQL, ahead of ranking, paging and counting, so a page, a cursor and a total are the scope's own. A source name outside
the scope is answered as an unknown source, and the answer lists only the names inside it. A path or a resource outside
it is the answer for one that does not exist. The 404 and 401 rules of the endpoint are unchanged.

| Surface | Scope applied |
|---------|:-------------:|
| `search_docs`, `read_document`, `list_topics`, `whats_new`, `resources/list`, `resources/read` (the skill file included) | yes |
| `skills/list`, `skills/get` (2026-07-28 only) | yes: the skill's source list, versions and digest are the scope's own |
| `resources/templates/list`, prompts, `report_gap`, `initialize`, `server/discover`, `tools/list` | no: none reads a document, a path or a source name |
| Dashboard search, the project export, the query-log panel | not reachable with a `ctxm_` token (`401`) |

What to know before relying on it:

- **Only a static token carries a scope.** An OAuth access credential is the account's membership (ADR-0054), an API token
  never reaches `/mcp/*`, and a project in `account` mode refuses static tokens. Narrowing a person to a source is a later
  feature, not this one.
- **A scope that holds nothing reads nothing, never everything.** If every source a token was bound to is deleted, the
  token is not widened to the project: its calls answer that it is limited to sources that no longer exist, and the
  token list marks it **Scope empty**. A source deleted and re-created under the same name has a new identity and is in
  no scope, and a token scoped to the new one does not see the deleted one's `removed` rows in `whats_new`.
- **The network allowlist reads empty as "no restriction"; the scope does not.** `[]` is refused (`400 empty_scope`) when
  you create or change a scope, and `null` or an absent `sources` is the way to say "the whole project".
- **On an `open` project a scope is not a boundary.** The token's answers are filtered and are cached `private`, but a
  request with no token at all reads the whole project.
- **Going back to a release before 0.6.0 widens every scoped token to its project**, because the older code does not read
  the scope. Revoke the scoped tokens first.
- A scoped search always runs the filtered statement. A narrow scope inside a very large project can lose recall there, as
  the `source` parameter already can.

## Account required, and connecting a browser-based client

**account required** is the mode where this dashboard's memberships reach `/mcp/*`. A client has to act as somebody,
and it then reads the project only while that account is a member of it — checked on **every request**, so removing a
membership, disabling an account or resetting its password cuts the connection off on its next call rather than at some
expiry. A static `ctxm_…` token names nobody, so it is refused here; that is the point of the mode rather than a
side effect.

A client gets an account-backed credential through OAuth 2.1, which is what browser-based MCP connectors already speak
and what the MCP authorization specification defines for remote servers. You do not configure anything: point the
connector at `http://host:3444/mcp/<project>`, and it discovers this server's authorization endpoints, registers
itself, and sends you to a page here to sign in and approve it. What it gets back acts as *your* account.

A connector can identify itself in one of two ways. It can register through `/oauth/register` (dynamic client
registration), or it can send an `https://` URL with a path as its `client_id`, a **Client ID Metadata Document
(CIMD)**, and skip the registration call; the authorization server metadata announces the second with
`client_id_metadata_document_supported: true`. The server fetches that document through the same egress guard
Confluence uses — https only, no loopback, link-local, private or unspecified address, checked after DNS and on
every redirect — limited to 5 KiB and 5 seconds, and caches it as its `Cache-Control` / `Expires` headers allow
(5 minutes without them, a day at most). The document's `client_id` must equal the URL, `client_name` and
`redirect_uris` are required, no secret is accepted, and the `redirect_uri` the client then asks for must be
listed in it exactly. The consent page names the host that published the document and where the answer is
sent, and warns when the client can only redirect to localhost.

Its credential renews itself quietly and expires if the connector goes unused for a month
(`MCP_OAUTH_ACCESS_TTL_MIN`, `MCP_OAUTH_REFRESH_TTL_DAYS`). **Changing your password disconnects every connector acting
as you**, the same way it signs out your other browsers, and a connector that says *disconnect* gives up its whole
grant rather than the one token it happened to hand back. `MCP_OAUTH=0` removes the whole flow, and then only static
tokens open a closed project — which also means browser-based connectors cannot connect at all.

**What this does not do.** A static token is a bearer credential for the endpoint, not an account: it carries no
identity, no per-document rules and no audit trail beyond "this token was last used at". A holder reads everything
indexed in that project — which is exactly what **account required** is for, and why it exists beside `token` rather
than instead of it: every CLI client configured with a pasted header keeps working. An account-backed credential is
narrowed by membership and by nothing finer: a `viewer` of a project reads every document in it, as they do in the
dashboard. And a closed project answers `401` where an unknown project answers `404`, so the existence of a project
name is still discoverable by anyone who can reach the server — hiding that would mean answering `404` to a client
with a wrong token, which is worse to debug than it is worth.

Clients that cannot set an `Authorization` header — a browser `EventSource` on the legacy (deprecated) SSE transport, for one —
cannot reach a token-protected project at all. Leave those projects open, or put the whole instance behind an
authenticating proxy.
