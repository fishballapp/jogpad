import { expect, test } from 'vitest';
import type { FileName, Host } from './host.ts';
import { parseDoc } from './model.ts';
import { createStore } from './store.ts';

type PendingWrite = {
  name: FileName;
  text: string;
  resolve: () => void;
  reject: (error: Error) => void;
};

/**
 * In-memory host that echoes every write back to watchers (like the desktop)
 * and offers explicit Promise.withResolvers gates to pause/release writes
 * deterministically without real timers.
 */
function createTestHost(initialFiles: Partial<Record<FileName, string>> = {}) {
  const disk = new Map<FileName, string>(
    Object.entries(initialFiles).filter(
      (entry): entry is [FileName, string] => entry[1] !== undefined,
    ),
  );
  const trayCalls: boolean[] = [];
  const clipboardWrites: string[] = [];
  const storedFiles: string[] = [];
  const watchers = new Map<FileName, Set<() => void>>();
  const pendingWatcherRuns = new Set<Promise<unknown>>();
  const writes: string[] = [];
  const removed: string[] = [];
  const failures: {
    readNotes: Error | null;
    isWriteNotesFailing: boolean;
    clipboard: Error | null;
  } = {
    readNotes: null,
    isWriteNotesFailing: false,
    clipboard: null,
  };

  let isWritePaused = false;
  const pendingWrites: PendingWrite[] = [];
  const writeWaiters: Array<PromiseWithResolvers<PendingWrite>> = [];

  function notifyWatchers(name: FileName) {
    for (const callback of watchers.get(name) ?? []) {
      const outcome: unknown = callback();
      if (outcome instanceof Promise) {
        pendingWatcherRuns.add(outcome);
        void outcome.finally(() => pendingWatcherRuns.delete(outcome));
      }
    }
  }

  async function flushWatchers() {
    while (pendingWatcherRuns.size > 0) {
      await Promise.all([...pendingWatcherRuns]);
    }
  }

  async function externalWrite(name: FileName, text: string) {
    disk.set(name, text);
    notifyWatchers(name);
    await flushWatchers();
  }

  function waitForWrite(): Promise<PendingWrite> {
    const queued = pendingWrites.shift();
    if (queued) return Promise.resolve(queued);
    const waiter = Promise.withResolvers<PendingWrite>();
    writeWaiters.push(waiter);
    return waiter.promise;
  }

  const host: Host = {
    fs: {
      read: async name => {
        if (name === 'notes.md' && failures.readNotes) throw failures.readNotes;
        return disk.get(name) ?? null;
      },
      write: async (name, text) => {
        if (failures.isWriteNotesFailing && name === 'notes.md') throw new Error('disk full');
        if (isWritePaused) {
          const gate = Promise.withResolvers<void>();
          const entry: PendingWrite = {
            name,
            text,
            resolve: gate.resolve,
            reject: gate.reject,
          };
          const waiter = writeWaiters.shift();
          if (waiter) {
            waiter.resolve(entry);
          } else {
            pendingWrites.push(entry);
          }
          await gate.promise;
        }
        disk.set(name, text);
        writes.push(text);
        notifyWatchers(name);
      },
      watch: async (name, callback) => {
        const set = watchers.get(name) ?? new Set();
        watchers.set(name, set);
        set.add(callback);
        return () => set.delete(callback);
      },
      describe: async name => name,
      reveal: async () => {},
    },
    clipboard: {
      write: async text => {
        if (failures.clipboard) throw failures.clipboard;
        clipboardWrites.push(text);
      },
    },
    attachments: {
      put: async (_bytes, name) => {
        storedFiles.push(name);
        return `attachments/${name}`;
      },
      url: ref => ref,
      path: async ref => `/data/${ref}`,
      reveal: async () => {},
      remove: async ref => {
        removed.push(ref);
      },
      copyImage: async () => {},
      preview: async () => {},
    },
    window: {
      show: async () => {},
      hide: async () => {},
      activate: async () => {},
      close: async () => {},
      quit: async () => {},
      startDragging: () => {},
      onFocusChanged: async () => () => {},
      setZoom: async () => {},
      setTheme: async () => {},
    },
    permissions: {
      status: async () => ({ isTrusted: true, isInputMonitoringGranted: true }),
      onChange: async () => () => {},
      request: async () => {},
    },
    updates: {
      version: async () => 'test',
      check: async () => null,
      install: async () => {},
      onCheckRequested: async () => () => {},
    },
    settings: { open: async () => {} },
    tray: {
      setVisible: async isVisible => {
        trayCalls.push(isVisible);
      },
    },
    onGesture: async () => () => {},
  };

  return {
    host,
    disk,
    writes,
    removed,
    failures,
    trayCalls,
    clipboardWrites,
    storedFiles,
    pendingWrites,
    pauseWrites: () => {
      isWritePaused = true;
    },
    waitForWrite,
    flushWatchers,
    externalWrite,
  };
}

test('unreadable notes.md enters read-only mode without overwriting disk or storing attachments', async () => {
  const { host, writes, storedFiles, failures } = createTestHost();
  failures.readNotes = new Error('permission denied');

  const store = await createStore(host);
  expect(store.snapshot().read_only).toBe(true);
  expect(store.snapshot().error).toBe('Could not read notes.md: Error: permission denied');
  expect(writes).toEqual([]);

  await store.capture('should not overwrite');
  expect(writes).toEqual([]);

  await expect(store.addItem('with file', undefined, [new File([], 'a.png')])).rejects.toThrow(
    'Nothing is being saved, so nothing can be attached.',
  );
  expect(storedFiles).toEqual([]);
});

test('launch initializes a missing notes.md once but never rewrites an existing one', async () => {
  const missing = createTestHost();
  await createStore(missing.host);
  expect(missing.writes).toEqual(['## Inbox\n\n\n']);

  const unmodeledMarkdown = 'Freeform intro prose\n\n## Inbox\n\n- [ ] kept\n';
  const existing = createTestHost({ 'notes.md': unmodeledMarkdown });
  await createStore(existing.host);
  expect(existing.writes).toEqual([]);
  expect(existing.disk.get('notes.md')).toBe(unmodeledMarkdown);
});

test('copyAsList resolves attachment paths and skips checking off when clipboard write fails', async () => {
  const { host, clipboardWrites, failures } = createTestHost();
  const store = await createStore(host);
  await store.addItem('check invoice', undefined, [new File([], 'inv.pdf')]);
  const itemId = store.snapshot().pages[0]!.items[0]!.id;

  failures.clipboard = new Error('clipboard locked');
  await expect(store.copyAsList([itemId])).rejects.toThrow('clipboard locked');
  expect(store.snapshot().pages[0]!.items[0]!.isDone).toBe(false);

  failures.clipboard = null;
  const copied = await store.copyAsList([itemId]);
  expect(copied).toBe('Attached: `/data/attachments/inv.pdf`\ncheck invoice');
  expect(clipboardWrites).toEqual([copied]);
  expect(store.snapshot().pages[0]!.items[0]!.isDone).toBe(true);
});

test('a write that never landed takes no files away', async () => {
  const { host, removed, failures } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);
  const itemId = store.model.doc.pages[0]!.items[0]!.id;

  failures.isWriteNotesFailing = true;
  const removal = await store.deleteItems([itemId]);
  if (!removal) throw new Error('nothing was deleted');
  await store.releaseRemoval(removal);
  expect(removed, 'notes.md on disk still mentions a.png').toEqual([]);
  expect(store.snapshot().error).toBe('Could not write notes.md: Error: disk full');

  // Once a write lands again, the file goes.
  failures.isWriteNotesFailing = false;
  await store.addItem('two');
  expect(removed).toEqual(['attachments/a.png']);
});

test('brackets in a file name cannot break the link', async () => {
  const { host } = createTestHost();
  const store = await createStore(host);
  await store.addItem('x', undefined, [new File([], 'report]final[v2].png')]);
  expect(store.model.doc.pages[0]!.items[0]!.text).toBe(
    '![reportfinalv2.png](attachments/reportfinalv2.png)\nx',
  );
});

test('a file goes when its last reference does, and stays while any remains', async () => {
  const { host, removed } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);
  await store.addItem('two', undefined, [new File([], 'a.png'), new File([], 'b.pdf')]);
  const [firstId, secondId] = store.model.doc.pages[0]!.items.map(item => item.id);

  const removal = await store.deleteItems([firstId!]);
  if (!removal) throw new Error('nothing was deleted');
  await store.releaseRemoval(removal);
  expect(removed, 'a.png is still on the second item').toEqual([]);

  await store.detach(secondId!, 'attachments/a.png');
  expect(removed).toEqual(['attachments/a.png']);

  await store.deletePage(store.model.prefs.active);
  expect(removed).toEqual(['attachments/a.png', 'attachments/b.pdf']);
});

test('what an outside edit removed is not ours to trash', async () => {
  const { host, removed, externalWrite } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);

  // Someone else rewrites the file without the attachment.
  await externalWrite('notes.md', '## Inbox\n\n- [ ] one\n\n');

  await store.addItem('two');
  expect(removed).toEqual([]);
});

test('burst of unawaited edits serializes writes in order and the last one wins on disk', async () => {
  const { host, disk, writes, pendingWrites, pauseWrites, waitForWrite, flushWatchers } =
    createTestHost();
  const store = await createStore(host);
  writes.length = 0;
  pauseWrites();

  const firstAdd = store.addItem('one');
  const secondAdd = store.addItem('two');
  const thirdAdd = store.addItem('three');

  const firstWrite = await waitForWrite();
  expect(pendingWrites, 'later writes must wait for the in-flight write').toHaveLength(0);
  firstWrite.resolve();

  const secondWrite = await waitForWrite();
  expect(pendingWrites).toHaveLength(0);
  secondWrite.resolve();

  const thirdWrite = await waitForWrite();
  thirdWrite.resolve();

  await Promise.all([firstAdd, secondAdd, thirdAdd]);
  await flushWatchers();

  expect(writes.map(text => text.split('\n').filter(line => line.startsWith('- ')).length)).toEqual(
    [1, 2, 3],
  );
  expect(disk.get('notes.md')).toBe('## Inbox\n\n- [ ] one\n- [ ] two\n- [ ] three\n\n');
  expect(store.snapshot().pages[0]?.items.map(item => item.text)).toEqual(['one', 'two', 'three']);
});

test('own writes echoed back as changes never re-parse or roll the model back', async () => {
  const { host, pauseWrites, waitForWrite, flushWatchers } = createTestHost();
  const store = await createStore(host);
  pauseWrites();

  const firstCapture = store.capture('a');
  const secondCapture = store.capture('b');
  const originalIds = store.snapshot().pages[0]!.items.map(item => item.id);

  (await waitForWrite()).resolve();
  await flushWatchers();
  (await waitForWrite()).resolve();
  await Promise.all([firstCapture, secondCapture]);
  await flushWatchers();

  const items = store.snapshot().pages[0]?.items ?? [];
  expect(items.map(item => item.text)).toEqual(['a', 'b']);
  // A re-parse would hand out fresh ids; the originals must survive.
  expect(items.map(item => item.id)).toEqual(originalIds);
});

test('a change made by another writer is picked up', async () => {
  const { host, externalWrite } = createTestHost();
  const store = await createStore(host);
  await externalWrite('notes.md', '## Inbox\n\n- [x] from elsewhere\n\n');
  expect(store.snapshot().pages[0]?.items.map(item => [item.text, item.isDone])).toEqual([
    ['from elsewhere', true],
  ]);
});

test('hiding the menu-bar icon reaches the host and survives a restart', async () => {
  const { host, trayCalls } = createTestHost();
  const store = await createStore(host);
  expect(store.snapshot().show_tray_icon).toBe(true);

  await store.setShowTrayIcon(false);
  expect(trayCalls).toEqual([false]);
  expect(store.snapshot().show_tray_icon).toBe(false);

  const reopened = await createStore(host);
  expect(reopened.snapshot().show_tray_icon).toBe(false);
});

test('creating an empty page persists it across a restart', async () => {
  const { host, disk, writes } = createTestHost();
  const store = await createStore(host);
  await store.setActive('Work');
  expect(parseDoc(disk.get('notes.md') ?? '').pages.map(page => page.name)).toEqual([
    'Inbox',
    'Work',
  ]);
  const reopened = await createStore(host);
  expect(reopened.snapshot().active).toBe('Work');

  writes.length = 0;
  await store.setActive('Inbox');
  expect(writes, 'switching existing pages only writes prefs').toHaveLength(1);
});

test('an overlapping failed detach keeps attachments referenced by the successful write', async () => {
  const { host, disk, removed, pauseWrites, waitForWrite } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);
  const itemId = store.snapshot().pages[0]!.items[0]!.id;

  pauseWrites();
  const toggling = store.toggleItem(itemId);
  const toggleWrite = await waitForWrite();
  // Detach mutates model.doc immediately while toggle's write (still referencing a.png) is in flight.
  const detaching = store.detach(itemId, 'attachments/a.png');

  toggleWrite.resolve();
  const detachWrite = await waitForWrite();
  detachWrite.reject(new Error('disk full'));

  await Promise.all([toggling, detaching]);
  expect(store.snapshot().error).toBe('Could not write notes.md: Error: disk full');
  expect(disk.get('notes.md')).toContain('attachments/a.png');
  expect(removed, 'cleanup must use the document that actually reached disk').toEqual([]);
});

test('another writer can restore an earlier value written by this store', async () => {
  const { host, disk, externalWrite } = createTestHost();
  const store = await createStore(host);
  await store.setCheckOnCopy(false);
  const earlierPrefs = disk.get('prefs.json') ?? '';
  await store.setCheckOnCopy(true);
  await externalWrite('prefs.json', earlierPrefs);
  expect(store.snapshot().check_on_copy).toBe(false);
});

test('a burst longer than the old write history preserves every item id', async () => {
  const { host, flushWatchers } = createTestHost();
  const store = await createStore(host);
  const captures = Array.from({ length: 40 }, (_, index) => store.capture(`item ${index}`));
  const originalIds = store.snapshot().pages[0]!.items.map(item => item.id);
  await Promise.all(captures);
  await flushWatchers();
  expect(store.snapshot().pages[0]!.items.map(item => item.id)).toEqual(originalIds);
});

test('snapshots keep their page and item values after later mutations', async () => {
  const { host } = createTestHost();
  const store = await createStore(host);
  await store.addItem('original');
  const before = store.snapshot();
  await store.updateItem(before.pages[0]!.items[0]!.id, 'edited');
  await store.renamePage('Inbox', 'Renamed');
  await store.setActive('New');
  expect(before.pages).toHaveLength(1);
  expect(before.pages[0]!.name).toBe('Inbox');
  expect(before.pages[0]!.items[0]!.text).toBe('original');
  expect(store.snapshot().pages).not.toBe(before.pages);
});

test('a submission keeps its destination while files are being read', async () => {
  const { host } = createTestHost();
  const store = await createStore(host);
  const readGate = Promise.withResolvers<ArrayBuffer>();
  const file = new File([], 'a.png');
  file.arrayBuffer = () => readGate.promise;

  const adding = store.addItem('for Inbox', undefined, [file]);
  await store.setActive('Work');
  readGate.resolve(new ArrayBuffer(0));
  await adding;

  expect(store.snapshot().pages.find(page => page.name === 'Inbox')?.items).toHaveLength(1);
  expect(store.snapshot().pages.find(page => page.name === 'Work')?.items).toHaveLength(0);
});

test('undo puts deleted items back in place, on screen and in the file', async () => {
  const { host, disk } = createTestHost();
  const store = await createStore(host);
  for (const text of ['a', 'b', 'c', 'd']) await store.addItem(text);
  const [, secondId, thirdId] = store.model.doc.pages[0]!.items.map(item => item.id);

  const removal = await store.deleteItems([secondId!, thirdId!]);
  if (!removal) throw new Error('nothing was deleted');
  expect(disk.get('notes.md')).toBe('## Inbox\n\n- [ ] a\n- [ ] d\n\n');

  await store.restoreItems(removal);
  expect(disk.get('notes.md')).toBe('## Inbox\n\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n\n');
  expect(store.snapshot().pages[0]?.items.map(item => item.id)).toContain(secondId);
});

test('undo after further edits keeps those edits', async () => {
  const { host, disk } = createTestHost();
  const store = await createStore(host);
  for (const text of ['a', 'b', 'c']) await store.addItem(text);
  const [firstId, secondId] = store.model.doc.pages[0]!.items.map(item => item.id);

  const removal = await store.deleteItems([secondId!]);
  if (!removal) throw new Error('nothing was deleted');
  await store.updateItem(firstId!, 'a edited');
  await store.capture('captured since');
  await store.toggleItem(firstId!);

  await store.restoreItems(removal);
  expect(disk.get('notes.md')).toBe(
    '## Inbox\n\n- [x] a edited\n- [ ] b\n- [ ] c\n- [ ] captured since\n\n',
  );
});

test('a deleted item keeps its files until Undo is no longer offered', async () => {
  const { host, disk, removed } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);
  const itemId = store.model.doc.pages[0]!.items[0]!.id;

  const removal = await store.deleteItems([itemId]);
  if (!removal) throw new Error('nothing was deleted');
  // A crash here loses only the item that was meant to go: the file is
  // already without it, and its picture is still on disk.
  expect(disk.get('notes.md')).not.toContain('one');
  await store.addItem('later edit');
  expect(removed).toEqual([]);

  await store.restoreItems(removal);
  expect(disk.get('notes.md')).toContain('attachments/a.png');

  const again = await store.deleteItems([itemId]);
  if (!again) throw new Error('nothing was deleted');
  await store.releaseRemoval(again);
  expect(removed).toEqual(['attachments/a.png']);
});

test('undo cannot run twice, nor after its offer was released', async () => {
  const { host } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one');
  const itemId = store.model.doc.pages[0]!.items[0]!.id;

  const removal = await store.deleteItems([itemId]);
  if (!removal) throw new Error('nothing was deleted');
  await store.restoreItems(removal);
  await store.restoreItems(removal);
  expect(store.snapshot().pages[0]?.items).toHaveLength(1);

  const again = await store.deleteItems([itemId]);
  if (!again) throw new Error('nothing was deleted');
  await store.releaseRemoval(again);
  await store.restoreItems(again);
  expect(store.snapshot().pages[0]?.items).toHaveLength(0);
});

test('undo while an earlier write is still landing keeps the restored file', async () => {
  const { host, disk, removed, pauseWrites, waitForWrite } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);
  await store.addItem('two');
  const [firstId, secondId] = store.model.doc.pages[0]!.items.map(item => item.id);

  const removal = await store.deleteItems([firstId!]);
  if (!removal) throw new Error('nothing was deleted');

  pauseWrites();
  const editing = store.updateItem(secondId!, 'two edited');
  const editWrite = await waitForWrite();
  // Restoring drops the removal from undoable before the edit write finishes.
  const restoring = store.restoreItems(removal);
  editWrite.resolve();
  (await waitForWrite()).resolve();
  await Promise.all([editing, restoring]);

  expect(removed).toEqual([]);
  expect(disk.get('notes.md')).toContain('attachments/a.png');
});

test('a file held for Undo is still trashed after someone else edits the notes', async () => {
  const { host, removed, externalWrite } = createTestHost();
  const store = await createStore(host);
  await store.addItem('one', undefined, [new File([], 'a.png')]);
  await store.addItem('two');
  const [firstId] = store.model.doc.pages[0]!.items.map(item => item.id);

  const removal = await store.deleteItems([firstId!]);
  if (!removal) throw new Error('nothing was deleted');
  await externalWrite('notes.md', '## Inbox\n\n- [ ] two, edited elsewhere\n\n');

  await store.releaseRemoval(removal);
  expect(removed).toEqual(['attachments/a.png']);
});

test('undo after its page was renamed puts the item back on that page', async () => {
  const { host, disk } = createTestHost();
  const store = await createStore(host);
  for (const text of ['a', 'b']) await store.addItem(text);
  const [firstId] = store.model.doc.pages[0]!.items.map(item => item.id);

  const removal = await store.deleteItems([firstId!]);
  if (!removal) throw new Error('nothing was deleted');
  await store.renamePage('Inbox', 'Today');

  await store.restoreItems(removal);
  expect(disk.get('notes.md')).toBe('## Today\n\n- [ ] a\n- [ ] b\n\n');
});
