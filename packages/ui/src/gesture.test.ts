import { expect, test } from 'vitest';
import { runGesture } from './gesture.ts';
import { createMemoryHost } from './memory-host.ts';
import { createStore } from './store.ts';

async function createGestureFixture() {
  const events: Array<{ name: string; arg?: unknown }> = [];
  const host = createMemoryHost('');
  const rawWrite = host.fs.write;
  let pendingWriteGate: PromiseWithResolvers<void> | undefined;
  let pendingShowGate: PromiseWithResolvers<void> | undefined;
  const writeStarted = Promise.withResolvers<void>();
  const showStarted = Promise.withResolvers<void>();

  host.fs.write = async (name, text) => {
    events.push({ name: 'write-start', arg: name });
    writeStarted.resolve();
    if (pendingWriteGate) await pendingWriteGate.promise;
    await rawWrite(name, text);
    events.push({ name: 'write-end', arg: name });
  };
  host.window.hide = async () => {
    events.push({ name: 'hide' });
  };
  host.window.show = async options => {
    events.push({ name: 'show-start', arg: options });
    showStarted.resolve();
    if (pendingShowGate) await pendingShowGate.promise;
    events.push({ name: 'show-end', arg: options });
  };

  const store = await createStore(host);
  store.on('focus-input', () => {
    events.push({ name: 'focus-input' });
  });

  return {
    events,
    host,
    store,
    writeStarted,
    showStarted,
    deferWrite: () => {
      pendingWriteGate = Promise.withResolvers<void>();
      return pendingWriteGate;
    },
    deferShow: () => {
      pendingShowGate = Promise.withResolvers<void>();
      return pendingShowGate;
    },
  };
}

test('focused: hides without capturing or showing', async () => {
  const { events, store, host } = await createGestureFixture();
  await runGesture({ focused: true, selection: 'hello' }, store, host);
  expect(events).toEqual([{ name: 'hide' }]);
  expect(store.snapshot().pages[0]?.items).toEqual([]);
});

test('selection: awaits capture write before showing without focus', async () => {
  const { events, store, host, writeStarted, deferWrite } = await createGestureFixture();
  const writeGate = deferWrite();

  const running = runGesture({ focused: false, selection: 'selected text' }, store, host);
  await writeStarted.promise;
  // Panel must not show until the capture finishes writing.
  expect(events).toEqual([{ name: 'write-start', arg: 'notes.md' }]);

  writeGate.resolve();
  await running;

  expect(store.snapshot().pages[0]?.items.map(item => item.text)).toEqual(['selected text']);
  expect(events).toEqual([
    { name: 'write-start', arg: 'notes.md' },
    { name: 'write-end', arg: 'notes.md' },
    { name: 'show-start', arg: { focus: false } },
    { name: 'show-end', arg: { focus: false } },
  ]);
});

test.each([null, ''])(
  'no selection (%j): awaits show({focus: true}) before emitting focus-input',
  async selection => {
    const { events, store, host, showStarted, deferShow } = await createGestureFixture();
    const showGate = deferShow();

    const running = runGesture({ focused: false, selection }, store, host);
    await showStarted.promise;
    // Composer focus must wait until show({ focus: true }) resolves.
    expect(events).toEqual([{ name: 'show-start', arg: { focus: true } }]);

    showGate.resolve();
    await running;

    expect(store.snapshot().pages[0]?.items).toEqual([]);
    expect(events).toEqual([
      { name: 'show-start', arg: { focus: true } },
      { name: 'show-end', arg: { focus: true } },
      { name: 'focus-input' },
    ]);
  },
);
