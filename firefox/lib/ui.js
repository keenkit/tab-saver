export const api = globalThis.browser ?? globalThis.chrome;

export async function send(type, payload = {}) {
  const response = await api.runtime.sendMessage({ type, ...payload });
  if (response?.error) throw new Error(response.error);
  if (!response) throw new Error('The extension didn’t respond. Try again.');
  return response.result;
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function plural(value, noun) {
  return `${value.toLocaleString()} ${noun}${value === 1 ? '' : 's'}`;
}

const closeReasons = {
  moved: 'moved',
  changed: 'changed since saving',
  loading: 'loading or navigating',
  file: 'local files',
  window: 'the saved-tabs page could not be verified',
  browser: 'could not be closed',
};

export function closeMessage({ closed, reasons }) {
  const kept = Object.entries(reasons).filter(([reason]) => reason in closeReasons);
  const total = kept.reduce((sum, [, count]) => sum + count, 0);
  const detail = kept.map(([reason, count]) => `${count} ${closeReasons[reason]}`).join(', ');
  return `Closed ${plural(closed, 'tab')}. ${plural(total, 'tab')} kept open${detail ? ` (${detail})` : ''}.`
    + (reasons.unconfirmed ? ` Could not confirm closure for ${plural(reasons.unconfirmed, 'tab')}.` : '')
    + (reasons.unavailable ? ` ${plural(reasons.unavailable, 'tab')} already unavailable.` : '');
}
