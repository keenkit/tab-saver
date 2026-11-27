import test from 'node:test';
import assert from 'node:assert/strict';
import { checkImportSize, checkImportText, exportJson, exportTabText, importJson, parseTabText } from '../../extension/lib/io.js';
import { MAX_GROUPS, MAX_IMPORT_BYTES, commit, counts, emptyLibrary } from '../../extension/lib/model.js';

const now = Date.UTC(2026, 10, 27, 12);

test('parses OneTab text with BOM, CRLF, blank lines, missing titles and title pipes', () => {
  const text = '\uFEFFhttps://example.com | West | East\r\nhttps://example.org \r\nhttps://example.net | \r\n  \r\n\r\nhttps://example.edu/t|r | Link\r\n';
  const { groups, skipped } = parseTabText(text, { now });
  assert.equal(skipped, 0);
  assert.deepEqual(groups.map((group) => group.tabs.map((tab) => tab.title)), [
    ['West | East', 'https://example.org/', 'https://example.net/'], ['Link'],
  ]);
  assert.equal(groups[1].tabs[0].url, 'https://example.edu/t|r');
  assert.equal(exportTabText(groups),
    'https://example.com/ | West | East\nhttps://example.org/ | https://example.org/\nhttps://example.net/ | https://example.net/\n\nhttps://example.edu/t|r | Link');
});

test('T3 text import preserves hostless file links as data and rejects unsupported lines', () => {
  const text = 'about:blank | Private\nonsense\njavascript:alert(1) | Unsafe\nfile:///tmp/example.html | Local';
  const { groups, skipped } = parseTabText(text);
  assert.equal(skipped, 3);
  assert.equal(groups[0].tabs[0].title, 'Local');
});

test('round trips 5,000 tabs in OneTab text and versioned JSON', () => {
  const input = Array.from({ length: 5 }, (_, group) => Array.from({ length: 1000 },
    (_, tab) => `https://example.org/${group}/${tab} | Bookmark ${group} | ${tab}`).join('\n')).join('\n\n');
  const { groups, skipped } = parseTabText(input, { now });
  assert.equal(skipped, 0);
  assert.deepEqual(counts(groups), { groups: 5, tabs: 5000 });
  assert.equal(exportTabText(groups), input);
  const state = commit({ ...emptyLibrary(), groups }, 'text-import', now);
  assert.deepEqual(importJson(exportJson(state)).groups, state.groups);
});

test('T4 checks file bytes, pasted UTF-8, nesting, groups, field lengths and duplicate IDs', () => {
  assert.doesNotThrow(() => checkImportSize(MAX_IMPORT_BYTES));
  assert.throws(() => checkImportSize(MAX_IMPORT_BYTES + 1), /8 MiB/u);
  const near = 'é'.repeat(MAX_IMPORT_BYTES / 2);
  assert.doesNotThrow(() => checkImportText(near));
  assert.throws(() => checkImportText(near + 'a'), /8 MiB/u);
  assert.throws(() => importJson('['.repeat(13) + ']'.repeat(13)), /deeply/u);
  assert.throws(() => parseTabText('https://example.com/\n\n'.repeat(MAX_GROUPS + 1)), /too many groups/u);
  assert.throws(() => parseTabText('https://example.com/ | ' + 'x'.repeat(2049)), /overlong title/u);
  const { groups } = parseTabText('https://example.com/\n\nhttps://example.org/');
  groups[1].tabs[0].id = groups[0].tabs[0].id;
  assert.throws(() => importJson(exportJson({ ...emptyLibrary(), groups })), /invalid library/u);
});

test('rejects malformed JSON and unsupported snapshot versions', () => {
  assert.throws(() => importJson('{'), /valid JSON/u);
  assert.throws(() => importJson('{}'), /Choose a KeenKit/u);
  const library = commit(emptyLibrary(), 'settings', now);
  library.snapshots[0].schemaVersion = 2;
  assert.throws(() => importJson(exportJson(library)), /invalid library/u);
});

test('T17 accepts spaces, tabs and mixed separators while preserving title pipes and rejecting URL tabs', () => {
  const text = [
    'https://example.com/a | West | East',
    'https://example.com/b\t|\tWest | East',
    'https://example.com/c \t|\t West | East',
    'https://exam\tple.com/invalid\t|\tUnsupported',
  ].join('\n');
  const { groups: [group], skipped } = parseTabText(text);
  assert.equal(skipped, 1);
  assert.deepEqual(group.tabs.map(({ url }) => url), ['a', 'b', 'c'].map((part) => `https://example.com/${part}`));
  assert.ok(group.tabs.every(({ title }) => title === 'West | East'));
});

test('T18 bounds text parsing for growing malformed lines and near-limit UTF-8', { timeout: 5000 }, () => {
  for (const size of [8192, 16384, 32768, 262144, 1048576]) {
    const start = performance.now();
    const line = 'invalid text' + ' '.repeat(size) + 'x';
    assert.equal(parseTabText(`${line}\n${'|'.repeat(size)}\n${line} | also invalid`).skipped, 3);
    assert.ok(performance.now() - start < 1200, `Malformed lines of size ${size} took too long`);
  }
  const line = 'https://example.com/ | 日本語';
  const nearLimit = line + '　'.repeat(Math.floor((MAX_IMPORT_BYTES - Buffer.byteLength(line)) / 3));
  assert.ok(Buffer.byteLength(nearLimit) > MAX_IMPORT_BYTES - 3);
  const start = performance.now();
  const { groups: [group], skipped } = parseTabText(nearLimit);
  assert.equal(skipped, 0);
  assert.equal(group.tabs[0].title, '日本語');
  assert.ok(performance.now() - start < 2000);
});
