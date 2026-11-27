import test from 'node:test';
import assert from 'node:assert/strict';
import { createActions } from '../../extension/lib/actions.js';
import { exportJson } from '../../extension/lib/io.js';
import { closeMessage } from '../../extension/lib/ui.js';
import {
  CLOSE_RESULT_KEY, MAX_IMPORT_BYTES, RAW_KEY, RESTORE_BATCH, STORAGE_KEY, commit, emptyLibrary, makeGroup, makeTab,
} from '../../extension/lib/model.js';

const url = (id) => `https://example.com/${encodeURIComponent(id)}`;
const live = (id, extra) => ({ id, url: url(id), ...extra });
const savedGroup = (name, links = [url(name)]) => makeGroup(links.map((link) => makeTab(link, name)), 1, name);
const archive = (name, extra) => ({ ...emptyLibrary(), groups: [savedGroup(name)], ...extra });

function harness(initialTabs = [], {
  stored, failWrite = () => false, beforeWrite = async () => {}, afterWrite = () => {},
  failPage = false, afterRemove = () => {}, beforeGet = async () => {}, beforeQuery = async () => {},
  removeTab, extensionScheme = 'chrome-extension:',
} = {}) {
  const tabs = new Map(initialTabs.map((tab) => [tab.id, { windowId: 1, status: 'complete', title: 'Open tab', ...tab }]));
  const events = [];
  const navigation = [];
  const data = { [STORAGE_KEY]: stored };
  const session = {};
  const listeners = {};
  const event = (name) => ({
    addListener: (listener) => { (listeners[name] ??= []).push(listener); },
  });
  const emit = (name, ...args) => listeners[name]?.forEach((listener) => listener(...args));
  const api = {
    runtime: { getURL: (name) => `${extensionScheme}//id/${name}` },
    storage: {
      local: {
        get: async (key) => ({ [key]: structuredClone(data[key]) }),
        set: async (values) => {
          const [key] = Object.keys(values);
          if (failWrite(key)) throw new Error('Disk full');
          await beforeWrite(key);
          Object.assign(data, structuredClone(values));
          events.push(key === RAW_KEY ? 'preserved' : 'written');
          afterWrite(key, tabs, emit);
        },
      },
      session: { set: async (values) => Object.assign(session, structuredClone(values)) },
    },
    tabs: {
      onUpdated: event('updated'), onMoved: event('moved'), onAttached: event('attached'),
      onDetached: event('detached'), onRemoved: event('removed'),
      query: async ({ windowId }) => {
        await beforeQuery(windowId);
        return [...tabs.values()].filter((tab) => windowId === undefined || tab.windowId === windowId).map((tab) => ({ ...tab }));
      },
      get: async (id) => {
        await beforeGet(id);
        return tabs.has(id) ? { ...tabs.get(id) } : undefined;
      },
      update: async (id) => ({ ...tabs.get(id) }),
      remove: async (id) => {
        if (removeTab) return removeTab(id, tabs, emit);
        tabs.delete(id);
        events.push(`removed ${id}`);
        emit('removed', id);
        afterRemove(tabs);
      },
      create: async (tab) => {
        if (tab.url === `${extensionScheme}//id/saved.html`) {
          if (failPage) throw new Error('Cannot open library tab');
          const page = { ...tab, id: 999, status: 'complete' };
          tabs.set(999, page);
          events.push('opened library');
          return page;
        }
        navigation.push(['tab', tab]);
      },
    },
    windows: { create: async (window) => { navigation.push(['window', window]); return { id: 2 }; } },
  };
  return { run: createActions(api), restart: () => createActions(api), tabs, events, data, session, navigation, emit };
}

const save = (run, extra) => run({ type: 'save', windowId: 1, offerClose: true, ...extra });
const close = (run, token) => run({ type: 'close-saved', windowId: 1, token });
const previewJson = (run, text) => run({ type: 'preview-json', text });
const importJson = async (run, text) => {
  const { revision, history } = await previewJson(run, text);
  return run({ type: 'import-json', text, revision, history });
};

test('T1 saves only committed URLs and skips pending, loading, changed and moved sources', async () => {
  const pendingUrl = url('pending');
  const { run, tabs, data, emit } = harness([
    live(1, { pendingUrl, status: 'loading' }), live(2), live(3), live(4), live(5),
    live(6, { status: 'loading' }), live(7, { pinned: true }), { id: 8, url: 'about:blank' },
  ], {
    afterWrite: (_key, openTabs, dispatch) => {
      openTabs.get(2).url = url('new');
      openTabs.get(3).windowId = 2;
      dispatch('moved', 4); // A round trip back to its original position is still a move.
    },
  });
  const result = await save(run);
  assert.equal(result.saved, 6);
  assert.equal(tabs.size, 8);
  assert.deepEqual(data[STORAGE_KEY].groups[0].tabs.map((tab) => tab.url), [1, 2, 3, 4, 5, 6].map(url));
  delete tabs.get(1).pendingUrl;
  tabs.get(1).status = 'complete';
  emit('updated', 6, { status: 'complete' });
  assert.deepEqual(await close(run, result.closeToken), { closed: 1, reasons: { loading: 2, changed: 1, moved: 2 } });
  assert.equal(tabs.has(5), false);
  assert.ok([1, 2, 3, 4, 6, 7, 8].every((id) => tabs.has(id)));
  await assert.rejects(close(run, result.closeToken), /expired/u);
});

test('T1 verifies a same-window saved-tabs page after loss of the last other tab and keeps sources when it fails', async () => {
  for (const failPage of [false, true]) {
    const fixture = harness([live(1), { id: 2, url: 'about:blank' }], { failPage });
    const result = await save(fixture.run, { tabId: 1 });
    fixture.tabs.delete(2);
    assert.deepEqual(await close(fixture.run, result.closeToken), failPage
      ? { closed: 0, reasons: { window: 1 } }
      : { closed: 1, reasons: {} });
    assert.deepEqual([...fixture.tabs.keys()], failPage ? [1] : [999]);
  }
  const fixture = harness([live(1), live(2)], { afterRemove: (openTabs) => openTabs.delete(999) });
  const result = await save(fixture.run);
  assert.deepEqual(await close(fixture.run, result.closeToken), { closed: 1, reasons: { window: 1 } });
  assert.deepEqual([...fixture.tabs.keys()], [2]);
});

test('T11 save waits for read-back, shortcut never offers closure, and restart never replays it', async () => {
  let release;
  let entered;
  const writing = new Promise((resolve) => { entered = resolve; });
  const fixture = harness([live(1)], { beforeWrite: () => new Promise((resolve) => { release = resolve; entered(); }) });
  const pending = save(fixture.run);
  await writing;
  assert.deepEqual(fixture.events, []);
  assert.equal(fixture.tabs.has(1), true);
  release();
  const result = await pending;
  const restarted = fixture.restart();
  await assert.rejects(close(restarted, result.closeToken), /expired/u);
  assert.equal((await restarted({ type: 'read' })).groups.length, 1);
  assert.equal(fixture.tabs.has(1), true);

  const shortcut = harness([live(1)]);
  assert.deepEqual(await shortcut.run({ type: 'save', windowId: 1 }), { saved: 1 });
  assert.deepEqual(shortcut.events, ['written']);
  assert.equal(shortcut.tabs.has(1), true);

  const rejected = harness([live(1)], { failWrite: () => true });
  await assert.rejects(save(rejected.run), /Disk full/u);
  assert.deepEqual(rejected.events, []);
  assert.equal(rejected.tabs.has(1), true);

  const unreadable = harness([live(1)], { afterWrite: () => { unreadable.data[STORAGE_KEY] = undefined; } });
  await assert.rejects(save(unreadable.run), /could not be verified/u);
  assert.deepEqual(unreadable.events, ['written']);
  assert.equal(unreadable.tabs.has(1), true);
});

test('T2 replacement previews reject concurrent saves and failed writes, and protect the outgoing library across rotation', async () => {
  let rejectWrite = false;
  const original = commit(archive('original'), 'saved', 1);
  const { run, data } = harness([live(1)], { stored: original, failWrite: () => rejectWrite });
  const text = exportJson(archive('replacement'));
  const jsonPreview = await previewJson(run, text);
  const snapshotPreview = await run({ type: 'preview-restore', id: original.snapshots[0].id });
  assert.deepEqual(jsonPreview.incoming, { groups: 1, tabs: 1 });
  await save(run);
  assert.deepEqual(await run({ type: 'import-json', text, revision: jsonPreview.revision }), { stale: true });
  assert.deepEqual(await run({ type: 'restore', id: original.snapshots[0].id, revision: snapshotPreview.revision }), { stale: true });
  assert.equal(data[STORAGE_KEY].groups.length, 2);
  const before = structuredClone(data[STORAGE_KEY]);
  rejectWrite = true;
  await assert.rejects(importJson(run, text), /Disk full/u);
  await assert.rejects(run({ type: 'restore', id: original.snapshots[0].id, revision: before.revision }), /Disk full/u);
  assert.deepEqual(data[STORAGE_KEY], before);
  rejectWrite = false;
  await importJson(run, text);
  const { previous } = data[STORAGE_KEY];
  for (let i = 0; i < 24; i++) await run({ type: 'setting', key: 'includePinned', value: i % 2 === 0 });
  assert.deepEqual(data[STORAGE_KEY].previous, previous);
  const target = await run({ type: 'preview-restore', id: previous.id });
  await run({ type: 'restore', id: previous.id, revision: target.revision });
  assert.deepEqual(data[STORAGE_KEY].groups, before.groups);
  assert.equal(data[STORAGE_KEY].previous.groups[0].name, 'replacement');
});

test('T2 imported future dates, duplicate contents and conflicting IDs cannot displace local history', async () => {
  const one = commit(archive('one'), 'saved', 1);
  const local = commit({ ...one, groups: archive('two').groups }, 'saved', 2);
  const { run, data } = harness([], { stored: local });
  const future = Array.from({ length: 20 }, (_, i) => ({
    ...one.snapshots[0], id: `future-${i}`, createdAt: 2 ** 50 + i, groups: archive(`incoming-${i}`).groups,
  }));
  future[0].id = local.snapshots[0].id;
  future[1].groups = local.snapshots[1].groups;
  future[3].groups = future[2].groups;
  await importJson(run, exportJson(archive('new', { snapshots: future })));
  assert.deepEqual(data[STORAGE_KEY].snapshots.slice(1), local.snapshots);
  assert.deepEqual(data[STORAGE_KEY].previous.groups, local.groups);
  assert.equal(data[STORAGE_KEY].importedSnapshots.length, 18);
  const remapped = data[STORAGE_KEY].importedSnapshots.find(({ groups }) => groups[0].name === 'incoming-0');
  assert.notEqual(remapped.id, future[0].id);
});

test('T3 import and snapshot restore preserve settings and only an explicit Chromium file action can open a file', async () => {
  for (const extensionScheme of ['chrome-extension:', 'moz-extension:']) {
    const fixture = harness([{ id: 1, url: 'file:///tmp/example.html' }], { extensionScheme });
    const { run, data, navigation } = fixture;
    const group = savedGroup('mixed', ['HtTpS://EXAMPLE.ORG/', 'file:///tmp/example.html']);
    const incoming = commit({ ...archive('incoming'), groups: [group], settings: { includePinned: true, keepOpen: false, allowFiles: true } }, 'saved');
    await importJson(run, exportJson(incoming));
    assert.deepEqual(navigation, []);
    assert.deepEqual(data[STORAGE_KEY].settings, { includePinned: false, allowFiles: false });
    assert.equal(data[STORAGE_KEY].undo, null);
    const [web, file] = data[STORAGE_KEY].groups[0].tabs;
    assert.equal(web.url, 'https://example.org/');
    const open = (options) => run({ type: 'open-tabs', groupId: group.id, revision: data[STORAGE_KEY].revision, windowId: 1, ...options });
    assert.equal((await open({ tabId: file.id, localFile: true })).opened, 0);
    await run({ type: 'setting', key: 'allowFiles', value: true });
    await run({ type: 'setting', key: 'includePinned', value: true });
    const snapshot = data[STORAGE_KEY].snapshots.find(({ reason }) => reason === 'json-import');
    await run({ type: 'restore', id: snapshot.id, revision: data[STORAGE_KEY].revision });
    assert.deepEqual(data[STORAGE_KEY].settings, { includePinned: true, allowFiles: true });
    assert.equal((await open({})).opened, 1);
    assert.equal((await open({ newWindow: true })).opened, 1);
    assert.equal((await open({ tabId: web.id })).opened, 1);
    assert.equal((await open({ tabId: file.id })).opened, 0);
    assert.equal((await open({ newWindow: true, localFile: true, tabId: file.id })).opened, 0);
    assert.deepEqual(navigation.map(([kind, tab]) => [kind, tab.url]),
      [['tab', web.url], ['window', web.url], ['tab', web.url]]);
    assert.equal((await open({ tabId: file.id, localFile: true })).opened, extensionScheme === 'chrome-extension:' ? 1 : 0);
    const result = await save(run);
    assert.deepEqual(await close(run, result.closeToken), { closed: 0, reasons: { file: 1 } });
    assert.equal(fixture.tabs.has(1), true);
  }
});

test('T4 bounds restores, rejects over-limit writes, and reimports native export after large repeated changes', async () => {
  const large = savedGroup('large', Array.from({ length: 1100 }, (_, i) => url(i)));
  for (const tab of large.tabs) tab.title = '中'.repeat(285);
  const { run, data, navigation, events, tabs } = harness([live(1)]);
  await importJson(run, exportJson({ ...emptyLibrary(), groups: [large] }));
  for (let i = 0; i < 12; i++) {
    await run({ type: 'rename', groupId: large.id, revision: data[STORAGE_KEY].revision, name: `Large ${i}` });
  }
  assert.ok(data[STORAGE_KEY].snapshots.length < 12);
  const view = await run({ type: 'read' });
  assert.ok(view.backups.every((snapshot) => !Array.isArray(snapshot.groups)));
  const native = await run({ type: 'export-json' });
  assert.ok(Buffer.byteLength(native, 'utf8') < MAX_IMPORT_BYTES);
  const clean = harness();
  await importJson(clean.run, native);
  assert.deepEqual(clean.data[STORAGE_KEY].groups, data[STORAGE_KEY].groups);
  const restoreBatch = await run({ type: 'open-tabs', groupId: large.id, revision: view.revision, windowId: 1, newWindow: true });
  assert.equal(restoreBatch.opened, RESTORE_BATCH);
  assert.equal(navigation.length, RESTORE_BATCH);
  assert.equal(restoreBatch.next, RESTORE_BATCH);
  const before = structuredClone(data[STORAGE_KEY]);
  await assert.rejects(importJson(run, exportJson({ ...emptyLibrary(), groups: [large, savedGroup('too much', [
    'https://example.com/' + 'x'.repeat(7900),
  ])].concat(Array.from({ length: 20 }, (_, i) => savedGroup(`extra-${i}`, ['https://example.com/' + 'x'.repeat(7900)]))) })), /limit/u);
  assert.deepEqual(data[STORAGE_KEY], before);
  assert.ok(events.every((event) => event === 'written'));
  assert.equal(tabs.has(1), true);
  await run({ type: 'delete', groupId: large.id, tabId: large.tabs[0].id, revision: before.revision });
  await run({ type: 'undo', revision: data[STORAGE_KEY].revision });
  assert.deepEqual(data[STORAGE_KEY].groups, before.groups);
});

test('T5 recovers a healthy checkpoint beside a damaged one and exposes raw state without empty export', async () => {
  const original = commit(archive('healthy'), 'saved', 1);
  const broken = { ...original, groups: [null], snapshots: [{ ...original.snapshots[0], schemaVersion: 99 }, ...original.snapshots] };
  const { run, data, events } = harness([], { stored: broken });
  const view = await run({ type: 'read' });
  assert.equal(view.damagedBackups, 1);
  assert.ok(view.error);
  assert.equal(view.backups.length, 1);
  await assert.rejects(run({ type: 'export-json' }), /recovery/u);
  await assert.rejects(run({ type: 'export-text' }), /recovery/u);
  const { revision } = await run({ type: 'preview-restore', id: view.backups[0].id });
  await run({ type: 'restore', id: view.backups[0].id, revision });
  assert.deepEqual(data[RAW_KEY].data, broken);
  assert.deepEqual(data[STORAGE_KEY].groups, original.groups);
  assert.deepEqual(events, ['preserved', 'written']);

  const partial = harness([], { stored: { ...broken, groups: original.groups } });
  const readable = await partial.run({ type: 'read' });
  assert.equal(readable.error, null);
  assert.equal(readable.damagedBackups, 1);
  assert.deepEqual(readable.groups, original.groups);
});

test('T5 future or mixed legacy data and failed migration stay raw until confirmed recovery can preserve them', async () => {
  const legacy = { schemaVersion: 0, sessions: [{ savedAt: 1, tabs: [{ url: url(1) }] }] };
  for (const stored of [{ schemaVersion: 99, payload: 'keep' }, legacy, {
    ...legacy, sessions: [...legacy.sessions, { savedAt: 2, tabs: [{ url: 'about:config' }] }],
  }]) {
    let blocked = true;
    let blockRaw = true;
    const { run, data, events } = harness([], { stored, failWrite: (key) => key === RAW_KEY ? blockRaw : blocked });
    const text = exportJson(archive('recovered'));
    assert.ok((await run({ type: 'read' })).error);
    await assert.rejects(previewJson(run, '{'), /valid JSON/u);
    const { revision, history } = await previewJson(run, text); // Preview alone models choosing Cancel.
    assert.deepEqual(events, []);
    await assert.rejects(run({ type: 'import-json', revision, text, history }), /could not be preserved/u);
    assert.deepEqual(data[STORAGE_KEY], stored);
    assert.equal(data[RAW_KEY], undefined);
    blocked = false;
    blockRaw = false;
    // Prevent a fresh automatic migration from replacing the version being deliberately recovered.
    if (stored === legacy) blocked = true;
    if (blocked) {
      await assert.rejects(run({ type: 'import-json', revision, text, history }), /Disk full/u);
      assert.deepEqual(data[RAW_KEY].data, stored);
      assert.deepEqual(data[STORAGE_KEY], stored);
    } else {
      await run({ type: 'import-json', revision, text, history });
      assert.deepEqual(data[RAW_KEY].data, stored);
      assert.equal(data[STORAGE_KEY].groups[0].name, 'recovered');
    }
  }
});

test('healthy migration assigns stable IDs and queued changes serialize', async () => {
  const { run, data } = harness([live(1)], { stored: {
    schemaVersion: 0, sessions: [{ name: 'Old', savedAt: 1, tabs: [{ url: url(1) }] }],
  } });
  const { groups: [old], revision } = await run({ type: 'read' });
  await Promise.all([run({ type: 'rename', groupId: old.id, revision, name: 'Migrated' }), save(run)]);
  assert.equal(data[STORAGE_KEY].groups[1].id, old.id);
  assert.equal(data[STORAGE_KEY].groups[1].name, 'Migrated');
});

test('T9 previews and skips repeat groups while retaining differences and deliberate duplicate rows', async () => {
  const { run, data } = harness();
  const first = '\uFEFFhttps://example.com/ | A\r\nhttps://example.com/ | A\r\ninvalid';
  async function append(text, includeRepeats = false) {
    const preview = await run({ type: 'preview-text', text, includeRepeats });
    return run({ type: 'import-text', text, includeRepeats, revision: preview.revision });
  }
  assert.deepEqual(await append(first), { tabs: 2, groups: 1, skipped: 1, repeats: 0, revision: 'empty' });
  const stored = data[STORAGE_KEY];
  assert.equal((await append(first)).repeats, 1);
  assert.deepEqual(data[STORAGE_KEY], stored);
  assert.equal((await append('https://example.com/ | B\nhttps://example.com/ | A')).groups, 1);
  assert.equal((await append(first, true)).groups, 1);
  const before = data[STORAGE_KEY];
  await assert.rejects(append('bad\nhttps://user:pass@example.com/'), /No supported/u);
  assert.equal(data[STORAGE_KEY], before);
});

test('T11 a replacement worker reads the saved group after partial explicit closure and cannot replay the batch', async () => {
  let midClose;
  const fixture = harness([live(1), live(2)], {
    afterRemove: (tabs) => {
      midClose = fixture.restart();
      tabs.delete(999);
    },
  });
  const { closeToken } = await save(fixture.run);
  assert.deepEqual(await close(fixture.run, closeToken), { closed: 1, reasons: { window: 1 } });
  await assert.rejects(close(midClose, closeToken), /expired/u);
  assert.deepEqual((await midClose({ type: 'read' })).groups[0].tabs.map(({ url }) => url), [url(1), url(2)]);
  assert.equal(fixture.tabs.has(2), true);
});

test('T12 rechecks a stable keeper and keeps the last source when either tab changes during lookup', async () => {
  const keeper = { id: 9, url: 'chrome-extension://id/saved.html' };
  for (const change of ['remove', 'move', 'navigate', 'source', 'stable']) {
    let release;
    let waitForLookup;
    const lookup = new Promise((resolve) => { waitForLookup = resolve; });
    const halt = () => new Promise((resolve) => { release = resolve; waitForLookup(); });
    let queries = 0;
    const fixture = harness([live(1), keeper], {
      beforeGet: (id) => { if (change !== 'source' && id === 1) return halt(); },
      beforeQuery: () => { if (change === 'source' && ++queries === 3) return halt(); },
    });
    const { run, tabs, emit, events } = fixture;
    const { closeToken } = await save(run);
    const pending = close(run, closeToken);
    await lookup;
    if (change === 'remove') {
      tabs.delete(keeper.id);
      emit('removed', keeper.id);
    } else if (change === 'move') {
      // A move away and back invalidates the keeper even if a lookup sees it again.
      emit('detached', keeper.id);
      emit('attached', keeper.id);
    } else if (change === 'navigate') {
      tabs.get(keeper.id).url = url('navigated');
      emit('updated', keeper.id, { url: url('navigated') });
    } else if (change === 'source') {
      // A transient title change during the shared lookup still invalidates the source.
      emit('updated', 1, { title: 'New source title' });
    }
    release();
    assert.deepEqual(await pending, change === 'stable'
      ? { closed: 1, reasons: {} }
      : { closed: 0, reasons: { [change === 'source' ? 'changed' : 'window']: 1 } });
    assert.equal(tabs.has(1), change !== 'stable');
    assert.equal(events.includes('removed 1'), change === 'stable');
  }
});

test('T13 native backup retains near-quota history and discloses exact omissions in a full profile', async () => {
  const group = savedGroup('History', Array.from({ length: 420 }, (_, i) => url(i)));
  for (const tab of group.tabs) tab.title = 'é'.repeat(1000);
  let original = emptyLibrary();
  for (let i = 0; i < 4; i++) {
    original = commit({ ...original, groups: [{ ...group, name: `State ${i}` }] }, 'saved', Date.now());
  }
  assert.ok(Buffer.byteLength(JSON.stringify(original.snapshots)) > 3.3 * 1024 * 1024);
  const source = harness([], { stored: original });
  const native = await source.run({ type: 'export-json' });
  const clean = harness();
  const cleanResult = await importJson(clean.run, native);
  assert.deepEqual(cleanResult.history, { addedCheckpoints: 3, omittedCheckpoints: 0, retiredCheckpoints: 0 });
  const restored = clean.data[STORAGE_KEY];
  assert.deepEqual(restored.importedSnapshots, original.snapshots.slice(1));
  assert.deepEqual(restored.groups, original.groups);
  assert.deepEqual(restored.previous.groups, []);
  assert.deepEqual((await clean.run({ type: 'read' })).backups.map(({ groups }) => groups), [0, 1, 1, 1, 1]);

  const local = commit(archive('Original local state'), 'saved');
  const occupied = Array.from({ length: 55 }, (_, i) => ({
    ...local.snapshots[0], id: `occupied-${i}`, groups: archive(`Occupied ${i}`).groups,
  }));
  const before = { ...local, importedSnapshots: occupied };
  const busy = harness([], { stored: before });
  const preview = await previewJson(busy.run, native);
  assert.deepEqual(preview.history, { addedCheckpoints: 0, omittedCheckpoints: 3, retiredCheckpoints: 0 });
  assert.deepEqual(busy.data[STORAGE_KEY], before);
  assert.deepEqual(busy.events, []);
  const confirmed = await busy.run({ type: 'import-json', revision: preview.revision, history: preview.history, text: native });
  assert.deepEqual(confirmed.history, preview.history);
  assert.deepEqual(busy.data[STORAGE_KEY].importedSnapshots, occupied);
  assert.deepEqual(busy.data[STORAGE_KEY].snapshots.slice(1), local.snapshots);
  assert.deepEqual(busy.data[STORAGE_KEY].previous.groups, local.groups);

  const heavyLocal = {
    ...original,
    groups: [{ ...group, name: 'Heavy local' }],
    snapshots: original.snapshots.map((entry, i) => ({ ...entry, groups: [{ ...group, name: `Local ${i}` }] })),
    importedSnapshots: original.snapshots.map((entry, i) => ({
      ...entry, id: `heavy-imported-${i}`, groups: [{ ...group, name: `Imported ${i}` }],
    })),
  };
  const byteLimited = harness([], { stored: heavyLocal });
  const capped = await previewJson(byteLimited.run, native);
  assert.deepEqual(capped.history, { addedCheckpoints: 0, omittedCheckpoints: 3, retiredCheckpoints: 1 });
  assert.deepEqual(byteLimited.data[STORAGE_KEY], heavyLocal);
  const result = await byteLimited.run({ type: 'import-json', revision: capped.revision, history: capped.history, text: native });
  const library = byteLimited.data[STORAGE_KEY];
  assert.deepEqual(result.history, capped.history);
  assert.deepEqual(library.previous.groups, heavyLocal.groups);
  assert.deepEqual(library.snapshots.slice(1), heavyLocal.snapshots.slice(0, 3));
  assert.deepEqual(library.importedSnapshots, heavyLocal.importedSnapshots.slice(0, 3));
  assert.ok(Buffer.byteLength(await byteLimited.run({ type: 'export-json' })) <= MAX_IMPORT_BYTES);
});

test('T15 damaged undo or settings leave current groups exportable and preserve raw data and outgoing history', async () => {
  const recent = commit(archive('Readable checkpoint'), 'saved', 1);
  const original = { ...recent, groups: archive('Current tabs').groups };
  for (const damaged of [{ undo: { groupIndex: -1 } }, { settings: { allowFiles: true } }]) {
    const broken = { ...original, ...damaged };
    const { run, data, events } = harness([], { stored: broken });
    const view = await run({ type: 'read' });
    assert.equal(view.error, null);
    assert.equal(view.damagedMetadata, true);
    assert.equal(view.undo, false);
    assert.deepEqual(view.groups, original.groups);
    assert.deepEqual(JSON.parse(await run({ type: 'export-json' })).groups, original.groups);
    assert.match(await run({ type: 'export-text' }), /Current tabs/u);
    assert.equal(data[RAW_KEY], undefined);
    const id = recent.snapshots[0].id;
    const preview = await run({ type: 'preview-restore', id });
    assert.deepEqual(preview.outgoing, { groups: 1, tabs: 1 });
    assert.equal(preview.preservesRaw, true);
    await run({ type: 'restore', id, revision: preview.revision });
    assert.deepEqual(events, ['preserved', 'written']);
    assert.deepEqual(data[RAW_KEY].data, broken);
    assert.deepEqual(data[STORAGE_KEY].groups, recent.groups);
    assert.deepEqual(data[STORAGE_KEY].previous.groups, original.groups);
    assert.deepEqual(data[STORAGE_KEY].settings, { includePinned: false, allowFiles: Boolean(damaged.settings) });
    assert.equal((await run({ type: 'read' })).damagedMetadata, false);
  }
});

test('T16 counts observed removals only and shares the result with saved-tabs feedback', async () => {
  for (const outcome of ['survives', 'delayed event', 'lookup confirms', 'unconfirmed']) {
    const fixture = harness([live(1)], {
      extensionScheme: 'moz-extension:',
      beforeQuery: (windowId) => {
        if (windowId === undefined && outcome === 'unconfirmed') throw new Error('Tab enumeration failed');
      },
      removeTab: (id, tabs, emit) => {
        if (outcome === 'delayed event') {
          setTimeout(() => { tabs.delete(id); emit('removed', id); }, 25);
        } else if (outcome === 'lookup confirms') {
          tabs.delete(id);
        }
      },
    });
    const { run, tabs, session } = fixture;
    const { closeToken } = await save(run);
    const popup = await close(run, closeToken);
    const { windowId, at, ...library } = session[CLOSE_RESULT_KEY];
    const closed = outcome === 'delayed event' || outcome === 'lookup confirms';
    const expected = closed ? { closed: 1, reasons: {} }
      : { closed: 0, reasons: { [outcome === 'survives' ? 'browser' : 'unconfirmed']: 1 } };
    assert.equal(tabs.has(1), !closed);
    assert.deepEqual(popup, expected);
    assert.deepEqual(library, expected);
    assert.equal(windowId, 1);
    assert.ok(at > 0);
    assert.equal(closeMessage(popup), closeMessage(library));
    if (outcome === 'survives') assert.match(closeMessage(popup), /Closed 0 tabs\. 1 tab kept open/u);
    if (outcome === 'unconfirmed') assert.match(closeMessage(popup), /Could not confirm closure for 1 tab/u);
  }
});

test('T18 a rejected text preview leaves data unchanged and releases the worker queue', { timeout: 4000 }, async () => {
  const original = commit(archive('Original'), 'saved');
  const { run, data, events } = harness([live(1)], { stored: original });
  const start = performance.now();
  const rejected = run({ type: 'preview-text', text: 'invalid text' + ' '.repeat(64 * 1024) + 'x' });
  const read = run({ type: 'read' });
  await assert.rejects(rejected, /No supported/u);
  assert.deepEqual((await read).groups, original.groups);
  assert.deepEqual(data[STORAGE_KEY], original);
  assert.deepEqual(events, []);
  assert.deepEqual(await run({ type: 'save', windowId: 1 }), { saved: 1 });
  assert.ok(performance.now() - start < 2500);
});
