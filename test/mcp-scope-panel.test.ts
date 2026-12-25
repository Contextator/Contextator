import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error - public/ is untyped ES modules the browser loads directly (ADR-0022); see audit-panel.test.ts.
import { bus, state } from '../public/core.js';
// @ts-expect-error - see above.
import { SCOPE_DESCRIPTION_MAX, isEditingScope, renderMcpAccess, scopeDescriptionCount } from '../public/mcp.js';
import { actionLabels, descendants, fakeDocument, type FakeNode } from './helpers/fake-dom.js';

/**
 * **The scope description box shows what is stored, says what is left of the ceiling, and saves through
 * `PATCH /api/projects/:id/scope-description`** ([ADR-0141](../.ssot/ADR.md#adr-0141)). A refusal shows the
 * server's own words and keeps what was typed. The render function is driven from state alone, with the
 * smallest DOM that `el()` needs (`helpers/fake-dom.ts`).
 */

// The panel remembers a draft per project on screen, so every case uses a project of its own.
let counter = 0;
let fetchMock: ReturnType<typeof vi.fn>;

type Access = 'viewer' | 'editor' | 'manager';
type FakeBox = FakeNode & { value: string; disabled?: boolean; hidden?: boolean };

function open(access: Access, scopeDescription: string | null = null) {
  counter += 1;
  const project = { id: `scope-p${counter}`, name: 'handbook', mcpAuth: 'token', access, scopeDescription };
  state.projects = [project];
  state.selectedId = project.id;
  state.mcpTokens = [];
  state.mcpTokensFor = project.id;
  // Never an instance admin: the box answers to the project role alone.
  state.me = { id: 'u1', username: 'someone', role: 'user', projects: { [project.id]: access } };
  const tree = renderMcpAccess(project);
  return { project, tree };
}

const first = (tree: FakeNode, pick: (n: FakeNode) => boolean) => {
  const node = descendants(tree).find(pick);
  if (!node) throw new Error('no such node in the rendered tree');
  return node as FakeBox;
};
const box = (tree: FakeNode) => first(tree, (n) => n.tag === 'textarea');
const saveButton = (tree: FakeNode) => first(tree, (n) => n.tag === 'button' && ['Save', 'Saving…'].includes(n.textContent.trim()));
const failure = (tree: FakeNode) => first(tree, (n) => n.className === 'form-error');
const countText = (tree: FakeNode) => first(tree, (n) => n.getAttribute('id')?.endsWith('-count') === true).textContent;

/** Types into the box the way the browser does: the value changes, then `input` fires. */
function type(tree: FakeNode, text: string) {
  const textarea = box(tree);
  textarea.value = text;
  (textarea.listeners.get('input') as () => void)();
}

const click = async (node: FakeNode) => {
  await (node.listeners.get('click') as () => Promise<void>)();
};

const reply = (status: number, body: unknown) => async () => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });

/** What a `<textarea>` keeps of the operator's place, which `FakeNode` does not model. */
function textareaDocument() {
  const doc = fakeDocument();
  return {
    ...doc,
    createElement: (tag: string) => {
      const node = doc.createElement(tag);
      if (tag !== 'textarea') return node;
      return Object.assign(node, {
        isConnected: false,
        selectionStart: 0,
        selectionEnd: 0,
        selectionDirection: 'none',
        scrollTop: 0,
        focus: vi.fn(),
        setSelectionRange(this: TextBox, start: number, end: number, direction: string) {
          Object.assign(this, { selectionStart: start, selectionEnd: end, selectionDirection: direction });
        },
      });
    },
  };
}

type TextBox = FakeBox & {
  isConnected: boolean;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: string;
  scrollTop: number;
  focus: ReturnType<typeof vi.fn>;
};

const fire = (node: FakeNode, event: string) => (node.listeners.get(event) as () => void)();
const microtasks = () => new Promise<void>((resolve) => queueMicrotask(resolve));

/** Focused, part selected and scrolled, as an operator leaves it when the poll comes round. */
async function inTheMiddleOfTyping(tree: FakeNode) {
  const textarea = box(tree) as TextBox;
  textarea.isConnected = true;
  await microtasks();
  fire(textarea, 'focus');
  Object.assign(textarea, { selectionStart: 2, selectionEnd: 7, selectionDirection: 'backward', scrollTop: 40 });
  fire(textarea, 'scroll');
  return textarea;
}

beforeEach(() => {
  vi.stubGlobal('document', textareaDocument());
  fetchMock = vi.fn(reply(200, { scopeDescription: null }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  state.me = null;
});

describe('scopeDescriptionCount', () => {
  it('counts what is left of the ceiling on the trimmed text, as the route does', () => {
    expect(scopeDescriptionCount('')).toMatchObject({ left: SCOPE_DESCRIPTION_MAX, over: false });
    expect(scopeDescriptionCount(`  ${'a'.repeat(10)}\n\n`).left).toBe(SCOPE_DESCRIPTION_MAX - 10);
    expect(scopeDescriptionCount(null).left).toBe(SCOPE_DESCRIPTION_MAX);
  });

  it('is over only past the ceiling, and says by how much', () => {
    expect(scopeDescriptionCount('a'.repeat(SCOPE_DESCRIPTION_MAX)).over).toBe(false);
    const over = scopeDescriptionCount('a'.repeat(SCOPE_DESCRIPTION_MAX + 1));
    expect(over).toMatchObject({ over: true, left: -1 });
    expect(over.text).toBe(`1 character over the limit of ${SCOPE_DESCRIPTION_MAX}`);
  });
});

describe('the scope description box', () => {
  it('shows the stored description in a labelled box, with what is left', () => {
    const { project, tree } = open('manager', 'Billing handbook: invoices, refunds and tax rules.');
    const textarea = box(tree);
    expect(textarea.value).toBe('Billing handbook: invoices, refunds and tax rules.');

    const label = first(tree, (n) => n.tag === 'label');
    expect(label.textContent).toBe('Scope description');
    expect(label.getAttribute('for')).toBe(textarea.getAttribute('id'));
    expect(textarea.getAttribute('id')).toBe(`scope-description-${project.id}`);
    expect(textarea.getAttribute('aria-describedby')).toContain(`${textarea.getAttribute('id')}-hint`);
    expect(countText(tree)).toBe(
      `${SCOPE_DESCRIPTION_MAX - 'Billing handbook: invoices, refunds and tax rules.'.length} characters left of ${SCOPE_DESCRIPTION_MAX}`,
    );
  });

  it('tells the operator what the agent receives, in one sentence', () => {
    const { tree } = open('manager');
    const hint = first(tree, (n) => n.getAttribute('id')?.endsWith('-hint') === true).textContent;
    expect(hint).toMatch(/agents are told this/i);
    expect(hint).toMatch(/instructions/);
  });

  it('is empty, not "null", for a project with nothing written', () => {
    const { tree } = open('manager', null);
    expect(box(tree).value).toBe('');
    expect(saveButton(tree).disabled).toBe(true);
  });

  it('is read only for anyone who is not the project manager, and offers no Save', () => {
    for (const access of ['viewer', 'editor'] as const) {
      const { tree } = open(access, 'Read me.');
      expect(box(tree).value).toBe('Read me.');
      expect(box(tree).getAttribute('readonly')).toBe('');
      expect(actionLabels(tree)).not.toContain('Save');
    }
  });

  it('leaves the box editable for a manager', () => {
    const { tree } = open('manager', 'x');
    expect(box(tree).getAttribute('readonly')).toBeNull();
    expect(actionLabels(tree)).toContain('Save');
  });
});

describe('saving', () => {
  it('PATCHes /api/projects/:id/scope-description with the trimmed text and shows it saved', async () => {
    fetchMock.mockImplementation(reply(200, { scopeDescription: 'Runbooks and on-call guides.' }));
    const { project, tree } = open('manager', 'old');

    type(tree, '  Runbooks and on-call guides.\n');
    expect(saveButton(tree).disabled).toBe(false);
    await click(saveButton(tree));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe(`/api/projects/${project.id}/scope-description`);
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ scopeDescription: 'Runbooks and on-call guides.' });

    expect(project.scopeDescription).toBe('Runbooks and on-call guides.');
    expect(box(tree).value).toBe('Runbooks and on-call guides.');
    expect(first(tree, (n) => n.getAttribute('role') === 'status').textContent).toBe('Saved.');
    expect(failure(tree).hidden).toBe(true);
    // Nothing differs from what is stored now, so there is nothing more to save.
    expect(saveButton(tree).disabled).toBe(true);
  });

  it('sends null for an emptied box, which is how the route clears it', async () => {
    const { project, tree } = open('manager', 'something');
    type(tree, '   \n');
    await click(saveButton(tree));

    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toEqual({ scopeDescription: null });
    expect(project.scopeDescription).toBeNull();
    expect(box(tree).value).toBe('');
  });

  it('shows the server’s message on a 400 and keeps what was typed', async () => {
    fetchMock.mockImplementation(reply(400, { error: 'invalid_request', message: 'The scope description is at most 2000 characters.' }));
    const { project, tree } = open('manager', 'stored');

    type(tree, 'a longer draft');
    await click(saveButton(tree));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(failure(tree).hidden).toBe(false);
    expect(failure(tree).textContent).toBe('The scope description is at most 2000 characters.');
    expect(failure(tree).getAttribute('role')).toBe('alert');
    expect(box(tree).value).toBe('a longer draft');
    expect(project.scopeDescription).toBe('stored');
    // The operator can fix it and try again.
    expect(saveButton(tree).disabled).toBe(false);
    expect(first(tree, (n) => n.getAttribute('role') === 'status').textContent).toBe('');
  });

  it('clears the error as soon as the text changes again', async () => {
    fetchMock.mockImplementation(reply(400, { message: 'No.' }));
    const { tree } = open('manager', 'stored');
    type(tree, 'draft');
    await click(saveButton(tree));
    expect(failure(tree).hidden).toBe(false);

    type(tree, 'draft, shorter');
    expect(failure(tree).hidden).toBe(true);
  });

  it('refuses over the ceiling before sending, and says so in the counter', async () => {
    const { tree } = open('manager', 'stored');
    type(tree, 'a'.repeat(SCOPE_DESCRIPTION_MAX + 5));

    expect(countText(tree)).toBe(`5 characters over the limit of ${SCOPE_DESCRIPTION_MAX}`);
    expect(box(tree).getAttribute('aria-invalid')).toBe('true');
    expect(saveButton(tree).disabled).toBe(true);
    await click(saveButton(tree));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes exactly the ceiling', async () => {
    fetchMock.mockImplementation(reply(200, { scopeDescription: 'a'.repeat(SCOPE_DESCRIPTION_MAX) }));
    const { tree } = open('manager');
    type(tree, 'a'.repeat(SCOPE_DESCRIPTION_MAX));
    expect(box(tree).getAttribute('aria-invalid')).toBe('false');
    await click(saveButton(tree));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsaved draft when the view is rebuilt, as the poll does', () => {
    const { project, tree } = open('manager', 'stored');
    type(tree, 'half written');

    const rebuilt = renderMcpAccess(project);
    expect(box(rebuilt).value).toBe('half written');
    expect(saveButton(rebuilt).disabled).toBe(false);
  });

  it('gives the rebuilt box the focus, the selection and the scroll of the one it replaces', async () => {
    const { project, tree } = open('manager', 'a stored paragraph');
    const before = await inTheMiddleOfTyping(tree);

    // Chrome's order: the blur arrives while the node being removed still says it is connected.
    fire(before, 'blur');
    before.isConnected = false;
    const after = box(renderMcpAccess(project)) as TextBox;
    after.isConnected = true;
    await microtasks();

    expect(after.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(after).toMatchObject({ selectionStart: 2, selectionEnd: 7, selectionDirection: 'backward', scrollTop: 40 });
  });

  it('does not take the focus back once the operator has left the box', async () => {
    const { project, tree } = open('manager', 'a stored paragraph');
    const before = await inTheMiddleOfTyping(tree);

    fire(before, 'blur');
    await microtasks();
    const after = box(renderMcpAccess(project)) as TextBox;
    after.isConnected = true;
    await microtasks();

    expect(after.focus).not.toHaveBeenCalled();
    expect(after.scrollTop).toBe(40);
  });

  it('shows what was saved even when a poll swapped the projects mid-request', async () => {
    const { project, tree } = open('manager', 'old');
    // Read before the write, so it still carries the old text.
    const polled = { ...project };
    fetchMock.mockImplementation(async () => {
      state.projects = [polled];
      return reply(200, { scopeDescription: 'new' })();
    });
    const refresh = vi.fn();
    bus.addEventListener('refresh', refresh);

    type(tree, 'new');
    await click(saveButton(tree));
    bus.removeEventListener('refresh', refresh);

    expect(polled.scopeDescription).toBe('new');
    expect(box(renderMcpAccess(polled)).value).toBe('new');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('the poll while the box has focus', () => {
  /** The real `schedule()` of app.js, which boots a whole dashboard on import, run on its own. */
  async function pollDelay(): Promise<number> {
    const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
    const source = /^function schedule\(\) \{$[\s\S]*?^\}$/m.exec(app)?.[0];
    if (!source) throw new Error('app.js has no schedule()');
    expect(app).toMatch(/^import \{[^}]*\bisEditingScope\b[^}]*\} from '\.\/mcp\.js';$/m);

    let delay = 0;
    const scope = {
      state: { ...state, projects: [], search: { focused: false }, audit: { focusKey: null } },
      isActive: () => false,
      isWatching: () => false,
      isEditingScope,
      refresh: () => {},
      clearTimeout: () => {},
      setTimeout: (_run: unknown, ms: number) => {
        delay = ms;
      },
      POLL_ACTIVE_MS: 2000,
      POLL_IDLE_MS: 15000,
      POLL_WATCH_MS: 4000,
      POLL_TYPING_MS: 30000,
    };
    new Function(...Object.keys(scope), `${source}\nschedule();`)(...Object.values(scope));
    return delay;
  }

  beforeEach(() => {
    state.view = 'projects';
  });

  afterEach(() => {
    state.view = 'projects';
  });

  it('slows down while a manager is in the box, and not after leaving it', async () => {
    const { tree } = open('manager', 'stored');
    expect(await pollDelay()).toBe(15000);

    const textarea = await inTheMiddleOfTyping(tree);
    expect(await pollDelay()).toBe(30000);

    fire(textarea, 'blur');
    await microtasks();
    expect(await pollDelay()).toBe(15000);
  });

  it('is still slow right after a rebuild, before the new box has its focus back', async () => {
    const { project, tree } = open('manager', 'stored');
    const before = await inTheMiddleOfTyping(tree);

    fire(before, 'blur');
    before.isConnected = false;
    const after = box(renderMcpAccess(project)) as TextBox;
    after.isConnected = true;

    expect(isEditingScope()).toBe(true);
    await microtasks();
    expect(isEditingScope()).toBe(true);
  });

  it('keeps its claim when only the window loses focus', async () => {
    const { tree } = open('manager', 'stored');
    const textarea = await inTheMiddleOfTyping(tree);
    Object.assign(document, { activeElement: textarea });

    fire(textarea, 'blur');
    await microtasks();

    expect(isEditingScope()).toBe(true);
  });

  it('does not count a box that has left the screen', async () => {
    const { tree } = open('manager', 'stored');
    const textarea = await inTheMiddleOfTyping(tree);

    textarea.isConnected = false;

    expect(isEditingScope()).toBe(false);
    expect(await pollDelay()).toBe(15000);
  });

  it('does not count after another view or project is chosen', async () => {
    const { project, tree } = open('manager', 'stored');
    await inTheMiddleOfTyping(tree);

    state.view = 'users';
    expect(isEditingScope()).toBe(false);
    state.view = 'projects';
    state.selectedId = `${project.id}-other`;
    expect(isEditingScope()).toBe(false);
  });

  it('forgets the focus of a box removed with nothing to replace it, as when the view changes', async () => {
    const { project, tree } = open('manager', 'stored');
    const before = await inTheMiddleOfTyping(tree);

    fire(before, 'blur');
    before.isConnected = false;
    await microtasks();

    const later = box(renderMcpAccess(project)) as TextBox;
    later.isConnected = true;
    await microtasks();
    expect(later.focus).not.toHaveBeenCalled();
    expect(isEditingScope()).toBe(false);
  });

  it('does not count a read-only box', async () => {
    const { tree } = open('viewer', 'Read me.');
    await inTheMiddleOfTyping(tree);

    expect(isEditingScope()).toBe(false);
  });
});
