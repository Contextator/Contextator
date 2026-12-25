// Who may reach a project's MCP endpoint, and the tokens that let them.
//
// Two of the three modes are the ones where the dashboard's own permissions stop mattering: a static
// token is a bearer credential for the endpoint itself, so whoever holds it reads the project's
// documents whatever their role here — or without an account at all. `account` is the third
// (ADR-0054), and it is the one where a member's MCP access is their membership. The copy says which
// is which, because the difference is the whole decision this panel is asking the operator to make.
//
// The panel also holds the project's scope description (ADR-0141): the one paragraph an agent is told
// this endpoint holds. It sits here because it is the other thing a client learns about the endpoint
// before it reads a single document.

import { $, ApiError, api, closeDialog, copyText, el, emit, openDialog, relativeTime, serverNow, state, toast } from './core.js';
import { canEdit, isAdmin } from './auth.js';

export async function loadMcpTokens(force = false) {
  const project = state.projects.find((p) => p.id === state.selectedId);
  if (!project) {
    state.mcpTokens = [];
    state.mcpTokensFor = null;
    return;
  }
  if (!force && state.mcpTokensFor === project.id) return;
  state.mcpTokensFor = project.id;
  try {
    const tokens = await api(`/api/projects/${project.id}/mcp-tokens`);
    if (state.selectedId !== project.id) return; // selection moved on meanwhile
    state.mcpTokens = tokens;
    emit('render');
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) toast(err.message);
  }
}

/**
 * The three access modes, in the order they narrow: what the badge says, and what the copy explains.
 *
 * The badge is the same neutral pill for all three (ADR-0065): `open` is a mode an operator chose, not
 * a fault, so it gets no warning colour, icon or wording. `fact` is the badge's tooltip and says only
 * what a client has to present.
 */
const MODES = {
  open: {
    label: 'Open',
    fact: 'Any client that can reach this URL reads this project; no token or account is asked for.',
    blurb:
      'Anyone who can reach this URL can read every document indexed here — no account, no token. No project is created this way: it is a choice, for documentation nobody should have to be anybody to read.',
  },
  token: {
    label: 'Token required',
    fact: "A client has to send one of this project's MCP tokens.",
    blurb:
      'Only a client presenting one of the tokens below can read this project over MCP. A token carries no identity: whoever holds it reads everything indexed here, whatever their role in this dashboard. Revoking one cuts its client off immediately.',
  },
  account: {
    label: 'Account required',
    fact: 'A client has to sign in as an account that is a member of this project.',
    blurb:
      'A client has to sign in as somebody, and it then reads this project only if that account is a member of it. The tokens below stop working here — they name nobody. This is the mode where the memberships on this page reach the MCP endpoint.',
  },
};

/**
 * What `account` mode means for access, in the one wording both panels use: this one explains the mode,
 * the Members panel's caveat (members.js) must not say anything different.
 */
export const ACCOUNT_MODE_NOTE = {
  lead: 'Membership is the access.',
  body: 'Only accounts listed in Members — and administrators — can reach this endpoint.',
};

const modeOf = (project) => (MODES[project.mcpAuth] ? project.mcpAuth : 'open');

/** The project's MCP access mode as a neutral pill — the project list, the detail header, this panel. */
export function authModeBadge(project, small = false) {
  const mode = modeOf(project);
  return el('span', { class: `pill auth-mode${small ? ' small' : ''}`, title: `MCP access: ${mode}. ${MODES[mode].fact}` }, [
    el('span', { class: 'sr-only', text: 'MCP access: ' }),
    mode,
  ]);
}

/** Lifetimes the API accepts for a static token, in days; an empty choice is a token that never expires. */
export const TOKEN_LIFETIMES = [30, 90, 365];

// By the server's clock, not the browser's: the server is the one that refuses the token.
const isExpired = (t) => Boolean(t.expiresAt) && new Date(t.expiresAt).getTime() <= serverNow();

/** "in 3 h", "in 12 d", or the date once it is further out than a fortnight. */
function timeUntil(iso) {
  const s = Math.round((new Date(iso).getTime() - serverNow()) / 1000);
  const m = Math.round(s / 60);
  if (m < 60) return `in ${Math.max(1, m)} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `in ${h} h`;
  const d = Math.round(h / 24);
  if (d < 14) return `in ${d} d`;
  return `on ${new Date(iso).toLocaleDateString()}`;
}

/** The token's lifetime cell: a pill once it has run out — it stays listed until revoked — a line before. */
function tokenExpiry(t) {
  if (!t.expiresAt) return el('span', { class: 'sub', text: 'no expiry', title: 'Works until it is revoked' });
  const when = new Date(t.expiresAt).toLocaleString();
  if (isExpired(t))
    return el('span', { class: 'pill small error', text: 'expired', title: `Expired ${when}; it is refused — revoke it and mint a new one` });
  return el('span', { class: 'sub', text: `expires ${timeUntil(t.expiresAt)}`, title: `Expires ${when}` });
}

/** The most ranges the API accepts on one token. */
export const MAX_ALLOWED_CIDRS = 32;

/**
 * The textarea's content as the list the API takes: one range per line, commas and spaces also split,
 * repeats dropped. Empty is `null` — "from anywhere" — which the PATCH route reads as removing the
 * restriction. Whether each entry is a real range is the database's to say (it validates and
 * normalises `cidr`); the server's message is shown as it comes.
 */
export function parseNetworkList(text) {
  const entries = [
    ...new Set(
      String(text ?? '')
        .split(/[\s,]+/)
        .filter(Boolean),
    ),
  ];
  if (entries.length > MAX_ALLOWED_CIDRS)
    return { ok: false, message: `A token takes at most ${MAX_ALLOWED_CIDRS} ranges; this has ${entries.length}.` };
  return { ok: true, value: entries.length ? entries : null };
}

/** A token's network binding as words: where it works from. */
export function describeNetworks(token) {
  const list = token.allowedCidrs ?? [];
  if (list.length === 0) return { restricted: false, text: 'works from any address' };
  const shown = list.length > 2 ? `${list.slice(0, 2).join(', ')} +${list.length - 2} more` : list.join(', ');
  return { restricted: true, text: `only from ${shown}` };
}

function networkNote(token) {
  const { restricted, text } = describeNetworks(token);
  return el('span', {
    class: `sub token-networks${restricted ? ' restricted' : ''}`,
    text,
    title: restricted ? `Allowed addresses: ${token.allowedCidrs.join(', ')}` : 'No address restriction: any client holding the token can use it',
  });
}

/**
 * A token's source scope as a badge ([ADR-0133](../../.ssot/ADR.md#adr-0133)): nothing for a token that reads the
 * whole project, the names for one bound to sources, and a red badge for a scope whose sources are all gone — that
 * token reads nothing, and the list is where an operator looks for one that has stopped working.
 */
export function scopeBadge(token) {
  if (token.scopeEmpty)
    return el('span', {
      class: 'pill small error token-scope empty',
      text: 'scope empty',
      title: 'Scope empty — this token reads no document: every source it was bound to has been deleted. Revoke it and mint a new one.',
    });
  if (!token.sources) return null;
  const shown = token.sources.length > 2 ? `${token.sources.slice(0, 2).join(', ')} +${token.sources.length - 2}` : token.sources.join(', ');
  return el('span', { class: 'pill small token-scope', text: `sources: ${shown}`, title: `Reads only: ${token.sources.join(', ')}` });
}

/** The longest scope description the route takes, counted on the trimmed text as the route counts it (ADR-0141). */
export const SCOPE_DESCRIPTION_MAX = 2000;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What the counter under the scope description says, from the text as typed. `over` is what blocks Save. */
export function scopeDescriptionCount(text) {
  const left = SCOPE_DESCRIPTION_MAX - String(text ?? '').trim().length;
  return left >= 0
    ? { left, over: false, text: `${plural(left, 'character')} left of ${SCOPE_DESCRIPTION_MAX}` }
    : { left, over: true, text: `${plural(-left, 'character')} over the limit of ${SCOPE_DESCRIPTION_MAX}` };
}

/**
 * Typing survives a re-render: an unsaved paragraph, the scroll position and the last save's outcome must
 * not go with the old nodes, so they are kept here, for the one project on screen. `box` and `save` are the
 * editor's nodes on screen. While one of them is in use they are not rebuilt at all (isEditingScope).
 */
const scopeUi = { projectId: null, draft: null, box: null, save: null, scrollTop: 0, saving: false, status: null };

// A blur arrives on the press and `click` after the release. Drawing between the two would replace the
// button under the pointer and lose the click, so leaving by pointer is settled only after the release.
let pointerHeld = false;
let leftDuringPress = false;
// A task later: a `click`, and the focus moving on by Tab, both happen first.
const announceLeft = () => setTimeout(() => emit('scope-released'));

function leaveScopeEditor() {
  if (pointerHeld) leftDuringPress = true;
  else announceLeft();
}

export function watchPointer(target) {
  target.addEventListener('pointerdown', () => (pointerHeld = true), true);
  const released = () => {
    pointerHeld = false;
    if (leftDuringPress) announceLeft();
    leftDuringPress = false;
  };
  // `pointercancel` and `contextmenu`: the two ways a press ends with no `pointerup`.
  for (const type of ['pointerup', 'pointercancel', 'contextmenu']) target.addEventListener(type, released, true);
}

/** The box, or its Save button while it can be pressed. A window that lost focus keeps its `activeElement`. */
function inScopeEditor() {
  const active = document.activeElement;
  return Boolean(active) && (active === scopeUi.box || (active === scopeUi.save && !active.disabled));
}

/**
 * Whether the scope description is being edited. app.js replaces nothing in #detail while it is: a new
 * textarea has no undo history and cuts off an IME composition. False as soon as keeping the screen would
 * be wrong: another view or project, a deleted project, a manager role taken away.
 */
export const isEditingScope = () =>
  (inScopeEditor() || leftDuringPress) &&
  scopeUi.box?.isConnected === true &&
  state.view === 'projects' &&
  state.selectedId === scopeUi.projectId &&
  state.projects.find((p) => p.id === scopeUi.projectId)?.access === 'manager';

/**
 * The scope description: a labelled box, what is left of the 2000 characters, Save, and the server's own
 * words when it refuses. Only a project's manager gets a box that takes input; everyone else reads it.
 */
function renderScopeDescription(project) {
  if (scopeUi.projectId !== project.id) {
    Object.assign(scopeUi, { projectId: project.id, draft: null, box: null, save: null, scrollTop: 0, saving: false, status: null });
  }
  const mayEdit = project.access === 'manager';
  const id = `scope-description-${project.id}`;
  const saved = () => project.scopeDescription ?? '';

  const counter = el('span', { class: 'field-hint', id: `${id}-count` });
  const status = el('span', { class: 'field-hint', role: 'status' });
  const failure = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const save = el('button', { type: 'button', class: 'primary small', text: 'Save', onblur: leaveScopeEditor });

  const box = el('textarea', {
    id,
    name: 'scopeDescription',
    rows: 5,
    readonly: !mayEdit,
    placeholder: mayEdit ? 'What this project holds — and what it does not. Empty means nothing is said.' : 'Nothing written yet.',
    'aria-describedby': `${id}-hint ${id}-count`,
    oninput: () => {
      scopeUi.draft = box.value;
      scopeUi.status = null;
      sync();
    },
    // A scrolled detached node reads 0, so this one has to be noted while the box is still on screen.
    onscroll: () => {
      scopeUi.scrollTop = box.scrollTop;
    },
    onblur: leaveScopeEditor,
  });
  box.value = scopeUi.draft ?? saved();
  Object.assign(scopeUi, { box, save });

  /** Brings counter, button and messages in line with the box, in place: a re-render here would drop the caret. */
  function sync() {
    const count = scopeDescriptionCount(box.value);
    counter.textContent = mayEdit ? count.text : 'Read only — a project manager edits this.';
    box.setAttribute('aria-invalid', mayEdit && count.over ? 'true' : 'false');
    save.disabled = scopeUi.saving || count.over || box.value.trim() === saved().trim();
    save.textContent = scopeUi.saving ? 'Saving…' : 'Save';
    const outcome = scopeUi.status;
    status.textContent = outcome?.kind === 'saved' ? outcome.message : '';
    failure.textContent = outcome?.kind === 'error' ? outcome.message : '';
    failure.hidden = outcome?.kind !== 'error';
  }

  save.addEventListener('click', async () => {
    const text = box.value.trim();
    if (!mayEdit || scopeUi.saving || text.length > SCOPE_DESCRIPTION_MAX) return;
    scopeUi.saving = true;
    scopeUi.status = null;
    sync();
    const current = scopeUi.projectId === project.id;
    try {
      // An empty box clears it: the route reads `null` (and whitespace) as "nothing written".
      const reply = await api(`/api/projects/${project.id}/scope-description`, {
        method: 'PATCH',
        body: { scopeDescription: text === '' ? null : text },
      });
      const stored = reply?.scopeDescription ?? null;
      // A poll during the request swaps `state.projects` for new objects read before the write, so the one on
      // screen may not be `project` any more. Both are corrected, and `refresh` replaces whatever is in flight.
      project.scopeDescription = stored;
      const live = state.projects.find((p) => p.id === project.id);
      if (live) live.scopeDescription = stored;
      if (current && scopeUi.projectId === project.id) {
        scopeUi.draft = null;
        box.value = saved();
        scopeUi.status = { kind: 'saved', message: 'Saved.' };
      }
      emit('refresh');
    } catch (err) {
      if (current && scopeUi.projectId === project.id) scopeUi.status = { kind: 'error', message: err.message };
    } finally {
      if (current && scopeUi.projectId === project.id) scopeUi.saving = false;
      sync();
      // A render replaced these nodes mid-request; the new ones were built while it was still saving.
      if (box.isConnected === false) emit('render');
    }
  });

  sync();
  // Scrolling needs a node that is in the document, which this one is once the caller has appended it.
  queueMicrotask(() => {
    if (box.isConnected && scopeUi.scrollTop) box.scrollTop = scopeUi.scrollTop;
  });

  return el('div', { class: 'panel-body scope-description' }, [
    el('div', { class: 'field' }, [
      el('label', { class: 'field-label', for: id, text: 'Scope description' }),
      el('span', {
        class: 'field-hint',
        id: `${id}-hint`,
        text: "Connected agents are told this as what the project holds — in the server instructions, and in the project's skill on newer clients — so say what the documents cover and what they leave out.",
      }),
      box,
      counter,
    ]),
    mayEdit ? el('div', { class: 'token-foot' }, [save, status]) : null,
    failure,
  ]);
}

export function renderMcpAccess(project) {
  const mode = modeOf(project);
  const tokens = state.mcpTokensFor === project.id ? state.mcpTokens : [];
  const mayToggle = isAdmin();
  const mayMint = canEdit(project);

  const rows = tokens.map((t) =>
    el('div', { class: 'user-row token-row mcp-token-row' }, [
      el('span', { class: 'source-glyph token', 'aria-hidden': 'true', text: 'KEY' }),
      el('span', { class: 'source-cell' }, [
        el('code', { text: t.prefix }),
        el('span', { class: 'sub', text: t.name || 'unnamed' }),
        networkNote(t),
        scopeBadge(t),
      ]),
      // Third, so it is still on screen when a narrow layout drops the columns after it.
      tokenExpiry(t),
      el('span', { class: 'sub', text: `created ${relativeTime(t.createdAt)}` }),
      el('span', { class: 'sub', text: t.lastUsedAt ? `used ${relativeTime(t.lastUsedAt)}` : 'never used' }),
      el(
        'span',
        { class: 'source-actions' },
        mayMint
          ? [
              el('button', {
                type: 'button',
                class: 'ghost small',
                text: 'Networks',
                'aria-label': `Edit the address allowlist of ${t.name || t.prefix}`,
                onclick: () => openNetworksDialog(project, t),
              }),
              el('button', { type: 'button', class: 'danger small', text: 'Revoke', onclick: () => revoke(project, t) }),
            ]
          : [],
      ),
    ]),
  );

  return el('section', { class: 'panel' }, [
    el('div', { class: 'sources-head' }, [
      el('div', {}, [el('h3', {}, ['MCP access ', authModeBadge(project, true)]), el('p', { text: MODES[mode].blurb })]),
      // Three modes, so this is a choice and no longer a toggle: a two-state button would have to
      // pick which of the other two it means, and an operator would find out by pressing it.
      mayToggle
        ? el(
            'div',
            { class: 'source-actions' },
            Object.entries(MODES)
              .filter(([key]) => key !== mode)
              .map(([key, meta]) => el('button', { type: 'button', class: 'ghost small', text: meta.label, onclick: () => setMode(project, key) })),
          )
        : null,
    ]),

    // A `token` project with no live token is unreachable; say so where the mistake is made. An expired
    // token is still listed, but it opens nothing.
    mode === 'token' && !tokens.some((t) => !isExpired(t))
      ? el('p', { class: 'members-note' }, [
          el('strong', { text: 'No token, no access. ' }),
          tokens.length
            ? 'This project requires a token and every token it has has expired, so nothing can connect to it right now.'
            : 'This project requires a token and has none, so nothing can connect to it right now.',
        ])
      : null,

    // The same mistake one mode along, and a different remedy: tokens do not help here.
    mode === 'account'
      ? el('p', { class: 'members-note' }, [
          el('strong', { text: ACCOUNT_MODE_NOTE.lead }),
          ` ${ACCOUNT_MODE_NOTE.body} The tokens below do not open it.`,
        ])
      : null,

    rows.length ? el('div', {}, rows) : null,

    el('p', { class: 'field-hint token-limits' }, [
      el('strong', { text: 'Rate limits. ' }),
      'A limit per minute can apply to each token (off by default: ',
      el('code', { text: '0' }),
      ' means no limit) and to each address on an open project (60 by default). The limits are instance-wide settings (',
      el('code', { text: 'MCP_RATE_LIMIT_PER_MINUTE' }),
      ', ',
      el('code', { text: 'MCP_RATE_LIMIT_ANON_PER_MINUTE' }),
      ', and per tool ',
      el('code', { text: 'MCP_RATE_LIMIT_TOOLS' }),
      '), not set per token, so there is nothing to edit here. A client over its limit gets ',
      el('code', { text: '429' }),
      ' with a ',
      el('code', { text: 'Retry-After' }),
      ' header.',
    ]),

    mayMint
      ? el('div', { class: 'token-foot' }, [
          el('button', { type: 'button', class: 'ghost small', text: 'New token', onclick: () => openTokenDialog(project) }),
          el('span', { class: 'field-hint', text: 'Shown once when it is created; the server keeps only a hash.' }),
        ])
      : null,

    renderScopeDescription(project),
  ]);
}

/** The header an MCP client has to send. Used by the connect snippets and the created-token dialog. */
export const authHeaderFor = (secret) => `Authorization: Bearer ${secret ?? '<your token>'}`;

// ---------- actions ----------

const MODE_TOAST = {
  open: (name) => `${name} is open again`,
  token: (name) => `${name} now requires an MCP token`,
  account: (name) => `${name} now requires an account that is a member of it`,
};

async function setMode(project, mode) {
  try {
    await api(`/api/projects/${project.id}/mcp-auth`, { method: 'PATCH', body: { mode } });
    project.mcpAuth = mode; // optimistic: the poll would take up to 15 s to catch up
    toast(MODE_TOAST[mode](project.name));
    await loadMcpTokens(true);
    emit('refresh');
  } catch (err) {
    toast(err.message);
  }
}

async function revoke(project, token) {
  try {
    await api(`/api/projects/${project.id}/mcp-tokens/${token.id}`, { method: 'DELETE' });
    toast(`Revoked ${token.name || token.prefix}`);
    await loadMcpTokens(true);
  } catch (err) {
    toast(err.message);
  }
}

// ---------- dialogs ----------

let dialogProject = null;

/** Shows the source checkboxes only while "Only these sources" is chosen. */
function syncScopeChoice() {
  const some = $('#token-form').elements.scope.value === 'some';
  $('#token-sources-list').hidden = !some;
}

/** The project's sources as checkboxes, read fresh: the list the editor chooses from is the one the server will resolve names against. */
async function fillScopeChoices(project) {
  const list = $('#token-sources-list');
  list.replaceChildren();
  $('#token-scope-open-note').hidden = modeOf(project) !== 'open';
  try {
    const sources = await api(`/api/projects/${project.id}/sources`);
    if (dialogProject !== project) return;
    if (sources.length === 0) {
      list.append(el('p', { class: 'field-hint', text: 'This project has no sources yet.' }));
      return;
    }
    for (const source of sources) {
      list.append(
        el('label', { class: 'check' }, [
          el('input', { type: 'checkbox', name: 'source', value: source.name }),
          el('span', {}, [source.name, source.label ? el('span', { class: 'muted', text: ` — ${source.label}` }) : null]),
        ]),
      );
    }
  } catch (err) {
    list.append(el('p', { class: 'form-error', text: err.message }));
  }
}

function openTokenDialog(project) {
  dialogProject = project;
  const form = $('#token-form');
  form.reset();
  $('#token-error').hidden = true;
  syncScopeChoice();
  void fillScopeChoices(project);
  openDialog($('#token-dialog'));
  form.elements.name.focus();
}

let networksTarget = null;

function openNetworksDialog(project, token) {
  networksTarget = { project, token };
  const form = $('#networks-form');
  form.reset();
  $('#networks-for').textContent = token.name ? `${token.name} (${token.prefix})` : token.prefix;
  form.elements.allowedCidrs.value = (token.allowedCidrs ?? []).join('\n');
  $('#networks-error').hidden = true;
  openDialog($('#networks-dialog'));
  form.elements.allowedCidrs.focus();
}

/**
 * The one moment the token exists outside the client's config, so hand over something pasteable.
 *
 * Exported because there are two such moments now: minting one from the panel below, and creating a
 * project — which since ADR-0065 is born requiring a token and is handed its first one with it.
 */
export function showMcpSecret(project, secret) {
  const id = `${project.name}-docs`;
  const url = project.mcpUrl;
  $('#token-secret-value').textContent = secret;
  $('#token-secret-copy').onclick = () => copyText(secret);

  const claudeCode = `claude mcp add --transport http ${id} ${url} \\\n  --header "${authHeaderFor(secret)}"`;
  const cursor = JSON.stringify({ mcpServers: { [id]: { url, headers: { Authorization: `Bearer ${secret}` } } } }, null, 2);
  $('#token-snippet-cli').textContent = claudeCode;
  $('#token-snippet-cli-copy').onclick = () => copyText(claudeCode);
  $('#token-snippet-json').textContent = cursor;
  $('#token-snippet-json-copy').onclick = () => copyText(cursor);

  openDialog($('#token-secret-dialog'));
}

export function initMcpUi() {
  initNetworksUi();
  watchPointer(document);
  const dialog = $('#token-dialog');
  const form = $('#token-form');
  const errorNode = $('#token-error');

  $('#token-cancel').addEventListener('click', () => closeDialog(dialog));
  for (const radio of form.elements.scope) radio.addEventListener('change', syncScopeChoice);
  $('#token-secret-close').addEventListener('click', () => closeDialog($('#token-secret-dialog')));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorNode.hidden = true;
    const submit = $('#token-submit');
    submit.disabled = true;
    try {
      const data = new FormData(form);
      const days = Number(data.get('expiresInDays'));
      const networks = parseNetworkList(data.get('allowedCidrs'));
      if (!networks.ok) {
        errorNode.textContent = networks.message;
        errorNode.hidden = false;
        return;
      }
      // "Every source" sends no `sources` at all; "Only these" sends the ticked names, and none ticked is
      // refused here the way the server refuses `[]` — a token that reads nothing is never what was meant.
      const scoped = data.get('scope') === 'some';
      const sources = scoped ? data.getAll('source').map(String) : null;
      if (scoped && sources.length === 0) {
        errorNode.textContent = 'Tick at least one source, or choose every source.';
        errorNode.hidden = false;
        return;
      }
      const { secret } = await api(`/api/projects/${dialogProject.id}/mcp-tokens`, {
        method: 'POST',
        body: {
          name: String(data.get('name')).trim(),
          expiresInDays: TOKEN_LIFETIMES.includes(days) ? days : null,
          allowedCidrs: networks.value,
          ...(sources ? { sources } : {}),
        },
      });
      closeDialog(dialog);
      showMcpSecret(dialogProject, secret);
      await loadMcpTokens(true);
    } catch (err) {
      errorNode.textContent = err.message;
      errorNode.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
}

/** The allowlist dialog: replaces the token's list; an empty box removes the restriction. */
function initNetworksUi() {
  const dialog = $('#networks-dialog');
  const form = $('#networks-form');
  const errorNode = $('#networks-error');
  $('#networks-cancel').addEventListener('click', () => closeDialog(dialog));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorNode.hidden = true;
    const networks = parseNetworkList(form.elements.allowedCidrs.value);
    if (!networks.ok) {
      errorNode.textContent = networks.message;
      errorNode.hidden = false;
      return;
    }
    const { project, token } = networksTarget;
    const submit = $('#networks-submit');
    submit.disabled = true;
    try {
      const saved = await api(`/api/projects/${project.id}/mcp-tokens/${token.id}`, {
        method: 'PATCH',
        body: { allowedCidrs: networks.value },
      });
      closeDialog(dialog);
      toast(
        saved.allowedCidrs?.length
          ? `${token.name || token.prefix} is limited to ${saved.allowedCidrs.join(', ')}`
          : `${token.name || token.prefix} works from any address`,
      );
      await loadMcpTokens(true);
    } catch (err) {
      errorNode.textContent = err.message;
      errorNode.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
}
