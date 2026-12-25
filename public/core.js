// Shared building blocks of the Contextator dashboard — plain ES module, no build step.
// Everything here is used by more than one of app.js / auth.js / users.js / members.js.

const TOKEN_KEY = 'contextator_admin_token';

export const ICON = {
  copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15V6a2 2 0 0 1 2-2h9"></path></svg>',
  refresh:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>',
  trash:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"></path></svg>',
  plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>',
};

export const $ = (sel) => document.querySelector(sel);

export const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html')
      node.innerHTML = v; // static icon markup only, never user data
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  for (const child of [].concat(children)) if (child != null) node.append(child);
  return node;
};

export const icon = (name) => el('span', { class: 'icon-wrap', html: ICON[name], 'aria-hidden': 'true' });

/**
 * One object shared by every module. Feature modules read and write their own keys;
 * `bus` below is how they ask app.js to re-render without importing it back (that would be a cycle).
 */
export const state = {
  me: null, // { id, username, displayName, role, mustChangePassword, projects: { <id>: 'viewer'|'editor' } }
  view: 'projects', // 'projects' | 'users' | 'audit' | 'tokens'
  projects: [],
  health: null,
  selectedId: null,
  runs: [], // index-run history of the selected project
  runsFor: null, // project id the runs belong to
  runsStamp: null, // finishedAt of the newest job seen; refetch when it changes
  sources: [], // document sources of the selected project
  sourcesFor: null,
  sourcesStamp: null,
  members: [], // project members of the selected project
  membersFor: null,
  mcpTokens: [], // MCP tokens of the selected project
  mcpTokensFor: null,
  /** The quota panel (quotas.js): limits and usage of the selected project, from its detail route (ADR-0117). */
  quotas: {
    projectId: null,
    /** `{ documents, chunks, uploadBytes }`, each `{ limit, used, inherited }`; null until read. */
    data: null,
    /** The project and its counts the data answers; a change of either refetches. */
    loadedKey: null,
    status: 'idle', // 'idle' | 'loading' | 'done' | 'error'
    error: '',
  },
  users: [], // the account list, only while the users view is open
  usersLoaded: false,
  apiTokens: [], // the signed-in account's own bearer API tokens (ADR-0076), only while ~tokens is open
  apiTokensLoaded: false,
  confirmDeleteSource: null,
  confirmDeleteUser: null,
  confirmDeleteApiToken: null,
  confirmUnlinkOidc: false, // the SSO panel's own confirm-before-destroy flag (public/tokens.js)
  filter: '',
  connectTab: 0,
  /**
   * The search panel (search.js), whole. app.js rebuilds #detail on every poll, so a query typed
   * into the DOM would be thrown away a second or two later — the caret and the focus flag are here
   * for the same reason, and `projectId` is what clears the hits when the selection moves.
   */
  search: {
    projectId: null,
    query: '',
    limit: 5,
    /**
     * The filters search_docs takes, so the panel asks what an agent can ask — the first two from
     * ADR-0042, `version` from ADR-0058.
     */
    source: '',
    pathPrefix: '',
    version: '',
    caret: 0,
    focused: false,
    status: 'idle', // 'idle' | 'searching' | 'done' | 'error'
    error: '',
    ranQuery: '', // the query the hits below actually answer
    hits: [],
    /** Whether the agent would have been told "no good match" instead of the hits below. */
    belowFloor: false,
    scoreFloor: 0,
  },
  /**
   * The query-log panel (queries.js), whole, and here for the same reason state.search is: app.js
   * rebuilds #detail on every poll, so a chosen tab, a window length or a picked retrieval
   * configuration held in the DOM would be thrown away a second or two later — while somebody is
   * reading the table it belongs to.
   */
  queries: {
    projectId: null,
    tab: 'questions', // 'questions' | 'documents' | 'chunks' | 'volume'
    days: 7,
    actor: 'mcp',
    /** An MCP token id (0.4-06): only that token's searches are read. null is every token. */
    token: null,
    /** `<model>@<generation>@<floor|none>`, or null for whichever configuration the server picked. */
    configKey: null,
    /** The request the data in hand answers; a change of any part of it is what refetches. */
    loadedKey: null,
    loadedAt: null,
    status: 'idle', // 'idle' | 'loading' | 'done' | 'error'
    error: '',
    data: null,
    confirmPurge: false,
    /** A relevance floor chosen but not applied (null is the server's default); undefined when none is. */
    floorPending: undefined,
    /** What floorPending would have done to the window: { key, status, data, error }. */
    floorPreview: null,
  },
  /** The suggested relevance floors of the open project (floor-suggestions.js): `data` is the route's `{ current, suggestions }`. */
  floorSuggestions: {
    projectId: null,
    status: 'idle', // 'idle' | 'loading' | 'done' | 'error'
    error: '',
    data: null,
    /** What the last measure/apply said, when it was an outcome rather than a result (too little data, busy, …). */
    notice: '',
    busy: false,
    showAll: false,
    /** What the list in hand was read against (floor-suggestions.js `suggestionsReadKey`); a different key reads again. */
    readKey: null,
    /** When the list was last read, and until when to keep reading it after the model or generation changed (the server stores its suggestion a little later). */
    readAt: 0,
    watchUntil: 0,
  },
  /** The eval runs of the open project (eval.js): the server's own runs of the golden set, newest first (ADR-0124). */
  evalRuns: {
    projectId: null,
    status: 'idle', // 'idle' | 'loading' | 'done' | 'error'
    error: '',
    runs: [],
    /** The project and the state of its index the runs in hand were read for; a change of either reads again. */
    loadedKey: null,
    /** A run is being asked for (the POST is in flight). */
    busy: false,
    /** What the last ask or wait said, when it was an outcome rather than a result (busy, no questions, no row came). */
    notice: '',
    /** A run asked for by hand and not yet in the list: `{ runId, since }`. */
    pending: null,
    shown: 10,
    /** Ids of the runs whose details are open; held here because #detail is rebuilt on every poll. */
    open: [],
    /** When the newest run was last asked for on its own, and until when to ask faster (eval.js: the server starts runs by itself). */
    peekedAt: 0,
    watchUntil: 0,
    /** The server time (ms) the thing the watch waits for a run after happened; a run that finished after it closes the watch. */
    watchSince: 0,
  },
  /** The golden questions of the open project (golden.js): the stored set, how much of it is drawn, and which row awaits a delete confirmation. */
  golden: {
    projectId: null,
    status: 'idle', // 'idle' | 'loading' | 'done' | 'error'
    error: '',
    questions: [],
    shown: 25,
    confirmDelete: null,
  },
  /**
   * The audit panel (audit.js), whole, and here for the reason state.search and state.queries are:
   * app.js rebuilds #detail on every poll, so a chosen filter, the page somebody has paged to, and
   * the control they are typing into would all be thrown away a second or two later.
   *
   * Every key the panel reads is declared here rather than assembled on the fly, and
   * test/dashboard-wiring.test.ts checks that the two files still agree — a `state.audit.actorName`
   * that nothing declares reads `undefined` in the browser and fails nowhere else.
   */
  audit: {
    /** The filters, exactly as the endpoint takes them. `''` means "not filtering by this". */
    actor: '',
    actorUser: '', // an account id: its own events and its API tokens' events
    project: '', // a project id, or 'none' for the events that belong to no project
    action: '',
    from: '', // YYYY-MM-DD, UTC — the panel says so beside the inputs
    to: '',
    /** The cursor of the page on screen, and the stack of the ones behind it, so Newer can go back. */
    cursor: null,
    back: [],
    nextCursor: null,
    /** The request the rows in hand answer; a change of any part of it is what refetches. */
    loadedKey: null,
    loadedAt: null,
    status: 'idle', // 'idle' | 'loading' | 'done' | 'error'
    error: '',
    events: [],
    /** The distinct actors, accounts, actions and projects the pickers offer; kept from the last unpaged load. */
    filters: null,
    retentionDays: null,
    /** Which control had focus when the last rebuild wiped the panel, and where its caret was. */
    focusKey: null,
    caret: 0,
  },
  confirmDelete: null,
  /** One expiry per kind of confirmation: opening one must not cancel another's, which would leave it armed for good. */
  confirmTimers: {},
  timer: null,
  redirecting: false,
};

/**
 * Whether a panel is waiting for something the server will write on its own (a run of the golden set, the
 * floor suggestion measured after a re-index). The poll runs faster while one is, because a panel can only
 * look when the poll calls it.
 */
export const isWatching = (now = Date.now()) => now < state.evalRuns.watchUntil || now < state.floorSuggestions.watchUntil;

/** Feature modules `emit('refresh')`; app.js listens. Keeps the import graph a DAG. */
export const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
export const onBus = (type, fn) => bus.addEventListener(type, fn);

/**
 * Puts an armed confirm button back as it reads unarmed, in place: the redraw that would do it is skipped
 * while the scope description box is in use (ADR-0141). The click decides from state either way.
 */
export function disarmButton(kind, ...content) {
  const button = $(`#detail [data-confirm="${kind}"]`);
  if (!button) return;
  button.classList.remove('confirm');
  button.replaceChildren(...content);
}

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

/**
 * Sends the browser to the sign-in page once, keeping where we were so it can come back.
 * Guarded because the poll timer and several in-flight requests can all see the same 401.
 */
export function gotoLogin() {
  if (state.redirecting) return;
  state.redirecting = true;
  clearTimeout(state.timer);
  toast('Session expired — signing in again');
  const next = encodeURIComponent(location.pathname + location.search + location.hash);
  setTimeout(() => location.replace(`/login?next=${next}`), 800);
}

/** The server locks every other endpoint until a temporary password has been replaced. */
export function gotoChangePassword() {
  if (state.redirecting) return;
  state.redirecting = true;
  clearTimeout(state.timer);
  location.replace('/change-password');
}

// How far the server's clock is ahead of this browser's, from the `Date` header of the last API
// response. Whatever the server decides by its own clock — a token's expiry, say — is shown by it too,
// so a browser running a few minutes late does not call a refused token live.
let serverClockOffset = 0;

function noteServerClock(res) {
  const at = Date.parse(res.headers?.get?.('date') ?? ''); // test doubles may carry no headers
  if (Number.isFinite(at)) serverClockOffset = at - Date.now();
}

/** The current time by the server's clock, as far as the last response told us (one-second grain). */
export function serverNow() {
  return Date.now() + serverClockOffset;
}

async function readBody(res) {
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/** Session lives in an HttpOnly cookie the browser attaches by itself; no header to add. */
export async function api(path, { method = 'GET', body } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  noteServerClock(res);
  if (res.status === 401) {
    gotoLogin();
    throw new ApiError(401, { message: 'Not signed in' });
  }
  if (res.status === 204) return null;
  const json = await readBody(res);
  if (res.status === 403 && json?.error === 'password_change_required') gotoChangePassword();
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

/** Multipart sibling of api(): FormData sets its own content-type boundary. */
export async function postForm(path, form) {
  const headers = { accept: 'application/json' };
  const res = await fetch(path, { method: 'POST', headers, body: form });
  if (res.status === 401) {
    gotoLogin();
    throw new ApiError(401, { message: 'Not signed in' });
  }
  const json = await readBody(res);
  if (res.status === 403 && json?.error === 'password_change_required') gotoChangePassword();
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

/** Older versions kept the admin token here; the Cookie Policy promises the dashboard clears it. */
export function clearLegacyToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable (private mode etc.) */
  }
}

// ---------- formatting ----------

export function relativeTime(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d} d ago`;
  return new Date(iso).toLocaleDateString();
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

export function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** First line of an error, shortened for the project list. */
export function shortError(message, max = 40) {
  const line = String(message || '')
    .split('\n')[0]
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export const fmt = (n) => new Intl.NumberFormat().format(n ?? 0);

export const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Up to two letters for an avatar; falls back to the first character of whatever we have. */
export function initials(name) {
  const parts = String(name || '')
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  const letters = parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[1][0];
  return letters.toUpperCase();
}

// ---------- shared widgets ----------

export function stat(label, value, sub, title, mono = false, warn = false) {
  return el('div', { class: 'stat' }, [
    el('span', { class: 'label', text: label }),
    el('span', { class: `value${mono ? ' mono' : ''}`, text: value, title: title || undefined }),
    sub ? el('span', { class: `sub${warn ? ' warn' : ''}`, text: sub }) : null,
  ]);
}

let toastTimer;
export function toast(message) {
  let node = $('.toast');
  if (!node) {
    node = el('div', { class: 'toast', role: 'status' });
    document.body.append(node);
  }
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 1800);
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      // Plain-http LAN origins have no navigator.clipboard.
      const ta = el('textarea', { style: 'position:fixed;opacity:0;top:0;left:0' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Copied');
  } catch {
    toast('Copy failed — select the text manually');
  }
}

/** A dialog that works whether or not the browser implements showModal(). */
export function openDialog(dialog) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

export function closeDialog(dialog) {
  if (dialog.open) dialog.close();
  else dialog.removeAttribute('open');
}
