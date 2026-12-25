import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error - public/ is untyped ES modules the browser loads directly (ADR-0022); see audit-panel.test.ts.
import { disarmButton, el, state } from '../public/core.js';
// @ts-expect-error - see above.
import { renderGolden } from '../public/golden.js';
// @ts-expect-error - see above.
import { renderQueries } from '../public/queries.js';
import { descendants, fakeDocument, type FakeNode } from './helpers/fake-dom.js';

/**
 * **A confirmation that has run out does not delete, even from a button drawn while it stood.** `#detail` is
 * not redrawn while the scope description box is in use ([ADR-0141](../.ssot/ADR.md#adr-0141)), so every case
 * here keeps the node it first rendered and clicks that one.
 */

type Button = FakeNode & { classList: { remove: (name: string) => void }; replaceChildren: (...nodes: string[]) => void };

/** The button on screen, which `disarmButton` finds by its `data-confirm` and rewrites in place. */
let onScreen: Button | null = null;

function screen(node: FakeNode): Button {
  onScreen = Object.assign(node, {
    classList: {
      remove: (name: string) => {
        node.className = node.className
          .split(' ')
          .filter((c) => c !== name)
          .join(' ');
      },
    },
    replaceChildren: (...content: string[]) => {
      node.textContent = content.filter((c) => typeof c === 'string').join('');
    },
  });
  return onScreen;
}

const click = (node: FakeNode) => (node.listeners.get('click') as () => void)();
const sent = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url);

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  onScreen = null;
  const doc = fakeDocument();
  vi.stubGlobal('document', {
    ...doc,
    // A toast is appended to the body and shown with a class.
    createElement: (tag: string) => Object.assign(doc.createElement(tag), { classList: { add: () => {}, remove: () => {} } }),
    body: { append: () => {} },
    querySelector: (selector: string) => {
      const kind = /data-confirm="(\w+)"/.exec(selector)?.[1];
      return kind && onScreen?.getAttribute('data-confirm') === kind ? onScreen : null;
    },
  });
  // The body answers the golden panel's reload after a delete; the DELETEs ignore it.
  fetchMock = vi.fn(async () => ({ status: 200, ok: true, text: async () => '{"questions":[]}' }));
  vi.stubGlobal('fetch', fetchMock);
  state.view = 'projects';
  state.me = { id: 'u1', username: 'root', role: 'root', projects: {} };
  state.projects = [{ id: 'p1', name: 'handbook', status: 'idle', access: 'manager' }];
  state.selectedId = 'p1';
  Object.assign(state, { confirmDelete: null, confirmDeleteSource: null, confirmTimer: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  state.me = null;
});

describe('the two Deletes of app.js, clicked on the button that was drawn', () => {
  /** The real builders and handlers of app.js, which boots a whole dashboard on import, run on their own. */
  async function deletes() {
    const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
    const part = (name: string) => {
      const source = new RegExp(`^(async )?function ${name}\\([^)]*\\) \\{$[\\s\\S]*?^\\}$`, 'm').exec(app)?.[0];
      if (!source) throw new Error(`app.js has no ${name}()`);
      return source;
    };
    const names = [
      'projectDeleteButton',
      'clickDelete',
      'askDelete',
      'remove',
      'sourceDeleteButton',
      'clickDeleteSource',
      'askDeleteSource',
      'removeSource',
    ];
    const scope = {
      state,
      el,
      disarmButton,
      icon: () => null,
      isActive: (p: { status: string }) => p.status === 'indexing',
      // Held: nothing is redrawn, which is the whole point.
      renderDetail: () => {},
      api: async (url: string, init?: { method: string }) => fetch(url, init),
      toast: () => {},
      refresh: async () => {},
      loadSources: async () => {},
      setTimeout,
      clearTimeout,
    };
    return new Function(...Object.keys(scope), `${names.map(part).join('\n')}\nreturn { projectDeleteButton, sourceDeleteButton };`)(
      ...Object.values(scope),
    ) as {
      projectDeleteButton: (project: unknown, busy: boolean) => FakeNode;
      sourceDeleteButton: (project: unknown, source: unknown, busy: boolean) => FakeNode;
    };
  }

  const SOURCE = { id: 's1', name: 'docs' };
  const CASES = [
    { what: 'project', path: '/api/projects/p1', armed: 'Confirm delete', stateKey: 'confirmDelete', id: 'p1' },
    { what: 'source', path: '/api/projects/p1/sources/s1', armed: 'Confirm', stateKey: 'confirmDeleteSource', id: 's1' },
  ] as const;

  /** Arms it, then returns the button as a redraw at that moment would have drawn it. */
  async function armed({ what, stateKey, id }: (typeof CASES)[number]) {
    const { projectDeleteButton, sourceDeleteButton } = await deletes();
    const draw = () => (what === 'project' ? projectDeleteButton(state.projects[0], false) : sourceDeleteButton(state.projects[0], SOURCE, false));
    click(draw());
    expect(state[stateKey]).toBe(id);
    return screen(draw());
  }

  for (const one of CASES) {
    it(`${one.what}: the second click inside the window sends the DELETE`, async () => {
      const button = await armed(one);
      expect(button.textContent).toBe(one.armed);
      expect(sent(fetchMock)).toEqual([]);

      await vi.advanceTimersByTimeAsync(5_000);
      click(button);

      expect(sent(fetchMock)).toEqual([one.path]);
    });

    it(`${one.what}: one click after the window sends nothing and reads unarmed until then`, async () => {
      const button = await armed(one);

      await vi.advanceTimersByTimeAsync(7_000);
      expect(button.textContent).toBe('Delete');
      expect(button.className).not.toContain('confirm');
      click(button);
      await vi.advanceTimersByTimeAsync(0);

      expect(sent(fetchMock)).toEqual([]);
      // It armed again, so the click after it is the confirmation.
      expect(state[one.stateKey]).toBe(one.id);
    });

    it(`${one.what}: nothing is sent once an index run has started, whatever the button still shows`, async () => {
      const button = await armed(one);

      state.projects = [{ ...state.projects[0], status: 'indexing' }];
      click(button);
      await vi.advanceTimersByTimeAsync(0);

      expect(sent(fetchMock)).toEqual([]);
    });
  }
});

describe('clearing the query log', () => {
  const clear = () => {
    state.queries.data = { logEnabled: true, totals: {}, window: { retentionDays: 30 }, questions: [], gaps: [], actors: [], configurations: [] };
    state.queries.projectId = 'p1';
    state.queries.status = 'done';
    const tree = renderQueries(state.projects[0]) as FakeNode;
    const button = descendants(tree).find((n) => n.tag === 'button' && /Clear the log|Confirm — delete every row/.test(n.textContent));
    if (!button) throw new Error('no purge button');
    return button;
  };

  it('deletes on the second click inside the window, and not from a button that outlived it', async () => {
    state.queries.confirmPurge = false;
    click(clear());
    const button = screen(clear());
    expect(button.textContent).toBe('Confirm — delete every row');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(button.textContent).toBe('Clear the log');
    click(button);
    expect(sent(fetchMock)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    click(button);
    expect(sent(fetchMock)).toEqual(['/api/projects/p1/query-log']);
  });
});

describe('deleting a golden question', () => {
  const question = { id: 'q1', key: 'reset', lang: 'en', query: 'How?', expectFile: 'a.md', expectHeading: null, tags: [], note: null };

  it('sends one DELETE, however stale the confirming button is', async () => {
    Object.assign(state.golden, { projectId: 'p1', status: 'done', error: '', questions: [question], shown: 25, confirmDelete: 'q1' });
    const tree = renderGolden(state.projects[0]) as FakeNode;
    const button = descendants(tree).find((n) => n.tag === 'button' && n.textContent === 'Confirm');
    if (!button) throw new Error('no confirm button');

    click(button);
    click(button);
    await vi.advanceTimersByTimeAsync(0);

    expect(sent(fetchMock)).toEqual(['/api/projects/p1/golden-questions/q1']);
  });
});
