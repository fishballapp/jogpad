// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { App } from './App.tsx';
import { HostProvider } from './context.tsx';
import { createMemoryHost } from './memory-host.ts';
import { createStore } from './store.ts';

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
const originalIsContentEditable = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'isContentEditable',
);

beforeAll(() => {
  // jsdom has no matchMedia; the theme hook asks it for the system appearance.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  });

  // Nor isContentEditable, which tells the key handler an item is being edited.
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      return this.closest('[contenteditable="true"]') !== null;
    },
  });
});

afterAll(() => {
  if (originalMatchMedia) {
    Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  } else {
    Reflect.deleteProperty(window, 'matchMedia');
  }
  if (originalIsContentEditable) {
    Object.defineProperty(HTMLElement.prototype, 'isContentEditable', originalIsContentEditable);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'isContentEditable');
  }
});

afterEach(cleanup);

async function renderPadWithDeletedItem() {
  const host = createMemoryHost('## Inbox\n\n- [ ] one\n- [ ] two\n');
  const store = await createStore(host);
  render(
    <HostProvider host={host} store={store}>
      <App />
    </HostProvider>,
  );
  const itemTexts = () => store.snapshot().pages[0]?.items.map(item => item.text);
  fireEvent.click(screen.getByText('one'));
  fireEvent.keyDown(document.body, { key: 'Backspace' });
  await screen.findByText('1 item removed');
  // Flush passive effects so the window keydown listener closes over the new removal.
  await act(async () => {});
  expect(itemTexts()).toEqual(['two']);
  return { itemTexts };
}

const pressCommandZ = (target: Element) => fireEvent.keyDown(target, { key: 'z', metaKey: true });

test('⌘Z in the list brings the deleted items back', async () => {
  const { itemTexts } = await renderPadWithDeletedItem();
  pressCommandZ(document.body);
  expect(itemTexts()).toEqual(['one', 'two']);
  expect(screen.queryByText('1 item removed')).toBeNull();
});

test('⌘Z while typing is left to the field, and the Undo button still works', async () => {
  const { itemTexts } = await renderPadWithDeletedItem();

  pressCommandZ(screen.getByPlaceholderText('Next prompt'));
  expect(itemTexts(), 'the composer keeps ⌘Z').toEqual(['two']);

  fireEvent.doubleClick(screen.getByText('two'));
  const editor = screen.getByText('two');
  expect(editor.isContentEditable).toBe(true);
  pressCommandZ(editor);
  expect(itemTexts(), 'an item being edited keeps ⌘Z').toEqual(['two']);
  expect(screen.queryByText('1 item removed')).not.toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /Undo/ }));
  expect(itemTexts()).toEqual(['one', 'two']);
  expect(screen.queryByText('1 item removed')).toBeNull();
});
