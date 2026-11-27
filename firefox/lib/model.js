export const SCHEMA_VERSION = 1;
export const JSON_FORMAT = 'keenkit-tab-saver';
export const STORAGE_KEY = 'keenkitTabSaver';
export const RAW_KEY = 'keenkitTabSaverRecovery';
export const CLOSE_RESULT_KEY = 'keenkitTabSaverCloseResult';
export const DEFAULT_SETTINGS = { includePinned: false, allowFiles: false };
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
export const MAX_GROUPS = 1000;
export const MAX_TABS = 5000;
export const MAX_NAME = 240;
export const MAX_TITLE = 2048;
export const MAX_URL = 8192;
export const RESTORE_BATCH = 20;

const MAX_CURRENT_BYTES = 1024 * 1024;
const LOCAL_HISTORY_BYTES = 3.5 * 1024 * 1024;
const IMPORTED_HISTORY_BYTES = 5.5 * 1024 * 1024;
const MAX_LOCAL_SNAPSHOTS = 34;
const MAX_IMPORTED_SNAPSHOTS = 55;
const DAY = 86_400_000;
const CHECKPOINT_REASONS = [
  'saved', 'renamed', 'deleted', 'undone', 'settings', 'migrated', 'text-import', 'json-import', 'restored', 'previous',
];
const INVALID = 'This backup contains invalid library data.';
const TOO_LARGE = 'This library exceeds the tab, group or storage limit.';
const encoder = new TextEncoder();

export function utf8Bytes(text) {
  return encoder.encode(text).byteLength;
}

export function emptyLibrary() {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 'empty',
    settings: { ...DEFAULT_SETTINGS },
    groups: [],
    undo: null,
    snapshots: [],
    importedSnapshots: [],
    previous: null,
  };
}

export function safeUrl(value, allowFiles = false) {
  if (typeof value !== 'string' || value.length > MAX_URL || /[\u0000-\u001f\u007f\\]/u.test(value)) return null;
  const input = value.trim();
  try {
    const url = new URL(input);
    if (url.href.length > MAX_URL || url.username || url.password) return null;
    if (/^https?:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(input) && url.hostname) return url.href;
    if (allowFiles && /^file:\/\/\/[^/]/iu.test(input) && !url.hostname
        && /^\/[^/]/u.test(url.pathname) && !/%(?:2f|5c|00)/iu.test(url.pathname)) return url.href;
  } catch {
    // The input has no valid absolute URL.
  }
  return null;
}

export function canReopenLocalFiles(extensionUrl) {
  return !extensionUrl.startsWith('moz-extension:');
}

export function makeTab(url, title) {
  return { id: crypto.randomUUID(), url, title: title?.trim().slice(0, MAX_TITLE) || url };
}

export function makeGroup(tabs, createdAt = Date.now(), name = '') {
  return { id: crypto.randomUUID(), createdAt, name, tabs };
}

export function groupName(group) {
  return group.name || formatTime(group.createdAt);
}

export function formatTime(time) {
  return new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function counts(groups) {
  return { groups: groups.length, tabs: groups.reduce((total, group) => total + group.tabs.length, 0) };
}

export function findGroups(groups, query) {
  const term = query.trim().toLowerCase();
  if (!term) return groups;
  return groups.flatMap((group) => {
    const tabs = group.tabs.filter((tab) => tab.title.toLowerCase().includes(term) || tab.url.toLowerCase().includes(term));
    return tabs.length ? [{ ...group, tabs }] : [];
  });
}

function fitHistory(entries, budget, maximum) {
  const kept = [];
  for (const entry of entries) {
    const size = utf8Bytes(JSON.stringify(entry)) + 1;
    if (kept.length === maximum) break;
    if (size > budget) continue;
    budget -= size;
    kept.push(entry);
  }
  return kept;
}

function rotateSnapshots(newestFirst, now) {
  const days = new Set();
  const today = Math.floor(now / DAY);
  return newestFirst.filter((snapshot, index) => {
    const day = Math.floor(snapshot.createdAt / DAY);
    if (index >= 20 && (day > today || day < today - 13 || days.has(day))) return false;
    days.add(day);
    return true;
  });
}

function checkpoint(groups, reason, createdAt) {
  return { schemaVersion: SCHEMA_VERSION, id: crypto.randomUUID(), createdAt, reason, groups };
}

export function commit(library, reason, now = Date.now()) {
  validateCurrent(library);
  const snapshots = rotateSnapshots([checkpoint(library.groups, reason, now), ...library.snapshots], now);
  return { ...library, revision: crypto.randomUUID(), snapshots: fitHistory(snapshots, LOCAL_HISTORY_BYTES, MAX_LOCAL_SNAPSHOTS) };
}

export function backupEntries(library) {
  return [...(library.previous ? [library.previous] : []), ...library.snapshots, ...library.importedSnapshots];
}

export function fitImportedHistory(library, entries = library.importedSnapshots) {
  if (!entries.length) return entries;
  const withoutImports = JSON.stringify({ format: JSON_FORMAT, ...library, importedSnapshots: [] });
  const available = MAX_IMPORT_BYTES - utf8Bytes(withoutImports);
  return fitHistory(entries, Math.min(IMPORTED_HISTORY_BYTES, available), MAX_IMPORTED_SNAPSHOTS);
}

export function mergeImportedHistory(library, incoming) {
  const local = [...(library.previous ? [library.previous] : []), ...library.snapshots];
  const ids = new Set(local.map(({ id }) => id));
  const localContents = new Set(local.map(({ groups }) => JSON.stringify(groups)));
  const distinctExisting = library.importedSnapshots.filter(
    ({ groups }) => !localContents.has(JSON.stringify(groups)),
  );
  const existing = fitImportedHistory(library, distinctExisting);
  const seen = new Set([...localContents, ...existing.map(({ groups }) => JSON.stringify(groups))]);
  for (const { id } of existing) ids.add(id);
  const added = [];
  for (const entry of backupEntries(incoming)) {
    const content = JSON.stringify(entry.groups);
    if (seen.has(content)) continue;
    seen.add(content);
    // Keep distinct contents even if a backup reuses an ID from this profile.
    const id = ids.has(entry.id) ? crypto.randomUUID() : entry.id;
    ids.add(id);
    added.push({ ...entry, id });
  }
  const importedSnapshots = fitImportedHistory(library, [...existing, ...added]);
  const addedCheckpoints = importedSnapshots.length - existing.length;
  return {
    importedSnapshots, addedCheckpoints, omittedCheckpoints: added.length - addedCheckpoints,
    retiredCheckpoints: distinctExisting.length - existing.length,
  };
}

export function replaceGroups(library, groups, reason, now = Date.now(), preserveCurrent = true) {
  const previous = preserveCurrent ? checkpoint(library.groups, 'previous', now) : library.previous;
  return commit({ ...library, groups, undo: null, previous }, reason, now);
}

export function deleteSaved(library, groupId, tabId) {
  const groupIndex = library.groups.findIndex((group) => group.id === groupId);
  if (groupIndex < 0) throw new Error('That group is no longer available.');
  const group = library.groups[groupIndex];
  const groups = [...library.groups];
  let undo = { group, groupIndex };
  if (tabId) {
    const tabIndex = group.tabs.findIndex((tab) => tab.id === tabId);
    if (tabIndex < 0) throw new Error('That tab is no longer available.');
    if (group.tabs.length > 1) {
      groups[groupIndex] = { ...group, tabs: group.tabs.filter((tab) => tab.id !== tabId) };
      undo = { ...undo, tabId, tabIndex };
    } else {
      groups.splice(groupIndex, 1);
    }
  } else {
    groups.splice(groupIndex, 1);
  }
  return { ...library, groups, undo };
}

export function undoDelete(library) {
  const { undo } = library;
  if (!undo) throw new Error('There’s no deletion to undo.');
  const groups = [...library.groups];
  const index = groups.findIndex((group) => group.id === undo.group.id);
  if (index < 0) {
    groups.splice(undo.groupIndex, 0, undo.group);
  } else if (undo.tabId) {
    const group = groups[index];
    if (group.tabs.some(({ id }) => id === undo.tabId)) throw new Error('That tab is already in the group.');
    const tabs = [...group.tabs];
    tabs.splice(undo.tabIndex, 0, undo.group.tabs[undo.tabIndex]);
    groups[index] = { ...group, tabs };
  }
  return { ...library, groups: groups.sort((a, b) => b.createdAt - a.createdAt), undo: null };
}

function validate(condition, message = INVALID) {
  if (!condition) throw new Error(message);
}

function validTime(time) {
  validate(Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000);
  return time;
}

function validId(id) {
  validate(typeof id === 'string' && id.length > 0 && id.length <= 128);
  return id;
}

function normalizeSettings(settings) {
  return { includePinned: settings?.includePinned === true, allowFiles: settings?.allowFiles === true };
}

function uniqueIds(items) {
  validate(new Set(items.map((item) => item.id)).size === items.length);
}

function normalizeGroup(group) {
  validate(group && typeof group.name === 'string' && group.name.length <= MAX_NAME && Array.isArray(group.tabs) && group.tabs.length > 0);
  validate(group.tabs.length <= MAX_TABS, TOO_LARGE);
  const tabs = group.tabs.map((tab) => {
    const url = safeUrl(tab?.url, true);
    validate(url && typeof tab.title === 'string' && tab.title.trim() && (tab.title.length <= MAX_TITLE || tab.title === url));
    return { id: validId(tab.id), url, title: tab.title };
  });
  uniqueIds(tabs);
  return { id: validId(group.id), createdAt: validTime(group.createdAt), name: group.name, tabs };
}

function normalizeGroups(value) {
  validate(Array.isArray(value));
  validate(value.length <= MAX_GROUPS, TOO_LARGE);
  let total = 0;
  const groups = value.map((group) => {
    total += group?.tabs?.length ?? 0;
    validate(total <= MAX_TABS, TOO_LARGE);
    return normalizeGroup(group);
  });
  uniqueIds(groups);
  uniqueIds(groups.flatMap(({ tabs }) => tabs));
  validate(utf8Bytes(JSON.stringify(groups)) <= MAX_CURRENT_BYTES, TOO_LARGE);
  return groups;
}

function normalizeUndo(undo, groups) {
  if (undo === null) return null;
  validate(undo && Number.isSafeInteger(undo.groupIndex) && undo.groupIndex >= 0);
  const group = normalizeGroup(undo.group);
  validate(utf8Bytes(JSON.stringify(group)) <= MAX_CURRENT_BYTES, TOO_LARGE);
  const current = groups.find(({ id }) => id === group.id);
  if (undo.tabId === undefined) {
    validate(!current);
    return { group, groupIndex: undo.groupIndex };
  }
  validate(current && Number.isSafeInteger(undo.tabIndex) && undo.tabIndex >= 0);
  validate(group.tabs[undo.tabIndex]?.id === undo.tabId && !current.tabs.some((tab) => tab.id === undo.tabId));
  return { group, groupIndex: undo.groupIndex, tabId: undo.tabId, tabIndex: undo.tabIndex };
}

export function validateCurrent({ groups, undo = null }) {
  normalizeGroups(groups);
  normalizeUndo(undo, groups);
}

function normalizeSnapshot(snapshot) {
  validate(snapshot?.schemaVersion === SCHEMA_VERSION && CHECKPOINT_REASONS.includes(snapshot.reason));
  return {
    schemaVersion: SCHEMA_VERSION, id: validId(snapshot.id), createdAt: validTime(snapshot.createdAt),
    reason: snapshot.reason, groups: normalizeGroups(snapshot.groups),
  };
}

function migrateV0(value) {
  validate(Array.isArray(value.sessions));
  validate(value.sessions.length <= MAX_GROUPS, TOO_LARGE);
  let total = 0;
  const groups = value.sessions.map((session) => {
    validate(session && Array.isArray(session.tabs));
    total += session.tabs.length;
    validate(total <= MAX_TABS, TOO_LARGE);
    const tabs = session.tabs.map((tab) => {
      const url = safeUrl(tab?.url, true);
      validate(url && (tab.title === undefined || typeof tab.title === 'string'));
      return makeTab(url, tab.title);
    });
    return makeGroup(tabs, validTime(session.savedAt), session.name ?? '');
  });
  return { ...emptyLibrary(), groups: groups.sort((a, b) => b.createdAt - a.createdAt) };
}

export function inspectLibrary(value, { external = false } = {}) {
  if (!value || typeof value !== 'object') throw new Error(INVALID);
  const source = value.schemaVersion === 0 ? migrateV0(value) : value;
  if (source.schemaVersion !== SCHEMA_VERSION) throw new Error('This backup uses an unsupported data version.');
  const library = emptyLibrary();
  let error = null;
  let damagedMetadata = false;
  let damagedBackups = 0;
  let trimmedBackups = 0;
  if (!external) library.settings = normalizeSettings(source.settings);
  try {
    library.groups = normalizeGroups(source.groups);
  } catch (problem) {
    error = problem.message;
  }
  if (!external) {
    damagedMetadata = !Object.keys(DEFAULT_SETTINGS).every((key) => typeof source.settings?.[key] === 'boolean');
    if (!error) {
      try {
        library.undo = normalizeUndo(source.undo, library.groups);
      } catch {
        damagedMetadata = true;
      }
    }
  }
  const ids = new Set();
  function readSnapshot(snapshot) {
    try {
      const clean = normalizeSnapshot(snapshot);
      validate(!ids.has(clean.id));
      ids.add(clean.id);
      return clean;
    } catch (problem) {
      if (external) throw problem;
      damagedBackups++;
      return null;
    }
  }
  function readHistory(history, maximum, budget) {
    if (!Array.isArray(history)) {
      if (external) throw new Error(INVALID);
      damagedBackups++;
      return [];
    }
    validate(!external || history.length <= maximum, TOO_LARGE);
    const usable = history.slice(0, maximum).map(readSnapshot).filter(Boolean);
    const kept = external ? usable : fitHistory(usable, budget, maximum);
    trimmedBackups += history.length - Math.min(history.length, maximum) + usable.length - kept.length;
    return kept;
  }
  library.snapshots = readHistory(source.snapshots, MAX_LOCAL_SNAPSHOTS, LOCAL_HISTORY_BYTES);
  library.importedSnapshots = readHistory(source.importedSnapshots ?? [], MAX_IMPORTED_SNAPSHOTS, IMPORTED_HISTORY_BYTES);
  if (source.previous != null) library.previous = readSnapshot(source.previous);
  if (typeof source.revision === 'string' && source.revision.length <= 128) library.revision = source.revision;
  if (!external) {
    const retained = fitImportedHistory(library);
    trimmedBackups += library.importedSnapshots.length - retained.length;
    library.importedSnapshots = retained;
  }
  return { library, error, damagedMetadata, damagedBackups, trimmedBackups };
}

export function readLibrary(value) {
  const { library, error, damagedMetadata, damagedBackups } = inspectLibrary(value);
  if (error || damagedMetadata || damagedBackups) throw new Error(error ?? INVALID);
  return library;
}
