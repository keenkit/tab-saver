import { importJson, exportJson, exportTabText, parseTabText, splitRepeatGroups } from './io.js';
import {
  STORAGE_KEY, RAW_KEY, CLOSE_RESULT_KEY, DEFAULT_SETTINGS, MAX_NAME, MAX_IMPORT_BYTES, RESTORE_BATCH,
  backupEntries, canReopenLocalFiles, commit, counts, deleteSaved, emptyLibrary, inspectLibrary, makeGroup, makeTab,
  fitImportedHistory, mergeImportedHistory, replaceGroups, safeUrl, undoDelete, utf8Bytes,
} from './model.js';

const CLOSE_LIFETIME = 120_000;

function checkTab(tab, source, windowId) {
  if (!tab) return 'unavailable';
  if (tab.windowId !== windowId) return 'moved';
  if (tab.pendingUrl || tab.status !== 'complete' || tab.discarded) return 'loading';
  if (tab.incognito || tab.url !== source.url || tab.pinned !== source.pinned || tab.title !== source.title) return 'changed';
  return null;
}

function sameTabs(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every((tab, index) => {
    const match = actual[index];
    return match?.id === tab.id && match.url === tab.url && match.title === tab.title;
  });
}

async function rawRevision(stored) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(stored)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createActions(api) {
  const libraryUrl = api.runtime.getURL('saved.html');
  const canReopenFiles = canReopenLocalFiles(libraryUrl);
  const batches = new Map();
  let queue = Promise.resolve();

  function mark(id, reason) {
    for (const batch of batches.values()) {
      const source = batch.sources.get(id);
      if (source) {
        source.reason = reason === 'unavailable' ? reason : source.reason ?? reason;
        if (reason === 'unavailable') source.onRemoved?.();
      }
    }
  }

  function invalidateKeeper(id) {
    for (const { keeper } of batches.values()) {
      if (keeper?.id === id) keeper.changed = true;
    }
  }

  api.tabs.onUpdated?.addListener((id, changes) => {
    if (changes.url !== undefined || changes.status === 'loading' || changes.discarded === true) invalidateKeeper(id);
    if (changes.url !== undefined || changes.title !== undefined || changes.pinned !== undefined) mark(id, 'changed');
    else if (changes.status === 'loading' || changes.discarded === true) mark(id, 'loading');
  });
  for (const event of [api.tabs.onMoved, api.tabs.onAttached, api.tabs.onDetached]) {
    event?.addListener((id) => {
      invalidateKeeper(id);
      mark(id, 'moved');
    });
  }
  api.tabs.onRemoved?.addListener((id) => {
    invalidateKeeper(id);
    mark(id, 'unavailable');
  });

  async function readRaw(key) {
    return (await api.storage.local.get(key))[key];
  }

  async function store(library) {
    library = { ...library, importedSnapshots: fitImportedHistory(library) };
    if (utf8Bytes(exportJson(library)) > MAX_IMPORT_BYTES) throw new Error('This library exceeds the storage limit.');
    await api.storage.local.set({ [STORAGE_KEY]: library });
    void api.runtime.sendMessage?.({ type: 'library-changed' }).catch(() => {});
  }

  async function read() {
    const stored = await readRaw(STORAGE_KEY);
    if (stored === undefined) return { library: emptyLibrary(), error: null };
    let result;
    try {
      result = inspectLibrary(stored);
      if (stored.schemaVersion === 0 && !result.error) {
        const library = commit(result.library, 'migrated');
        try {
          await store(library);
          return { ...result, library };
        } catch (problem) {
          result.error = `Could not upgrade the library. ${problem.message}`;
        }
      }
    } catch (problem) {
      result = { library: emptyLibrary(), error: problem.message, damagedBackups: 0 };
    }
    if (!stored?.revision || result.library.revision === 'empty' || result.error || result.damagedMetadata
        || result.damagedBackups || result.trimmedBackups) {
      result.library.revision = await rawRevision(stored);
    }
    return { ...result, stored };
  }

  async function preserveRaw(stored) {
    // Keep the prior raw copy when a later preservation attempt fails.
    const revision = await rawRevision(stored);
    await api.storage.local.set({ [RAW_KEY]: { revision, data: stored } }).catch(() => {
      throw new Error('The original library could not be preserved. Try downloading its raw data first.');
    });
    const copy = await readRaw(RAW_KEY);
    if (copy?.revision !== revision || await rawRevision(copy.data) !== revision) {
      throw new Error('The original library could not be preserved. Try downloading its raw data first.');
    }
    void api.runtime.sendMessage?.({ type: 'raw-preserved' }).catch(() => {});
  }

  function isLibraryTab(tab) {
    return tab?.url === libraryUrl && !tab.pendingUrl && !tab.incognito;
  }

  function libraryTab(tabs) {
    return tabs.find(isLibraryTab);
  }

  async function openLibrary(windowId) {
    const tabs = await api.tabs.query({ windowId });
    const existing = libraryTab(tabs);
    if (existing) return api.tabs.update(existing.id, { active: true });
    return api.tabs.create({ windowId, url: libraryUrl });
  }

  function pruneBatches(now) {
    for (const [windowId, batch] of batches) {
      if (batch.expires < now) batches.delete(windowId);
    }
  }

  async function save(library, { windowId, tabId, offerClose }, preserve) {
    if (!Number.isInteger(windowId) || windowId < 0) throw new Error('Open a browser window to save its tabs.');
    const now = Date.now();
    pruneBatches(now);
    if (offerClose) batches.delete(windowId);
    const source = tabId === undefined ? await api.tabs.query({ windowId }) : [await api.tabs.get(tabId)];
    const candidates = source.flatMap((tab) => {
      if (!Number.isInteger(tab?.id) || tab.windowId !== windowId || tab.incognito || (tab.pinned && !library.settings.includePinned)) return [];
      const url = safeUrl(tab.url, library.settings.allowFiles);
      return url ? [{ tab, saved: makeTab(url, tab.title) }] : [];
    });
    if (!candidates.length) return { saved: 0 };
    const group = makeGroup(candidates.map(({ saved }) => saved));
    const next = commit({ ...library, groups: [group, ...library.groups] }, 'saved');
    const batch = offerClose ? {
      token: crypto.randomUUID(), expires: now + CLOSE_LIFETIME, group,
      sources: new Map(candidates.map(({ tab, saved }) => [tab.id, {
        url: tab.url, pinned: tab.pinned, title: tab.title, savedUrl: saved.url,
        reason: saved.url.startsWith('file:') ? 'file' : checkTab(tab, tab, windowId),
      }])),
    } : null;
    // Observe changes while the save is being written. The queue prevents a close
    // request from reaching this batch until the write and read-back are complete.
    if (batch) batches.set(windowId, batch);
    try {
      if (preserve) await preserve();
      await store(next);
      const saved = await readRaw(STORAGE_KEY);
      const actual = saved?.groups?.[0];
      if (saved?.revision !== next.revision || actual?.id !== group.id || actual.name !== group.name
          || actual.createdAt !== group.createdAt || !sameTabs(actual.tabs, group.tabs)) {
        throw new Error('The save could not be verified. Your browser tabs are still open.');
      }
    } catch (error) {
      if (batch) batches.delete(windowId);
      throw error;
    }
    return { saved: candidates.length, ...(batch ? { closeToken: batch.token } : {}) };
  }

  function validKeeper(tab, windowId) {
    return tab?.windowId === windowId && isLibraryTab(tab) && tab.status === 'complete' && !tab.discarded;
  }

  async function prepareLibrary(windowId, batch) {
    const tabs = await api.tabs.query({ windowId });
    const existing = libraryTab(tabs);
    const active = tabs.some((tab) => tab.active && batch.sources.has(tab.id) && !batch.sources.get(tab.id).reason);
    if (existing) {
      batch.keeper = { id: existing.id };
      if (active) await api.tabs.update(existing.id, { active: true });
      return batch.keeper;
    }
    const page = await api.tabs.create({ windowId, url: libraryUrl, active });
    if (Number.isInteger(page?.id)) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const current = await api.tabs.get(page.id);
        if (current?.windowId !== windowId) break;
        if (validKeeper(current, windowId)) {
          batch.keeper = { id: page.id };
          return batch.keeper;
        }
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
    }
    throw new Error('The saved-tabs page did not open.');
  }

  async function verifyKeeper(keeper, windowId) {
    if (keeper.changed) return false;
    try {
      const page = await api.tabs.get(keeper.id);
      return validKeeper(page, windowId) && !keeper.changed;
    } catch {
      return false;
    }
  }

  function confirmRemoval(id, source) {
    if (source.reason === 'unavailable') return null;
    return new Promise((resolve) => {
      function finish(reason) {
        clearTimeout(deadline);
        clearTimeout(lookup);
        delete source.onRemoved;
        resolve(reason);
      }
      source.onRemoved = () => finish(null);
      const deadline = setTimeout(() => finish('unconfirmed'), 500);
      const lookup = setTimeout(() => {
        // A successful enumeration can establish absence when the event hasn't arrived.
        void api.tabs.query({}).then((tabs) => finish(tabs.some((tab) => tab.id === id) ? 'browser' : null)).catch(() => {});
      }, 400);
    });
  }

  async function verifyAndClose(id, source, windowId, keeper) {
    if (!await verifyKeeper(keeper, windowId)) return 'window';
    try {
      if (!await api.tabs.get(id)) return 'unavailable';
    } catch {
      return 'unavailable';
    }
    if (keeper.changed) return 'window';
    let tabs;
    try {
      tabs = await api.tabs.query({ windowId });
    } catch {
      return 'window';
    }
    if (keeper.changed || !validKeeper(tabs.find((tab) => tab.id === keeper.id), windowId)) return 'window';
    const tab = tabs.find((tab) => tab.id === id);
    if (!tab) return source.reason ?? 'moved';
    const reason = source.reason || checkTab(tab, source, windowId);
    if (reason) return reason;
    if (safeUrl(tab.url) !== source.savedUrl) return 'changed';
    try {
      await api.tabs.remove(id);
      return await confirmRemoval(id, source);
    } catch {
      return 'browser';
    }
  }

  async function closeSaved(library, { windowId, token }) {
    pruneBatches(Date.now());
    const batch = batches.get(windowId);
    if (!batch || batch.token !== token) throw new Error('This close request expired. Your tabs are still open.');
    if (!library.groups.some((group) => group.id === batch.group.id
        && sameTabs(group.tabs, batch.group.tabs))) {
      batches.delete(windowId);
      throw new Error('The saved group changed. Your tabs are still open.');
    }
    try {
      const reasons = {};
      let closed = 0;
      let keeper;
      if ([...batch.sources.values()].some((source) => !source.reason)) {
        try {
          keeper = await prepareLibrary(windowId, batch);
        } catch {
          // A verified library tab is required before removing any source.
        }
      }
      for (const [id, source] of batch.sources) {
        const reason = source.reason ?? (keeper ? await verifyAndClose(id, source, windowId, keeper) : 'window');
        if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
        else closed++;
      }
      const result = { closed, reasons };
      if (keeper) {
        try {
          await api.storage.session.set({ [CLOSE_RESULT_KEY]: { ...result, windowId, at: Date.now() } });
        } catch {
          // The popup can still report the result directly.
        }
      }
      return result;
    } finally {
      batches.delete(windowId);
    }
  }

  async function openTabs(library, { groupId, tabId, windowId, newWindow, localFile, offset = 0 }) {
    const group = library.groups.find(({ id }) => id === groupId);
    const tabs = group?.tabs.filter((tab) => tabId === undefined || tab.id === tabId);
    if (!tabs?.length) throw new Error('Those saved tabs are no longer available.');
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Invalid restore position.');
    const allowFile = Boolean(tabId && localFile === true && !newWindow && library.settings.allowFiles && canReopenFiles);
    const urls = tabs.map(({ url }) => safeUrl(url, allowFile)).filter(Boolean);
    let opened = 0;
    for (const url of urls.slice(offset, offset + RESTORE_BATCH)) {
      try {
        if (newWindow && opened === 0) {
          ({ id: windowId } = await api.windows.create({ url }));
        } else {
          await api.tabs.create({ url, windowId, active: Boolean(tabId) });
        }
        opened++;
      } catch {
        // Keep the saved URL available for retry.
      }
    }
    const next = offset + RESTORE_BATCH;
    return { opened, requested: tabs.length, next: next < urls.length ? next : null, windowId };
  }

  function view({ library, error, damagedMetadata, damagedBackups, trimmedBackups }) {
    return {
      revision: library.revision, settings: library.settings, groups: library.groups,
      undo: Boolean(library.undo), error, damagedMetadata, damagedBackups, trimmedBackups,
      backups: backupEntries(library).map(({ id, createdAt, reason, groups }) => ({
        id, createdAt, reason, ...counts(groups), source: library.previous?.id === id ? 'previous'
          : library.snapshots.some((entry) => entry.id === id) ? 'local' : 'imported',
      })),
    };
  }

  async function handle(message) {
    if (message.type === 'open-library') {
      await openLibrary(message.windowId);
      return null;
    }
    const state = await read();
    const { library, error, damagedMetadata, damagedBackups, trimmedBackups, stored } = state;
    const preserve = error || damagedMetadata || damagedBackups || trimmedBackups ? () => preserveRaw(stored) : null;

    async function write(next) {
      if (preserve) await preserve();
      await store(next);
    }

    const replacement = ['preview-json', 'import-json', 'preview-restore', 'restore'].includes(message.type);
    if (replacement) {
      const json = message.type.endsWith('json');
      const preview = message.type.startsWith('preview-');
      if (!preview && message.revision !== library.revision) return { stale: true };
      const incoming = json ? importJson(message.text) : null;
      const groups = json ? incoming.groups : backupEntries(library).find(({ id }) => id === message.id)?.groups;
      if (!groups) throw new Error('That backup is no longer available.');
      const next = replaceGroups(library, groups, json ? 'json-import' : 'restored', Date.now(), !error);
      let history;
      if (json) {
        const { importedSnapshots, ...disposition } = mergeImportedHistory(next, incoming);
        next.importedSnapshots = importedSnapshots;
        history = disposition;
      }
      if (preview) {
        return {
          revision: library.revision, outgoing: error ? null : counts(library.groups), incoming: counts(groups),
          preservesRaw: Boolean(preserve), history,
        };
      }
      if (json && Object.keys(history).some((key) => history[key] !== message.history?.[key])) return { stale: true };
      await write(next);
      return { ...counts(groups), history };
    }

    if (message.type === 'read') return view(state);
    if (message.type === 'summary') return { ...counts(library.groups), settings: library.settings, error };
    if (['open-tabs', 'rename', 'delete', 'undo'].includes(message.type) && message.revision !== library.revision) {
      return { stale: true };
    }
    if (error) throw new Error(`${error} Open saved tabs for recovery options.`);

    switch (message.type) {
      case 'export-json':
        return exportJson(library);
      case 'export-text':
        return exportTabText(library.groups);
      case 'save':
        return save(library, message, preserve);
      case 'close-saved':
        return closeSaved(library, message);
      case 'open-tabs':
        return openTabs(library, message);
      case 'rename': {
        const target = library.groups.find(({ id }) => id === message.groupId);
        if (!target) throw new Error('That group is no longer available.');
        const name = message.name.trim();
        if (name.length > MAX_NAME) throw new Error(`Use a group name of ${MAX_NAME} characters or fewer.`);
        if (target.name !== name) {
          const groups = library.groups.map((group) => group === target ? { ...group, name } : group);
          await write(commit({ ...library, groups }, 'renamed'));
        }
        return null;
      }
      case 'delete':
        await write(commit(deleteSaved(library, message.groupId, message.tabId), 'deleted'));
        return null;
      case 'undo':
        await write(commit(undoDelete(library), 'undone'));
        return null;
      case 'setting': {
        const { key, value } = message;
        if (!Object.hasOwn(DEFAULT_SETTINGS, key) || typeof value !== 'boolean') throw new Error('Invalid setting.');
        if (library.settings[key] !== value) {
          await write(commit({ ...library, settings: { ...library.settings, [key]: value } }, 'settings'));
        }
        return null;
      }
      case 'preview-text':
      case 'import-text': {
        if (message.type === 'import-text' && message.revision !== library.revision) return { stale: true };
        const { groups, skipped } = parseTabText(message.text);
        if (!groups.length) throw new Error('No supported tab URLs were found in this text.');
        const { newGroups, repeats } = splitRepeatGroups(library.groups, groups);
        const accepted = message.includeRepeats ? groups : newGroups;
        if (message.type === 'import-text' && accepted.length) {
          await write(commit({ ...library, groups: [...accepted, ...library.groups] }, 'text-import'));
        }
        return { ...counts(accepted), skipped, repeats, revision: library.revision };
      }
      default:
        throw new Error('Unknown tab saver action.');
    }
  }

  return (message) => {
    const result = queue.then(() => handle(message));
    queue = result.catch(() => {});
    return result;
  };
}
