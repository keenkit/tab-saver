import { api, closeMessage, plural, send } from './lib/ui.js';

const summary = document.querySelector('#summary');
const behavior = document.querySelector('#behavior');
const status = document.querySelector('#status');
const closeButton = document.querySelector('#close-saved');
const buttons = [...document.querySelectorAll('button')];
let closeRequest = null;

async function refresh() {
  const { tabs, groups, settings, error } = await send('summary');
  summary.textContent = error ? 'Open saved tabs for recovery options.' : `${plural(tabs, 'saved tab')} in ${plural(groups, 'group')}`;
  behavior.textContent = 'Saving keeps your tabs open.';
  if (!settings.includePinned) behavior.textContent += ' Pinned tabs are skipped.';
}

async function run(action) {
  for (const button of buttons) button.disabled = true;
  status.textContent = '';
  try {
    await action();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    for (const button of buttons) button.disabled = false;
    closeButton.hidden = !closeRequest;
  }
}

async function save(singleTab) {
  closeRequest = null;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active browser tab was found.');
  const { windowId } = tab;
  const { saved, closeToken } = await send('save', { windowId, tabId: singleTab ? tab.id : undefined, offerClose: true });
  if (closeToken) closeRequest = { windowId, token: closeToken };
  await refresh();
  status.textContent = saved ? `Saved ${plural(saved, 'tab')}. Your tabs are still open.` : 'There are no eligible tabs to save.';
}

document.querySelector('#save-all').onclick = () => run(() => save(false));
document.querySelector('#save-one').onclick = () => run(() => save(true));
closeButton.onclick = () => run(async () => {
  const request = closeRequest;
  closeRequest = null;
  status.textContent = closeMessage(await send('close-saved', request));
});
document.querySelector('#open-library').onclick = () => run(async () => {
  const { id } = await api.windows.getCurrent();
  await send('open-library', { windowId: id });
});

await run(refresh);
