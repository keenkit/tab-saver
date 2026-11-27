import { createActions } from './lib/actions.js';

const api = globalThis.browser ?? globalThis.chrome;
const run = createActions(api);

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== api.runtime.id || !message || ['library-changed', 'raw-preserved'].includes(message.type)) return false;
  run(message).then(
    (result) => sendResponse({ result }),
    (error) => sendResponse({ error: error.message }),
  );
  return true;
});

api.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'save-all') return;
  try {
    const windowId = tab?.windowId ?? (await api.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    await run({ type: 'save', windowId });
  } catch (error) {
    console.warn('Could not save this window:', error.message);
  }
});
