import { expect, onTestFinished, test } from 'vitest';
import { createMemoryAttachments } from './memory-attachments.ts';

test('hashes bytes with 12-char SHA-256 prefix, defaults missing extension to bin, and drops on remove', async () => {
  const attachments = createMemoryAttachments();
  const payload = new TextEncoder().encode('hello');

  // SHA-256("hello") starts with 2cf24dba5fb0, matching the desktop attachment ref format.
  const textRef = await attachments.put(payload, 'note.TXT');
  expect(textRef).toBe('attachments/2cf24dba5fb0.txt');
  expect(await attachments.put(payload, 'other.txt')).toBe(textRef);
  expect(await attachments.put(payload, 'README')).toBe('attachments/2cf24dba5fb0.bin');

  const objectUrl = attachments.url(textRef);
  expect(objectUrl.startsWith('blob:')).toBe(true);
  expect(attachments.url(textRef)).toBe(objectUrl);

  await attachments.remove(textRef);
  expect(attachments.url(textRef)).toBe('');
  await expect(attachments.copyImage(textRef)).rejects.toThrow('That attachment is gone.');
});

test('copying a PNG writes a ClipboardItem with matching image/png MIME type', async () => {
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const itemDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  onTestFinished(() => {
    if (clipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    if (itemDescriptor) {
      Object.defineProperty(globalThis, 'ClipboardItem', itemDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'ClipboardItem');
    }
  });

  const writtenBatches: Array<Array<{ data: Record<string, Blob> }>> = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async (items: Array<{ data: Record<string, Blob> }>) => {
        writtenBatches.push(items);
      },
    },
  });
  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    value: class FakeClipboardItem {
      data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    },
  });

  const attachments = createMemoryAttachments();
  const pngHeader = new Uint8Array([137, 80, 78, 71]);
  const ref = await attachments.put(pngHeader, 'shot.png');
  await attachments.copyImage(ref);

  expect(writtenBatches).toHaveLength(1);
  expect(writtenBatches[0]).toHaveLength(1);
  const copiedBlob = writtenBatches[0]![0]!.data['image/png'];
  if (!copiedBlob) throw new Error('expected image/png entry in ClipboardItem');
  expect(copiedBlob.type).toBe('image/png');
  expect(new Uint8Array(await copiedBlob.arrayBuffer())).toEqual(pngHeader);
});
