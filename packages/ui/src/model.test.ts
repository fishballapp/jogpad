import { expect, test } from 'vitest';
import {
  DEFAULT_PAGE,
  type Doc,
  defaultPrefs,
  joinItem,
  Model,
  normalisePageName,
  parseDoc,
  parsePrefs,
  serialiseDoc,
  splitItem,
} from './model.ts';

function stripIds(doc: Doc): Array<[string, Array<[string, boolean]>]> {
  return doc.pages.map(s => [s.name, s.items.map(i => [i.text, i.isDone])]);
}

test('round-trips a document through markdown', () => {
  const md =
    '## Inbox\n\n- [ ] plain\n- [x] done\n- [ ] multi\n  second line\n\n  after a blank\n\n## Refactor\n\n- [ ] only one\n\n';
  const doc = parseDoc(md);
  expect(doc.pages.length).toBe(2);
  expect(doc.pages[0]!.items.length).toBe(3);
  expect(doc.pages[0]!.items[2]!.text).toBe('multi\nsecond line\n\nafter a blank');
  expect(doc.pages[0]!.items[1]!.isDone).toBe(true);
  expect(serialiseDoc(doc)).toBe(md);
  expect(stripIds(doc)).toEqual(stripIds(parseDoc(serialiseDoc(doc))));
});

test('headless bullets land in the default page', () => {
  const doc = parseDoc('- loose note\n');
  expect(doc.pages[0]!.name).toBe(DEFAULT_PAGE);
  expect(doc.pages[0]!.items[0]!.text).toBe('loose note');
});

test('empty file yields one empty default page', () => {
  expect(stripIds(parseDoc(''))).toEqual([[DEFAULT_PAGE, []]]);
});

test('page names reject anything that would break the file', () => {
  expect(normalisePageName('  Inbox  ')).toBe('Inbox');
  expect(normalisePageName('')).toBe(null);
  expect(normalisePageName('   ')).toBe(null);
  // A multiline composer makes this reachable by pasting.
  expect(normalisePageName('Inbox\n## Injected')).toBe(null);
  expect(normalisePageName('Inbox\rInjected')).toBe(null);
});

test('move page before reorders headings', () => {
  const model = new Model(parseDoc('## A\n\n## B\n\n## C\n'), { ...defaultPrefs });
  const names = () => model.doc.pages.map(p => p.name);
  expect(model.movePageBefore('C', 'A')).toBe(true);
  expect(names()).toEqual(['C', 'A', 'B']);
  expect(model.movePageBefore('C', null)).toBe(true);
  expect(names()).toEqual(['A', 'B', 'C']);
  expect(model.movePageBefore('A', 'A')).toBe(false);
  expect(model.movePageBefore('Missing', 'A')).toBe(false);
  expect(names()).toEqual(['A', 'B', 'C']);
});

test('move items before reorders within and across pages', () => {
  const doc = parseDoc('## A\n\n- [ ] one\n- [ ] two\n- [ ] three\n\n## B\n\n');
  const model = new Model(doc, { ...defaultPrefs });
  const one = doc.pages[0]!.items[0]!.id;
  const three = doc.pages[0]!.items[2]!.id;

  // Within a page: "one" in front of "three".
  expect(model.moveItemsBefore([one], three, 'A')).toBe(true);
  expect(doc.pages[0]!.items.map(i => i.text)).toEqual(['two', 'one', 'three']);

  // No `before`: lands at the end of the named page, even another one.
  expect(model.moveItemsBefore([one], null, 'B')).toBe(true);
  expect(doc.pages[0]!.items.map(i => i.text)).toEqual(['two', 'three']);
  expect(doc.pages[1]!.items.map(i => i.text)).toEqual(['one']);

  // A `before` that exists elsewhere wins over the named page.
  expect(model.moveItemsBefore([three], one, 'A')).toBe(true);
  expect(doc.pages[0]!.items.map(i => i.text)).toEqual(['two']);
  expect(doc.pages[1]!.items.map(i => i.text)).toEqual(['three', 'one']);

  // Dropping back in front of the same follower is a no-op.
  expect(model.moveItemsBefore([three], one, 'B')).toBe(false);

  // A vanished item moves nothing.
  expect(model.moveItemsBefore([999], null, 'A')).toBe(false);
});

test('moving several items keeps their order and a noop reports false', () => {
  const doc = parseDoc('## A\n\n- [ ] one\n- [ ] two\n- [ ] three\n- [ ] four\n\n');
  const model = new Model(doc, { ...defaultPrefs });
  const ids = doc.pages[0]!.items.map(i => i.id);

  // "one" and "three" in front of "four": document order wins over the
  // order the ids were passed in.
  expect(model.moveItemsBefore([ids[2]!, ids[0]!], ids[3]!, 'A')).toBe(true);
  expect(doc.pages[0]!.items.map(i => i.text)).toEqual(['two', 'one', 'three', 'four']);

  // Dropping them right back where they already sit changes nothing,
  // and says so, so the caller does not rewrite the file.
  expect(model.moveItemsBefore([ids[0]!, ids[2]!], ids[3]!, 'A')).toBe(false);
});

test('old prefs without update channel preserves fields and defaults to stable', () => {
  const json = '{"active":"Work","zoom":1.2,"width":400.0,"height":800.0}';
  const { prefs, extra } = parsePrefs(json);
  expect(prefs.active).toBe('Work');
  expect(prefs.zoom).toBe(1.2);
  expect(prefs.update_channel).toBe('stable');
  // Behaviours a build this old never heard of arrive switched on.
  expect(prefs.check_on_copy).toBe(true);
  expect(prefs.group_done).toBe(true);
  expect(prefs.theme).toBe('dark');
  expect(extra.width).toBe(400.0);
  expect(extra.height).toBe(800.0);
});

test('beta channel and stable round trip parse', () => {
  expect(parsePrefs('{"update_channel":"beta"}').prefs.update_channel).toBe('beta');
  expect(parsePrefs('{"update_channel":"stable"}').prefs.update_channel).toBe('stable');
  expect(parsePrefs('{"update_channel":"dev"}').prefs.update_channel).toBe('dev');
});

test('unknown theme falls back to dark and keeps fields', () => {
  const json = '{"active":"Work","zoom":1.2,"width":400.0,"height":800.0,"theme":"sepia"}';
  const { prefs } = parsePrefs(json);
  expect(prefs.theme).toBe('dark');
  expect(prefs.zoom).toBe(1.2);

  expect(parsePrefs('{"theme":"light"}').prefs.theme).toBe('light');
  expect(parsePrefs('{"theme":"system"}').prefs.theme).toBe('system');
});

test('a channel this build does not know falls back without losing the rest', () => {
  const json =
    '{"active":"Work","zoom":1.2,"width":400.0,"height":800.0,"update_channel":"nightly"}';
  const { prefs } = parsePrefs(json);
  expect(prefs.update_channel).toBe('stable');
  expect(prefs.active).toBe('Work');
  expect(prefs.zoom).toBe(1.2);
});

test('the menu-bar icon is shown unless prefs say otherwise', () => {
  expect(parsePrefs('{}').prefs.show_tray_icon).toBe(true);
  expect(parsePrefs('{"show_tray_icon":false}').prefs.show_tray_icon).toBe(false);
  // A value that is not a boolean is ignored, not read as a truth.
  expect(parsePrefs('{"show_tray_icon":"no"}').prefs.show_tray_icon).toBe(true);
  expect(parsePrefs('{"show_tray_icon":0}').prefs.show_tray_icon).toBe(true);
});

test('parsePrefs carries unknown keys', () => {
  const json = JSON.stringify({
    active: 'Home',
    zoom: 1.5,
    customField: 'hello',
    nested: { a: 1 },
    width: 380,
    height: 720,
  });
  const { prefs, extra } = parsePrefs(json);
  expect(prefs.active).toBe('Home');
  expect(prefs.zoom).toBe(1.5);
  expect(extra).toEqual({
    customField: 'hello',
    nested: { a: 1 },
    width: 380,
    height: 720,
  });

  // Non-object or malformed json returns default prefs and empty extra.
  expect(parsePrefs('invalid json')).toEqual({ prefs: defaultPrefs, extra: {} });
  expect(parsePrefs('[]')).toEqual({ prefs: defaultPrefs, extra: {} });
  expect(parsePrefs(null)).toEqual({ prefs: defaultPrefs, extra: {} });
});

test('adds a trimmed item to the active page and rejects blank text', () => {
  const model = new Model(parseDoc(''), { ...defaultPrefs });
  expect(model.addItem('   \n\t  ')).toBeNull();
  const itemId = model.addItem('  new task  ');
  if (itemId === null) throw new Error('expected added item id');
  expect(model.doc.pages[0]!.items).toEqual([{ id: itemId, text: 'new task', isDone: false }]);
});

test('merge keeps position and done, and skips single items', () => {
  const md = '## Inbox\n\n- [x] first\n- [ ] second\n- [x] third\n';
  const doc = parseDoc(md);
  const ids = doc.pages[0]!.items.map(i => i.id);
  const model = new Model(doc, { ...defaultPrefs });

  expect(model.mergeItems([ids[0]!])).toBe(false);
  expect(model.mergeItems([ids[0]!, ids[1]!])).toBe(true);
  const inbox = model.doc.pages[0]!;
  expect(inbox.items).toEqual([
    { id: ids[0]!, text: 'first\n\nsecond', isDone: true },
    { id: ids[2]!, text: 'third', isDone: true },
  ]);
});

test('renamePage rejects collisions or invalid names and tracks the active page', () => {
  const model = new Model(parseDoc('## Inbox\n\n## Work\n\n'), {
    ...defaultPrefs,
    active: 'Inbox',
  });

  expect(model.renamePage('Inbox', 'Work')).toBe(false);
  expect(model.renamePage('Inbox', '   ')).toBe(false);
  expect(model.renamePage('Inbox', 'Bad\nHeading')).toBe(false);
  expect(model.renamePage('Missing', 'Other')).toBe(false);
  expect(model.doc.pages.map(page => page.name)).toEqual(['Inbox', 'Work']);

  expect(model.renamePage('Inbox', '  Today  ')).toBe(true);
  expect(model.doc.pages.map(page => page.name)).toEqual(['Today', 'Work']);
  expect(model.prefs.active).toBe('Today');

  expect(model.renamePage('Work', 'Archive')).toBe(true);
  expect(model.prefs.active).toBe('Today');
});

test('list text formatting plus check off', () => {
  const md = '## Inbox\n\n- [ ] first item\n- [ ] second\n  line\n';
  const doc = parseDoc(md);
  const ids = doc.pages[0]!.items.map(i => i.id);
  const model = new Model(doc, { ...defaultPrefs });

  // Single item
  expect(model.listText([ids[0]!])).toBe('first item');

  // Several items with multiline indentation
  expect(model.listText(ids)).toBe('1. first item\n2. second\n   line');

  // check_off with check_on_copy true
  model.setCheckOnCopy(true);
  expect(model.checkOff(ids)).toBe(true);
  expect(model.doc.pages[0]!.items[0]!.isDone).toBe(true);
  expect(model.doc.pages[0]!.items[1]!.isDone).toBe(true);

  // Second check_off is false because all are already checked
  expect(model.checkOff(ids)).toBe(false);

  // When check_on_copy is false, returns false
  model.setCheckOnCopy(false);
  model.doc.pages[0]!.items[0]!.isDone = false;
  expect(model.checkOff(ids)).toBe(false);
  expect(model.doc.pages[0]!.items[0]!.isDone).toBe(false);
});

test('delete page fallbacks', () => {
  const md = '## First\n\n## Second\n\n';
  const doc = parseDoc(md);
  const prefs = {
    ...defaultPrefs,
    active: 'First',
  };
  const model = new Model(doc, prefs);

  expect(model.deletePage('First')).toBe(true);
  expect(model.doc.pages.length).toBe(1);
  expect(model.doc.pages[0]!.name).toBe('Second');
  expect(model.prefs.active).toBe('Second');

  expect(model.deletePage('Second')).toBe(true);
  expect(model.doc.pages.length).toBe(1);
  expect(model.doc.pages[0]!.name).toBe(DEFAULT_PAGE);
  expect(model.prefs.active).toBe(DEFAULT_PAGE);
});

test('deleting the active page activates the next page, or the previous when it was last', () => {
  const model = new Model(parseDoc('## A\n\n## B\n\n## C\n\n## D\n\n'), {
    ...defaultPrefs,
    active: 'B',
  });

  model.deletePage('B');
  expect(model.prefs.active).toBe('C');

  model.deletePage('D');
  expect(model.prefs.active).toBe('C');

  model.deletePage('C');
  expect(model.prefs.active).toBe('A');
});

test('set zoom clamp and rounding', () => {
  const model = new Model(parseDoc(''), { ...defaultPrefs });
  expect(model.setZoom(1.5)).toBe(1.5);
  expect(model.prefs.zoom).toBe(1.5);

  expect(model.setZoom(1.234)).toBe(1.23);
  expect(model.prefs.zoom).toBe(1.23);

  // Clamp upper bound 2.0
  expect(model.setZoom(5.0)).toBe(2.0);
  expect(model.prefs.zoom).toBe(2.0);

  // Clamp lower bound 0.6
  expect(model.setZoom(0.1)).toBe(0.6);
  expect(model.prefs.zoom).toBe(0.6);
});

test('attachments lead the item and survive a round trip', () => {
  const md =
    '## Inbox\n\n- [ ] ![shot.png](attachments/abc.png)\n  [invoice.pdf](attachments/def.pdf)\n  Ask about Q3\n\n';
  const doc = parseDoc(md);
  const { attachments, body } = splitItem(doc.pages[0]!.items[0]!.text);
  expect(attachments).toEqual([
    { name: 'shot.png', ref: 'attachments/abc.png' },
    { name: 'invoice.pdf', ref: 'attachments/def.pdf' },
  ]);
  expect(body).toBe('Ask about Q3');
  expect(joinItem(attachments, body)).toBe(doc.pages[0]!.items[0]!.text);
  expect(serialiseDoc(doc)).toBe(md);
});

test('a link in the middle of the text is text', () => {
  const { attachments, body } = splitItem('see\n![x](attachments/a.png)');
  expect(attachments.length).toBe(0);
  expect(body).toBe('see\n![x](attachments/a.png)');
});

test('editing the body keeps the attachments and deletes when left empty', () => {
  const model = new Model(parseDoc(''), { ...defaultPrefs });
  const itemId = model.addItem('hello', undefined, [{ name: 'a.png', ref: 'attachments/a.png' }])!;
  model.updateItem(itemId, 'changed');
  expect(model.doc.pages[0]!.items[0]!.text).toBe('![a.png](attachments/a.png)\nchanged');
  // Blank body with a picture still there is still an item.
  model.updateItem(itemId, '   ');
  expect(model.doc.pages[0]!.items[0]!.text).toBe('![a.png](attachments/a.png)');
  // Taking the picture away from an item with no body deletes it.
  model.detach(itemId, 'attachments/a.png');
  expect(model.doc.pages[0]!.items).toEqual([]);

  const plainId = model.addItem('plain')!;
  expect(model.updateItem(plainId, '   ')).toBe(true);
  expect(model.doc.pages[0]!.items).toEqual([]);
});

test('attach and merge dedupe shared attachments and place them before bodies', () => {
  const model = new Model(parseDoc(''), { ...defaultPrefs });
  const firstId = model.addItem('one', undefined, [{ name: 'a.png', ref: 'attachments/a.png' }])!;
  const secondId = model.addItem('two', undefined, [
    { name: 'a.png', ref: 'attachments/a.png' },
    { name: 'b.pdf', ref: 'attachments/b.pdf' },
  ])!;
  expect(model.attach(firstId, [{ name: 'a.png', ref: 'attachments/a.png' }])).toBe(true);
  expect(splitItem(model.doc.pages[0]!.items[0]!.text).attachments).toEqual([
    { name: 'a.png', ref: 'attachments/a.png' },
  ]);
  model.mergeItems([firstId, secondId]);
  expect(model.doc.pages[0]!.items[0]!.text).toBe(
    '![a.png](attachments/a.png)\n[b.pdf](attachments/b.pdf)\none\n\ntwo',
  );
});

test('copy lists attachments as paths before the text', () => {
  const model = new Model(parseDoc(''), { ...defaultPrefs });
  const withAttachmentId = model.addItem('Ask about Q3', undefined, [
    { name: 'a.png', ref: 'attachments/a.png' },
  ])!;
  const plainId = model.addItem('plain')!;
  const pathOf = (ref: string) => `/data/${ref}`;
  expect(model.listText([withAttachmentId], pathOf)).toBe(
    'Attached: `/data/attachments/a.png`\nAsk about Q3',
  );
  expect(model.listText([withAttachmentId, plainId], pathOf)).toBe(
    '1. Attached: `/data/attachments/a.png`\n   Ask about Q3\n2. plain',
  );
  expect(model.attachmentRefs([withAttachmentId, plainId])).toEqual(['attachments/a.png']);
});

test('a note added to a page with a blank name lands in the default page', () => {
  const doc = parseDoc('##  \n\n- [ ] old\n');
  const model = new Model(doc, { ...defaultPrefs, active: '' });
  const itemId = model.addItem('new');
  if (itemId === null) throw new Error('expected added item id');
  expect(stripIds(model.doc)).toEqual([
    ['', [['old', false]]],
    [DEFAULT_PAGE, [['new', false]]],
  ]);
});

test('restored items go back above the item that followed them, else at their old index', () => {
  const model = new Model(
    parseDoc('## A\n\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n\n## B\n\n- [ ] e\n'),
    {
      ...defaultPrefs,
    },
  );
  const [a, b, c, d] = model.doc.pages[0]!.items.map(i => i.id);
  const e = model.doc.pages[1]!.items[0]!.id;

  const removal = model.deleteItems([b!, d!, e]);
  expect(removal?.entries.map(x => [x.page, x.index, x.before])).toEqual([
    ['A', 1, c],
    ['A', 3, null],
    ['B', 0, null],
  ]);
  if (!removal) throw new Error('nothing was deleted');

  // Since the delete: c moved off the page, a new item arrived, page B went.
  model.moveItems([c!], 'B2');
  model.addItem('new', 'A');
  model.deletePage('B');

  expect(model.restoreItems(removal)).toBe(true);
  expect(stripIds(model.doc)).toEqual([
    [
      'A',
      [
        ['a', false],
        ['b', false],
        ['new', false],
        ['d', false],
      ],
    ],
    ['B2', [['c', false]]],
    ['B', [['e', false]]],
  ]);
  expect(model.doc.pages[0]!.items[0]!.id).toBe(a);
  expect(model.restoreItems(removal), 'already back').toBe(false);
  expect(model.deleteItems([12345])).toBeNull();
});
