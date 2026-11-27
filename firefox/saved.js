import { checkImportSize, checkImportText } from './lib/io.js';
import { CLOSE_RESULT_KEY, RAW_KEY, RESTORE_BATCH, STORAGE_KEY, canReopenLocalFiles, counts, findGroups, formatTime, groupName } from './lib/model.js';
import { api, closeMessage, element, plural, send } from './lib/ui.js';

const $ = (selector) => document.querySelector(selector);
const search = $('#search');
const status = $('#status');
const undo = $('#undo');
const renameDialog = $('#rename-dialog');
const transferDialog = $('#transfer-dialog');
const fileInput = $('#import-file');
const textInput = $('#import-text');
const fileDialog = $('#file-dialog');
const localFileUrl = $('#local-file-url');
const canReopenFiles = canReopenLocalFiles(api.runtime.getURL(''));
const transferStatus = $('#transfer-status');
const renameStatus = $('#rename-status');
const navigation = [...document.querySelectorAll('nav a')];
const settings = [...document.querySelectorAll('[data-setting]')];
const views = ['library', 'backups', 'settings', 'recovery'];
const reasons = {
  saved: 'Tabs saved', renamed: 'Group renamed', deleted: 'Tabs deleted', undone: 'Deletion undone',
  settings: 'Settings updated', migrated: 'Library upgraded', 'text-import': 'Text imported', 'json-import': 'JSON imported',
  restored: 'Backup restored', previous: 'Before the last replacement',
};
const PAGE_ROWS = 100;
let library;
let pageIndex = 0;
let refreshId = 0;
let hasRawCopy = false;

if (!canReopenFiles) {
  $('#file-help').textContent = 'Local file tabs stay open in Firefox. Use the saved file link to reopen them manually.';
}

function describe({ tabs, groups }) {
  return `${plural(tabs, 'tab')} in ${plural(groups, 'group')}`;
}

async function run(button, action, feedback = status) {
  button.disabled = true;
  feedback.textContent = '';
  try {
    await action();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function actionButton(label, action, { accessibleLabel, className } = {}) {
  const button = element('button', className, label);
  if (accessibleLabel) button.setAttribute('aria-label', accessibleLabel);
  button.onclick = () => run(button, action);
  return button;
}

const STALE_ACTION = 'The library changed. Review the current saved tabs and try again.';

async function sendFromRevision(type, payload) {
  const result = await send(type, payload);
  if (result?.stale) {
    await refresh();
    throw new Error(STALE_ACTION);
  }
  return result;
}

async function reopen(group, revision, tabId, newWindow = false, localFile = false) {
  let { id: windowId } = await api.windows.getCurrent();
  const webTabs = group.tabs.filter(({ url }) => !url.startsWith('file:')).length;
  let offset = 0;
  let total = 0;
  let requested;
  do {
    if (!tabId && webTabs > RESTORE_BATCH) {
      const batch = Math.min(RESTORE_BATCH, webTabs - offset);
      if (!confirm(`Open the next ${plural(batch, 'web tab')}? ${plural(webTabs - offset, 'web tab')} remaining.`)) {
        requested ??= group.tabs.length;
        break;
      }
    }
    const response = await sendFromRevision('open-tabs', {
      groupId: group.id, tabId, windowId, newWindow: newWindow && !total, localFile, offset, revision,
    });
    ({ requested, windowId, next: offset } = response);
    total += response.opened;
    status.textContent = `Opened ${plural(total, 'tab')} so far.`;
  } while (offset !== null);
  status.textContent = total === requested
    ? `Opened ${plural(total, 'tab')}.`
    : `Opened ${total} of ${plural(requested, 'tab')}. The other tabs are still saved.`;
}

async function remove(groupId, revision, tabId) {
  await sendFromRevision('delete', { groupId, revision, tabId });
  await refresh();
  status.textContent = tabId ? 'Tab deleted.' : 'Group deleted.';
}

function renderGroup(group, fullGroup, revision) {
  const name = groupName(group);
  const card = element('article', 'card group');
  const header = element('div', 'group-header');
  const metadata = element('div', 'group-meta');
  const title = element('h2', '', name);
  const displayed = group.tabs.length;
  const totalTabs = fullGroup.tabs.length;
  const tabCount = displayed === totalTabs ? plural(totalTabs, 'tab') : `${displayed} of ${plural(totalTabs, 'tab')} shown`;
  metadata.append(title, element('p', '', group.name ? `${tabCount} · ${formatTime(group.createdAt)}` : tabCount));
  const buttons = element('div', 'actions');
  buttons.append(
    actionButton('Restore all', () => reopen(fullGroup, revision)),
    actionButton('New window', () => reopen(fullGroup, revision, undefined, true), { accessibleLabel: `Restore ${name} in a new window` }),
    actionButton('Rename', () => {
      renameDialog.dataset.groupId = group.id;
      renameDialog.dataset.revision = revision;
      $('#group-name').value = group.name;
      renameStatus.textContent = '';
      renameDialog.showModal();
    }),
    actionButton('Delete', () => remove(group.id, revision), { className: 'quiet', accessibleLabel: `Delete group ${name}` }),
  );
  header.append(metadata, buttons);
  const list = element('ul', 'tab-list');
  for (const tab of group.tabs) {
    const row = element('li', 'tab-row');
    const detail = element('div', 'tab-detail');
    const glyph = element('span', 'tab-glyph');
    glyph.setAttribute('aria-hidden', 'true');
    const info = element('div', 'tab-info');
    info.append(element('span', 'tab-title', tab.title), element('span', 'tab-url', tab.url));
    detail.append(glyph, info);
    const actions = element('div', 'actions');
    const isFile = tab.url.startsWith('file:');
    const label = isFile ? (canReopenFiles ? 'Open file' : 'File link') : 'Restore';
    const restore = actionButton(label, async () => {
      if (!isFile || canReopenFiles) {
        if (isFile && !library.settings.allowFiles) throw new Error('Allow local file tabs in Settings to use this link.');
        return reopen(fullGroup, revision, tab.id, false, isFile);
      }
      const current = await send('read');
      if (current.revision !== revision) {
        await refresh();
        throw new Error(STALE_ACTION);
      }
      if (!current.settings.allowFiles) throw new Error('Allow local file tabs in Settings to use this link.');
      localFileUrl.value = tab.url;
      fileDialog.showModal();
      localFileUrl.select();
    }, { accessibleLabel: `${isFile ? (canReopenFiles ? 'Open file' : 'Show file link for') : 'Restore tab'} ${tab.title}` });
    actions.append(restore, actionButton('Delete', () => remove(group.id, revision, tab.id), {
      className: 'quiet', accessibleLabel: `Delete tab ${tab.title}`,
    }));
    row.append(detail, actions);
    list.append(row);
  }
  card.append(header, list);
  return card;
}

function renderGroups() {
  if (!library || library.error) return;
  const found = findGroups(library.groups, search.value);
  const total = counts(found);
  const matches = $('#matches');
  matches.hidden = !search.value.trim();
  matches.textContent = `Showing ${describe(total)}`;
  $('#summary').textContent = describe(counts(library.groups));
  const empty = library.groups.length ? 'No titles or URLs match your search.' : 'Save tabs from the toolbar or import a backup to get started.';
  const pages = Math.max(1, Math.ceil(total.tabs / PAGE_ROWS));
  pageIndex = Math.min(pageIndex, pages - 1);
  const start = pageIndex * PAGE_ROWS;
  const visible = [];
  const fullGroups = new Map(library.groups.map((group) => [group.id, group]));
  let position = 0;
  for (const group of found) {
    if (position >= start + PAGE_ROWS) break;
    const tabs = group.tabs.slice(Math.max(0, start - position), Math.max(0, start + PAGE_ROWS - position));
    position += group.tabs.length;
    if (tabs.length) visible.push(renderGroup({ ...group, tabs }, fullGroups.get(group.id), library.revision));
  }
  $('#groups').replaceChildren(...(visible.length ? visible : [element('p', 'card empty', empty)]));
  $('#pagination').hidden = pages === 1;
  $('#page-number').textContent = `Page ${pageIndex + 1} of ${pages}`;
  $('#previous-page').disabled = pageIndex === 0;
  $('#next-page').disabled = pageIndex + 1 === pages;
}

function historyMessage({ addedCheckpoints, omittedCheckpoints, retiredCheckpoints }, preview) {
  let text = preview ? `This will add ${plural(addedCheckpoints, 'unique checkpoint')} from the file.`
    : `Added ${plural(addedCheckpoints, 'unique checkpoint')} from the file.`;
  if (omittedCheckpoints) {
    const omitted = plural(omittedCheckpoints, 'unique checkpoint');
    text += preview ? ` ${omitted} from the file will be omitted because of storage limits.`
      : ` Omitted ${omitted} from the file because of storage limits.`;
    text += ' Keep the source JSON to retain this history.';
  }
  if (retiredCheckpoints) {
    const retired = plural(retiredCheckpoints, 'previously imported checkpoint');
    text += preview ? ` ${retired} will be removed because of storage limits. Export your current library first to keep them.`
      : ` Removed ${retired} because of storage limits.`;
  }
  return text;
}

async function replaceFrom(type, payload) {
  for (;;) {
    const preview = await send(type === 'restore' ? 'preview-restore' : 'preview-json', payload);
    const outgoing = preview.outgoing === null ? 'an unreadable library' : describe(preview.outgoing);
    let retention = preview.outgoing === null ? '' : ' You can undo this replacement from Backups until the next replacement.';
    if (preview.preservesRaw) retention += ' The original raw data will be preserved in this profile.';
    if (preview.history) retention += ` ${historyMessage(preview.history, true)}`;
    if (!confirm(`Replace ${outgoing} with ${describe(preview.incoming)}? Your settings stay as they are.${retention}`)) return null;
    const result = await send(type, { ...payload, revision: preview.revision, history: preview.history });
    if (!result.stale) return result;
    await refresh();
  }
}

function renderBackups() {
  const list = $('#backups');
  const warning = $('#backups-warning');
  warning.hidden = !library.damagedBackups && !library.trimmedBackups;
  warning.textContent = library.damagedBackups
    ? 'Some backups could not be read. You can download the original stored data.'
    : 'Some older backups exceed the storage limit. You can download the original stored data.';
  $('#raw-backups').hidden = !library.error && !library.damagedMetadata && warning.hidden;
  $('#raw-preserved').hidden = !hasRawCopy;
  list.replaceChildren();
  if (!library.backups.length) {
    list.append(element('p', 'card empty', 'There are no readable backups here yet.'));
    return;
  }
  const card = element('div', 'card backup-list');
  for (const snapshot of library.backups) {
    const row = element('div', 'backup-row');
    const info = element('div');
    const label = snapshot.source === 'imported' ? `Imported · ${reasons[snapshot.reason]}` : reasons[snapshot.reason];
    info.append(element('h2', '', label), element('p', '', `${formatTime(snapshot.createdAt)} · ${describe(snapshot)}`));
    const restore = actionButton(snapshot.source === 'previous' ? 'Undo replacement' : 'Restore backup', async () => {
      if (!await replaceFrom('restore', { id: snapshot.id })) return;
      await refresh();
      location.hash = 'library';
      status.textContent = snapshot.source === 'previous' ? 'Replacement undone.' : 'Backup restored.';
    });
    row.append(info, restore);
    card.append(row);
  }
  list.append(card);
}

function render() {
  if (!library) return;
  const view = location.hash.slice(1);
  const normalView = views.slice(0, 3).includes(view) ? view : 'library';
  const selected = library.error && normalView !== 'backups' ? 'recovery' : normalView;
  for (const name of views) $(`#${name}-view`).hidden = name !== selected;
  $('#recovery-message').textContent = library.error ?? '';
  $('#metadata-warning').hidden = !library.damagedMetadata;
  for (const link of navigation) {
    link.hidden = Boolean(library.error && link.hash === '#settings');
    if (link.hash === `#${selected}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  undo.hidden = Boolean(library.error || !library.undo);
  $('#export-section').hidden = Boolean(library.error);
  $('#text-controls').hidden = Boolean(library.error);
  $('#text-import-help').hidden = Boolean(library.error);
  if (renameDialog.open && renameDialog.dataset.revision !== library.revision) {
    renameDialog.close();
    status.textContent = STALE_ACTION;
  }
  if (selected === 'library') renderGroups();
  if (selected === 'backups') renderBackups();
  if (selected === 'settings') {
    for (const setting of settings) setting.checked = library.settings[setting.dataset.setting];
  }
}

async function refresh() {
  const id = ++refreshId;
  let result;
  try {
    result = await send('read');
  } catch (error) {
    result = { error: error.message, backups: [], groups: [] };
  }
  if (id !== refreshId) return;
  library = result;
  render();
}

function download(filename, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = element('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadRaw(preserved) {
  const key = preserved ? RAW_KEY : STORAGE_KEY;
  const data = (await api.storage.local.get(key))[key];
  if (data === undefined) throw new Error('There is no raw data to download.');
  download('keenkit-tab-saver-raw.json', JSON.stringify(preserved ? data.data : data), 'application/json');
}

async function importBackup(text, json) {
  checkImportText(text);
  let result;
  let includeRepeats = false;
  if (json) {
    result = await replaceFrom('import-json', { text });
    if (!result) return;
  } else {
    if (library.error) throw new Error('Choose a KeenKit JSON backup for recovery.');
    includeRepeats = $('#include-repeats').checked;
    for (;;) {
      const preview = await send('preview-text', { text, includeRepeats });
      if (preview.repeats) {
        const choice = includeRepeats ? 'includes' : 'skips';
        if (!confirm(`Import ${describe(preview)}? This ${choice} ${plural(preview.repeats, 'exact repeat group')}.`)) return;
      }
      result = await send('import-text', { text, includeRepeats, revision: preview.revision });
      if (!result.stale) break;
    }
  }
  transferDialog.close();
  search.value = '';
  pageIndex = 0;
  await refresh();
  location.hash = 'library';
  status.textContent = `Imported ${describe(result)}.`;
  if (result.history) status.textContent += ` ${historyMessage(result.history, false)}`;
  if (result.skipped) status.textContent += ` Skipped ${plural(result.skipped, 'unsupported line')}.`;
  if (result.repeats && !includeRepeats) status.textContent += ` Skipped ${plural(result.repeats, 'exact repeat group')}.`;
}

search.oninput = () => {
  pageIndex = 0;
  renderGroups();
};
$('#previous-page').onclick = () => { pageIndex--; renderGroups(); };
$('#next-page').onclick = () => { pageIndex++; renderGroups(); };
window.addEventListener('hashchange', render);
undo.onclick = () => run(undo, async () => {
  await sendFromRevision('undo', { revision: library.revision });
  await refresh();
  status.textContent = 'Deletion undone.';
});

function openTransfer() {
  fileInput.value = '';
  textInput.value = '';
  $('#include-repeats').checked = false;
  transferStatus.textContent = '';
  transferDialog.showModal();
}

$('#transfer').onclick = openTransfer;
$('#recovery-import').onclick = openTransfer;
for (const [selector, preserved] of [['#raw-current', false], ['#raw-backups', false], ['#raw-preserved', true]]) {
  const button = $(selector);
  button.onclick = () => run(button, () => downloadRaw(preserved));
}
$('#export-json').onclick = (event) => run(event.currentTarget, async () => {
  download('keenkit-tab-saver.json', await send('export-json'), 'application/json');
}, transferStatus);
$('#export-text').onclick = (event) => run(event.currentTarget, async () => {
  download('keenkit-tab-saver.txt', await send('export-text'), 'text/plain');
}, transferStatus);
$('#import-file-button').onclick = (event) => run(event.currentTarget, async () => {
  const [file] = fileInput.files;
  if (!file) throw new Error('Choose a file to import.');
  checkImportSize(file.size);
  const text = await file.text();
  await importBackup(text, file.name.toLowerCase().endsWith('.json') || text.trimStart().startsWith('{'));
}, transferStatus);
$('#import-text-button').onclick = (event) => run(event.currentTarget, () => importBackup(textInput.value, false), transferStatus);
$('#cancel-rename').onclick = () => renameDialog.close();
$('#rename-form').onsubmit = (event) => {
  event.preventDefault();
  void run(event.submitter, async () => {
    const { groupId, revision } = renameDialog.dataset;
    const name = $('#group-name').value;
    renameDialog.close();
    try {
      await sendFromRevision('rename', { groupId, revision, name });
    } catch (error) {
      if (error.message === STALE_ACTION) {
        status.textContent = error.message;
        return;
      }
      if (!renameDialog.open && library.revision === revision) renameDialog.showModal();
      throw error;
    }
    await refresh();
  }, renameStatus);
};
for (const setting of settings) {
  setting.onchange = () => run(setting, async () => {
    try {
      await send('setting', { key: setting.dataset.setting, value: setting.checked });
    } finally {
      await refresh();
    }
  });
}

api.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== api.runtime.id) return;
  if (message.type === 'library-changed') void refresh();
  if (message.type === 'raw-preserved') {
    hasRawCopy = true;
    $('#raw-preserved').hidden = false;
  }
});

async function showCloseResult(result) {
  if (!result || Date.now() - result.at > 120_000) return;
  if ((await api.windows.getCurrent()).id === result.windowId) status.textContent = closeMessage(result);
}

api.storage.session.onChanged.addListener((changes) => {
  if (Object.hasOwn(changes, CLOSE_RESULT_KEY)) void showCloseResult(changes[CLOSE_RESULT_KEY].newValue);
});

await refresh();
hasRawCopy = Object.hasOwn(await api.storage.local.get(RAW_KEY), RAW_KEY);
if (!$('#backups-view').hidden) $('#raw-preserved').hidden = !hasRawCopy;
const shortcut = (await api.commands.getAll()).find(({ name }) => name === 'save-all')?.shortcut;
$('#shortcut').textContent = shortcut || 'Unassigned';
await showCloseResult((await api.storage.session.get(CLOSE_RESULT_KEY))[CLOSE_RESULT_KEY]);
