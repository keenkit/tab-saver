import {
  JSON_FORMAT, MAX_GROUPS, MAX_IMPORT_BYTES, MAX_TABS, MAX_TITLE, MAX_URL, inspectLibrary, makeGroup, makeTab, safeUrl, utf8Bytes,
  validateCurrent,
} from './model.js';

export function checkImportSize(bytes) {
  if (bytes > MAX_IMPORT_BYTES) throw new Error('Choose or paste a backup of 8 MiB or less.');
}

export function checkImportText(text) {
  if (typeof text !== 'string') throw new Error('Choose a backup file or paste tab text.');
  checkImportSize(text.length);
  checkImportSize(utf8Bytes(text));
}

export function exportJson(library) {
  return JSON.stringify({ format: JSON_FORMAT, ...library });
}

function checkJsonDepth(text) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quoted && character === '\\') i++;
    else if (character === '"') quoted = !quoted;
    else if (!quoted) {
      if (character === '{' || character === '[') depth++;
      if (character === '}' || character === ']') depth--;
      if (depth > 12) throw new Error('This JSON backup is nested too deeply.');
    }
  }
}

export function importJson(text) {
  checkImportText(text);
  checkJsonDepth(text);
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('This file isn’t valid JSON.');
  }
  if (value?.format !== JSON_FORMAT) throw new Error('Choose a KeenKit Tab Saver JSON backup.');
  const { library, error } = inspectLibrary(value, { external: true });
  if (error) throw new Error(error);
  return library;
}

const horizontalSpace = (character) => character === ' ' || character === '\t';

function textFields(rawLine) {
  let start = 0;
  let end = rawLine.length;
  while (rawLine[start] === ' ') start++;
  while (end > start && rawLine[end - 1] === ' ') end--;
  for (let pipe = rawLine.indexOf('|', start); pipe !== -1 && pipe < end; pipe = rawLine.indexOf('|', pipe + 1)) {
    if (!horizontalSpace(rawLine[pipe - 1]) && !(pipe + 1 < end && horizontalSpace(rawLine[pipe + 1]))) continue;
    let urlEnd = pipe;
    while (urlEnd > start && horizontalSpace(rawLine[urlEnd - 1])) urlEnd--;
    if (urlEnd - start > MAX_URL) return [];
    return [rawLine.slice(start, urlEnd), rawLine.slice(pipe + 1, end).trim()];
  }
  return end - start > MAX_URL ? [] : [rawLine.slice(start, end), ''];
}

export function parseTabText(text, { now = Date.now() } = {}) {
  checkImportText(text);
  let tabs = [];
  const groups = [];
  let total = 0;
  let skipped = 0;
  const finishGroup = () => {
    if (!tabs.length) return;
    if (groups.length >= MAX_GROUPS) throw new Error('This text contains too many groups.');
    groups.push(makeGroup(tabs, now));
    tabs = [];
  };
  for (const [, rawLine] of text.replace(/^\uFEFF/u, '').matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu)) {
    if (!rawLine.trim()) {
      finishGroup();
      continue;
    }
    const [address, title] = textFields(rawLine);
    const url = safeUrl(address, true);
    if (!url) {
      skipped++;
      continue;
    }
    if (++total > MAX_TABS || title.length > MAX_TITLE && title !== url) {
      throw new Error('This text contains too many tabs or an overlong title.');
    }
    tabs.push(makeTab(url, title === url ? '' : title));
  }
  finishGroup();
  validateCurrent({ groups });
  return { groups, skipped };
}

export function splitRepeatGroups(existing, incoming) {
  const signature = (group) => JSON.stringify(group.tabs.map(({ url, title }) => [url, title]));
  const seen = new Set(existing.map(signature));
  const newGroups = [];
  let repeats = 0;
  for (const group of incoming) {
    const key = signature(group);
    if (seen.has(key)) {
      repeats++;
    } else {
      seen.add(key);
      newGroups.push(group);
    }
  }
  return { newGroups, repeats };
}

export function exportTabText(groups) {
  return groups.map((group) => group.tabs.map((tab) => {
    const url = tab.url;
    const title = tab.title.replace(/[\r\n]+/gu, ' ').trim() || url;
    return `${url} | ${title}`;
  }).join('\n')).join('\n\n');
}
