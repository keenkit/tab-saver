import test from 'node:test';
import assert from 'node:assert/strict';
import {
  commit, counts, deleteSaved, emptyLibrary, findGroups, groupName, makeGroup, makeTab, readLibrary,
  replaceGroups, safeUrl, undoDelete,
} from '../../extension/lib/model.js';

const now = Date.UTC(2026, 10, 27, 12);
const fixture = () => {
  const tabs = [makeTab('https://example.com/atlas', 'Field notes'), makeTab('https://example.org/', 'Garden plan')];
  return { ...emptyLibrary(), groups: [makeGroup(tabs, now)] };
};

test('counts, date names and search across case-insensitive titles and URLs', () => {
  const { groups } = fixture();
  assert.deepEqual(counts(groups), { groups: 1, tabs: 2 });
  assert.match(groupName(groups[0]), /2026/u);
  assert.equal(groupName({ ...groups[0], name: 'Reading' }), 'Reading');
  assert.equal(findGroups(groups, ' ATLAS ')[0].tabs[0].title, 'Field notes');
  assert.equal(findGroups(groups, 'GARDEN')[0].tabs[0].url, 'https://example.org/');
  assert.deepEqual(findGroups(groups, 'Other'), []);
});

test('restricts saved URLs to HTTP, HTTPS and opted-in file links', () => {
  for (const scheme of ['chrome://settings', 'edge://extensions', 'about:blank', 'chrome-extension://id/saved.html',
    'moz-extension://id/saved.html', 'javascript:alert(1)', 'data:text/plain,hello', 'view-source:https://example.com/',
    'file://server/share/a', 'file:////server/share/a', 'file://localhost/share/a', 'file:///%2fserver/share',
    'https://user:pass@example.com/', 'https://@example.com/', 'https:/example.com/', 'https:///example.com/',
    '\u0001https://example.com/', 'blob:https://example.com/id', 'ftp://example.com/', 'https://exa\tmple.com/', 'relative/path']) {
    assert.equal(safeUrl(scheme, true), null, scheme);
  }
  assert.equal(safeUrl('file:///tmp/notes.html'), null);
  assert.equal(safeUrl('file:///tmp/notes.html', true), 'file:///tmp/notes.html');
  assert.equal(safeUrl(' https://EXAMPLE.com ', false), 'https://example.com/');
});

test('undo restores tab order without reverting a later group rename', () => {
  const library = fixture();
  const [group] = library.groups;
  const deleted = deleteSaved(library, group.id, group.tabs[0].id);
  assert.equal(deleted.groups[0].tabs.length, 1);
  const renamed = { ...deleted, groups: [{ ...deleted.groups[0], name: 'Updated' }] };
  assert.deepEqual(undoDelete(renamed).groups, [{ ...group, name: 'Updated' }]);
  const deletedGroup = deleteSaved(library, group.id);
  assert.deepEqual(deletedGroup.groups, []);
  assert.deepEqual(undoDelete(deletedGroup), library);
  const single = { ...library, groups: [{ ...group, tabs: [group.tabs[0]] }] };
  assert.deepEqual(undoDelete(deleteSaved(single, group.id, group.tabs[0].id)), single);
});

test('keeps the latest 20 changes and the newest snapshot on each eligible UTC day', () => {
  const nowAtMidnight = Date.UTC(2026, 10, 27);
  const day = 86_400_000;
  let library = emptyLibrary();
  for (let offset = 16; offset >= 0; offset--) {
    for (let i = 0; i < 25; i++) library = commit(library, 'settings', nowAtMidnight - offset * day + i);
  }
  assert.equal(library.snapshots.length, 33);
  assert.deepEqual(library.snapshots.slice(0, 20).map(({ createdAt }) => createdAt),
    Array.from({ length: 20 }, (_, i) => nowAtMidnight + 24 - i));
  assert.deepEqual(library.snapshots.slice(20).map(({ createdAt }) => createdAt),
    Array.from({ length: 13 }, (_, i) => nowAtMidnight - (i + 1) * day + 24));

  const late = commit(library, 'settings', nowAtMidnight + 20 * day);
  assert.equal(late.snapshots.length, 20);
  assert.equal(late.snapshots[19].createdAt, nowAtMidnight + 6);
});

test('restoration creates a new versioned snapshot and keeps the outgoing state', () => {
  const saved = commit(fixture(), 'saved', now);
  const removed = commit(deleteSaved(saved, saved.groups[0].id), 'deleted', now + 1);
  const restored = replaceGroups(removed, saved.snapshots[0].groups, 'restored', now + 2);
  assert.deepEqual(restored.groups, saved.groups);
  assert.deepEqual(restored.snapshots.slice(1), removed.snapshots);
  assert.equal(restored.snapshots[0].schemaVersion, 1);
  assert.equal(restored.snapshots[0].reason, 'restored');
  assert.equal(restored.undo, null);
  assert.deepEqual(restored.previous.groups, removed.groups);
});

test('migrates version 0 sessions with missing titles and rejects unknown or invalid schemas', () => {
  const library = readLibrary({
    schemaVersion: 0,
    sessions: [{ name: 'Archive', savedAt: now, tabs: [{ url: 'https://example.com' }] }],
  });
  assert.equal(library.schemaVersion, 1);
  assert.equal(library.groups[0].name, 'Archive');
  assert.equal(library.groups[0].createdAt, now);
  assert.equal(library.groups[0].tabs[0].title, 'https://example.com/');
  assert.deepEqual(library.settings, { includePinned: false, allowFiles: false });
  assert.throws(() => readLibrary({ schemaVersion: 99 }), /unsupported/u);
  assert.throws(() => readLibrary({ ...emptyLibrary(), groups: [{ name: '' }] }), /invalid library/u);
  assert.throws(() => readLibrary({ schemaVersion: 0, sessions: [{ savedAt: now, tabs: [{ url: 'about:config' }] }] }), /invalid/u);
});
