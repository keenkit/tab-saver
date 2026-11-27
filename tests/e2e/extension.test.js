import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';

import { exportJson } from '../../extension/lib/io.js';
import { MAX_IMPORT_BYTES, RAW_KEY, STORAGE_KEY, commit, emptyLibrary, makeGroup, makeTab } from '../../extension/lib/model.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const extension = path.join(root, 'extension');

const titles = {
  '/atlas': 'Atlas field notes',
  '/river': 'River survey guide',
  '/pinned': 'Pinned reference',
  '/keep': 'Keep this tab open',
};

test('unpacked Chromium extension saves, closes explicitly, restores, recovers and exports', { timeout: 140_000 }, async (t) => {
  assert.equal(process.env.DISPLAY, undefined, 'Run with DISPLAY unset');
  const scratch = await mkdtemp(path.join(root, '.qa-profile-'));
  const profile = path.join(scratch, 'profile');
  let blocked;
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === '/blocked') {
      blocked = response;
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>${titles[request.url] ?? 'Fixture'}</title>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let context;
  t.after(async () => {
    try {
      await context?.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(scratch, { recursive: true, force: true });
    }
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function launch(directory) {
    return chromium.launchPersistentContext(directory, {
      channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 }, colorScheme: 'light',
      downloadsPath: directory, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
  }
  context = await launch(profile);
  const errors = [];
  context.on('weberror', (error) => errors.push(error.error().message));
  let [worker] = context.serviceWorkers();
  worker ??= await context.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  const tabQuery = (query = {}) => worker.evaluate((filter) => chrome.tabs.query(filter), query);
  const locateTab = (url) => tabQuery().then((tabs) => tabs.find((tab) => tab.url === url));
  const addTab = async (url) => {
    const page = await context.newPage();
    await page.goto(url);
    return page;
  };

  const atlas = await addTab(origin + '/atlas');
  const river = await addTab(origin + '/river');
  const pinned = await addTab(origin + '/pinned');
  const initialAtlas = await locateTab(atlas.url());
  const initialRiver = await locateTab(river.url());
  const initialPinned = await locateTab(pinned.url());
  await worker.evaluate((id) => chrome.tabs.update(id, { pinned: true }), initialPinned.id);
  const popup = await addTab(base + '/popup.html');
  await expect(popup.locator('#summary')).toHaveText('0 saved tabs in 0 groups');
  await popup.getByRole('button', { name: 'Save all tabs in this window' }).click();
  await expect(popup.getByRole('status')).toHaveText('Saved 2 tabs. Your tabs are still open.');
  assert.equal(atlas.isClosed(), false);
  assert.equal(river.isClosed(), false);
  const open = context.waitForEvent('page');
  await popup.getByRole('button', { name: 'Close these tabs' }).click();
  const page = await open;
  await expect(popup.getByRole('status')).toHaveText('Closed 2 tabs. 0 tabs kept open.');
  assert.equal(atlas.isClosed(), true);
  assert.equal(river.isClosed(), true);
  assert.equal(pinned.isClosed(), false);
  await page.waitForURL(base + '/saved.html');
  await expect(page.locator('#summary')).toHaveText('2 tabs in 1 group');
  await expect(page.locator('#status')).toHaveText('Closed 2 tabs. 0 tabs kept open.');
  await popup.getByRole('button', { name: 'Open saved tabs' }).click();
  assert.equal((await tabQuery()).filter(({ url }) => url === base + '/saved.html').length, 1);
  const csp = await page.evaluate(async (url) => {
    const blocked = new Promise((resolve) => {
      document.addEventListener('securitypolicyviolation', (event) => resolve(event.effectiveDirective), { once: true });
    });
    const img = document.createElement('img');
    document.body.append(img);
    img.src = url;
    const directive = await blocked;
    img.remove();
    return { directive, iconLoaded: document.querySelector('.brand img').naturalWidth > 0 };
  }, origin + '/csp-probe');
  assert.deepEqual(csp, { directive: 'img-src', iconLoaded: true });
  assert.ok(!requests.includes('/csp-probe'));
  await expect(page.getByText('Pinned reference')).toHaveCount(0);

  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByLabel('Group name').fill('Field research');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('heading', { name: 'Field research' })).toBeVisible();

  const search = page.getByRole('searchbox');
  await search.fill('SURVEY');
  await expect(page.getByText('Showing 1 tab in 1 group')).toBeVisible();
  await expect(page.getByText('River survey guide')).toBeVisible();
  await expect(page.getByText('Atlas field notes')).toHaveCount(0);
  await search.fill(origin + '/atlas');
  await expect(page.getByText('Atlas field notes')).toBeVisible();
  await search.fill('unmatched');
  await expect(page.getByText('No titles or URLs match your search.')).toBeVisible();
  await search.clear();

  await page.getByRole('button', { name: 'Restore tab Atlas field notes' }).click();
  await expect(page.locator('#status')).toHaveText('Opened 1 tab.');
  await expect.poll(async () => Boolean((await tabQuery()).find(
    (tab) => tab.url === origin + '/atlas' && tab.id !== initialAtlas.id,
  ))).toBe(true);
  await page.getByRole('button', { name: 'Restore all' }).click();
  await expect(page.locator('#status')).toHaveText('Opened 2 tabs.');
  await expect.poll(async () => Boolean((await tabQuery()).find(
    (tab) => tab.url === origin + '/river' && tab.id !== initialRiver.id,
  ))).toBe(true);
  await page.getByRole('button', { name: 'Restore Field research in a new window' }).click();
  await expect(page.locator('#status')).toHaveText('Opened 2 tabs.');
  const tabsInNewWindow = async () => (await tabQuery()).filter((tab) => tab.windowId !== initialPinned.windowId);
  await expect.poll(async () => (await tabsInNewWindow()).map((tab) => tab.url))
    .toEqual([origin + '/atlas', origin + '/river']);
  const newTabs = await tabsInNewWindow();
  assert.equal(new Set(newTabs.map((tab) => tab.windowId)).size, 1);
  await worker.evaluate((id) => chrome.windows.remove(id), newTabs[0].windowId);

  await page.getByRole('button', { name: 'Delete tab Atlas field notes' }).click();
  await expect(page.locator('#summary')).toHaveText('1 tab in 1 group');
  await page.reload();
  await page.getByRole('button', { name: 'Undo delete' }).click();
  await expect(page.locator('#summary')).toHaveText('2 tabs in 1 group');

  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByRole('checkbox', { name: /Keep tabs open/ })).toHaveCount(0);
  await popup.reload();
  await expect(popup.locator('#behavior')).toContainText('Saving keeps your tabs open.');
  const keep = await addTab(origin + '/keep');
  await keep.bringToFront();
  // Invoke the popup document's handler while a regular browser tab has focus.
  await popup.getByRole('button', { name: 'Save this tab' }).evaluate((button) => button.click());
  await expect(popup.locator('#status')).toHaveText('Saved 1 tab. Your tabs are still open.');
  assert.equal(keep.isClosed(), false);

  await page.getByRole('link', { name: 'Saved tabs', exact: true }).click();
  await expect(page.locator('#summary')).toHaveText('3 tabs in 2 groups');
  await page.getByRole('button', { name: 'Import or export' }).click();
  const download = async (kind) => {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: `Export ${kind}` }).click();
    const file = await pending;
    return readFile(await file.path());
  };
  const json = await download('JSON');
  const text = await download('text');
  assert.equal(JSON.parse(json).schemaVersion, 1);
  assert.match(text.toString(), /Atlas field notes\n.*River survey guide/u);
  assert.match(text.toString(), /\n\n/u);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Delete group Field research' }).click();
  await expect(page.locator('#summary')).toHaveText('1 tab in 1 group');

  await page.getByRole('link', { name: 'Restore from backup' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('.backup-row').filter({ hasText: /Tabs saved.*3 tabs in 2 groups/u })
    .getByRole('button', { name: 'Restore backup' }).click();
  await expect(page.locator('#status')).toHaveText('Backup restored.');
  await expect(page.locator('#summary')).toHaveText('3 tabs in 2 groups');

  await page.getByRole('button', { name: 'Import or export' }).click();
  await page.getByLabel('Choose a backup file').setInputFiles({ name: 'tabs.txt', mimeType: 'text/plain', buffer: text });
  page.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /skips 2 exact repeat groups/u);
    await dialog.accept();
  });
  await page.getByRole('button', { name: 'Import file' }).click();
  await expect(page.locator('#status')).toHaveText('Imported 0 tabs in 0 groups. Skipped 2 exact repeat groups.');
  await expect(page.locator('#summary')).toHaveText('3 tabs in 2 groups');

  await page.getByRole('button', { name: 'Import or export' }).click();
  await page.getByLabel('Choose a backup file').setInputFiles({ name: 'archive.json', mimeType: 'application/json', buffer: json });
  await page.evaluate(({ windowId, tabId }) => {
    window.previewPrompts = [];
    const native = window.confirm;
    window.confirm = (message) => {
      window.previewPrompts.push(message);
      if (window.previewPrompts.length === 1) {
        void chrome.runtime.sendMessage({ type: 'save', windowId, tabId });
        return true;
      }
      window.confirm = native;
      return true;
    };
  }, { windowId: initialPinned.windowId, tabId: (await locateTab(keep.url())).id });
  await page.getByRole('button', { name: 'Import file' }).click();
  await expect(page.locator('#status')).toHaveText('Imported 3 tabs in 2 groups. Added 0 unique checkpoints from the file.');
  const prompts = await page.evaluate(() => window.previewPrompts);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Replace 3 tabs in 2 groups/u);
  assert.match(prompts[1], /Replace 4 tabs in 3 groups/u);
  await expect(page.locator('#summary')).toHaveText('3 tabs in 2 groups');
  await expect(page.getByRole('heading', { name: 'Field research' })).toBeVisible();

  const pending = await addTab(origin + '/pending-base');
  const pendingId = (await locateTab(pending.url())).id;
  await worker.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: pendingId, url: origin + '/blocked' });
  await expect.poll(async () => (await tabQuery()).find(({ id }) => id === pendingId)?.pendingUrl).toBe(origin + '/blocked');
  await popup.getByRole('button', { name: 'Save this tab' }).evaluate((button) => button.click());
  await expect(popup.locator('#status')).toHaveText('Saved 1 tab. Your tabs are still open.');
  const committed = await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key].groups[0].tabs[0].url, STORAGE_KEY);
  assert.equal(committed, origin + '/pending-base');
  await popup.getByRole('button', { name: 'Close these tabs' }).click();
  await expect(popup.locator('#status')).toContainText('1 tab kept open (1 loading or navigating).');
  assert.equal(pending.isClosed(), false);
  blocked.end('<title>Committed destination</title>');
  await pending.waitForURL(origin + '/blocked');

  const fileURL = pathToFileURL(path.join(root, 'site/privacy.html')).href;
  const fileTab = await addTab(fileURL);
  await fileTab.bringToFront();
  const saveThisTab = popup.getByRole('button', { name: 'Save this tab' });
  await saveThisTab.evaluate((button) => button.click());
  await expect(popup.locator('#status')).toHaveText('There are no eligible tabs to save.');
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('checkbox', { name: /Allow local file tabs/ }).check();
  await fileTab.bringToFront();
  await saveThisTab.evaluate((button) => button.click());
  await expect(popup.locator('#status')).toHaveText('Saved 1 tab. Your tabs are still open.');
  assert.equal(fileTab.isClosed(), false);
  await page.getByRole('link', { name: 'Saved tabs', exact: true }).click();
  await page.getByRole('button', { name: /Open file Privacy policy/u }).click();
  await expect(page.locator('#status')).toHaveText('Opened 1 tab.');
  await expect.poll(async () => (await tabQuery()).filter((tab) => tab.url === fileURL).length).toBe(2);

  const source = await locateTab(keep.url());
  const ready = await page.evaluate(async (tab) => (await chrome.runtime.sendMessage({
    type: 'save', windowId: tab.windowId, tabId: tab.id, offerClose: true,
  })).result, source);
  assert.equal(ready.saved, 1);
  const protocol = await context.newCDPSession(page);
  let stopped = false;
  protocol.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    stopped ||= versions.some(({ scriptURL, runningStatus }) => scriptURL === worker.url() && runningStatus === 'stopped');
  });
  await protocol.send('ServiceWorker.enable');
  await protocol.send('ServiceWorker.stopAllWorkers');
  await expect.poll(() => stopped).toBe(true);
  await protocol.detach();
  const expired = await page.evaluate(async ({ windowId, token }) =>
    (await chrome.runtime.sendMessage({ type: 'close-saved', windowId, token })).error,
  { windowId: source.windowId, token: ready.closeToken });
  assert.match(expired, /expired/u);
  assert.equal(keep.isClosed(), false);
  const persisted = await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key].groups[0].tabs[0].url, STORAGE_KEY);
  assert.equal(persisted, keep.url());

  const dense = commit({ ...emptyLibrary(), groups: [makeGroup(
    Array.from({ length: 105 }, (_, index) => makeTab(`${origin}/dense/${index}`, `Dense tab ${index}`)),
  )] }, 'saved');
  await worker.evaluate(({ key, state }) => chrome.storage.local.set({ [key]: state }), { key: STORAGE_KEY, state: dense });
  await page.goto(base + '/saved.html');
  await expect(page.locator('.tab-row')).toHaveCount(100);
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.locator('.tab-row')).toHaveCount(5);
  await expect(page.getByText('Dense tab 104', { exact: true })).toBeVisible();
  page.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /next 20 web tabs.*105 web tabs remaining/u);
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Restore all' }).click();
  await expect(page.locator('#status')).toHaveText('Opened 0 of 105 tabs. The other tabs are still saved.');
  assert.ok(!(await tabQuery()).some(({ url }) => url?.includes('/dense/')));

  const setLibrary = (state) => worker.evaluate(({ key, state }) => chrome.storage.local.set({ [key]: state }),
    { key: STORAGE_KEY, state });
  const getLibrary = () => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], STORAGE_KEY);
  const uploadJson = async (view, state) => {
    await view.getByRole('button', { name: 'Import or export' }).click();
    await view.getByLabel('Choose a backup file').setInputFiles({
      name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(exportJson(state)),
    });
    return view.getByRole('button', { name: 'Import file' });
  };

  await t.test('T14 stale rename, deletes and restore cannot act on reused IDs across two views', async () => {
    const oldGroup = makeGroup([
      makeTab(origin + '/stale/original', 'Original first'), makeTab(origin + '/stale/second', 'Original second'),
    ], 1, 'Original group');
    const old = commit({ ...emptyLibrary(), groups: [oldGroup] }, 'saved');
    const latest = {
      ...oldGroup, name: 'Replacement group',
      tabs: oldGroup.tabs.map((tab, i) => ({ ...tab, url: origin + '/replacement/' + i, title: `Replacement ${i}` })),
    };
    await setLibrary(old);
    await page.goto(base + '/saved.html');
    await expect(page.getByText('Original first', { exact: true })).toBeVisible();
    const other = await addTab(base + '/saved.html');
    try {
      await page.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        const getCurrent = chrome.windows.getCurrent.bind(chrome.windows);
        const state = { results: [], windowRequested: false };
        const reads = new Promise((resolve) => { state.releaseReads = resolve; });
        const windows = new Promise((resolve) => { state.releaseWindow = resolve; });
        window.staleTest = state;
        chrome.runtime.sendMessage = async (message) => {
          if (message.type === 'read') await reads;
          const response = await send(message);
          if (['rename', 'delete', 'open-tabs'].includes(message.type)) state.results.push(response.result);
          return response;
        };
        chrome.windows.getCurrent = async () => {
          state.windowRequested = true;
          await windows;
          return getCurrent();
        };
      });
      await page.getByRole('button', { name: 'Rename' }).click();
      await page.getByLabel('Group name').fill('Stale rename');
      const button = await uploadJson(other, { ...emptyLibrary(), groups: [latest] });
      other.once('dialog', (dialog) => dialog.accept());
      await button.click();
      await expect(other.getByRole('heading', { name: 'Replacement group' })).toBeVisible();

      await page.getByRole('button', { name: 'Save name' }).click();
      await page.getByRole('button', { name: 'Delete group Original group' }).click();
      await page.getByRole('button', { name: 'Delete tab Original first' }).click();
      await page.getByRole('button', { name: 'Restore tab Original first' }).click();
      await page.waitForFunction(() => window.staleTest.results.length === 3 && window.staleTest.windowRequested);
      assert.deepEqual((await getLibrary()).groups, [latest]);
      await page.evaluate(() => window.staleTest.releaseReads());
      await expect(page.getByRole('heading', { name: 'Replacement group' })).toBeVisible();
      await page.evaluate(() => window.staleTest.releaseWindow());
      await page.waitForFunction(() => window.staleTest.results.length === 4);
      assert.deepEqual(await page.evaluate(() => window.staleTest.results), Array(4).fill({ stale: true }));
      await expect(page.locator('#status')).toHaveText('The library changed. Review the current saved tabs and try again.');
      assert.deepEqual((await getLibrary()).groups, [latest]);
      assert.equal((await getLibrary()).undo, null);
      assert.ok(!(await tabQuery()).some(({ url }) => url?.includes('/replacement/')));

      await page.getByRole('button', { name: 'Restore tab Replacement 0' }).click();
      await expect.poll(() => locateTab(latest.tabs[0].url)).toBeTruthy();
      const restoredPage = context.pages().find((entry) => entry.url() === latest.tabs[0].url);
      await restoredPage?.close();
      await page.getByRole('button', { name: 'Rename' }).click();
      await page.getByLabel('Group name').fill('Current rename');
      await page.getByRole('button', { name: 'Save name' }).click();
      await expect(page.getByRole('heading', { name: 'Current rename' })).toBeVisible();
      await page.getByRole('button', { name: 'Delete tab Replacement 0' }).click();
      await expect(page.locator('.tab-row')).toHaveCount(1);
      await page.getByRole('button', { name: 'Delete group Current rename' }).click();
      await expect(page.locator('#summary')).toHaveText('0 tabs in 0 groups');
    } finally {
      await other.close();
    }
  });

  await t.test('T13 JSON confirmation and completion disclose omitted checkpoints and Cancel leaves data intact', async () => {
    const local = commit({ ...emptyLibrary(), groups: [makeGroup([makeTab(origin + '/local', 'Local tabs')])] }, 'saved');
    const occupied = Array.from({ length: 55 }, (_, i) => ({
      ...local.snapshots[0], id: `occupied-${i}`, groups: [makeGroup([makeTab(origin + '/occupied/' + i, 'Occupied')])],
    }));
    const before = { ...local, importedSnapshots: occupied };
    await setLibrary(before);
    await page.goto(base + '/saved.html');
    const incoming = commit({ ...emptyLibrary(), groups: [makeGroup([makeTab(origin + '/older', 'Older tabs')])] }, 'saved');
    const button = await uploadJson(page, { ...incoming, groups: [makeGroup([makeTab(origin + '/incoming', 'Incoming tabs')])] });
    let confirmation;
    page.once('dialog', async (dialog) => { confirmation = dialog.message(); await dialog.dismiss(); });
    await button.click();
    await expect(button).toBeEnabled();
    assert.match(confirmation, /1 unique checkpoint from the file will be omitted.*Keep the source JSON/u);
    assert.deepEqual(await getLibrary(), before);
    page.once('dialog', (dialog) => dialog.accept());
    await button.click();
    await expect(page.locator('#status')).toContainText('Omitted 1 unique checkpoint from the file because of storage limits. Keep the source JSON');
    assert.deepEqual((await getLibrary()).previous.groups, local.groups);
    assert.deepEqual((await getLibrary()).importedSnapshots, occupied);
  });

  await t.test('T18 extension worker rejects an adversarial text line and stays responsive', async () => {
    const before = await getLibrary();
    await page.getByRole('button', { name: 'Import or export' }).click();
    await page.locator('#import-text').fill('invalid text' + ' '.repeat(16 * 1024) + 'x');
    await page.getByRole('button', { name: 'Import text' }).click();
    // Poll the worker without Playwright's default assertion delay to check queue release.
    const started = Date.now();
    const reply = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'read' }));
    await expect(page.locator('#transfer-status')).toHaveText('No supported tab URLs were found in this text.');
    assert.ok(Date.now() - started < 2500);
    assert.deepEqual(reply.result.groups, before.groups);
    assert.deepEqual(await getLibrary(), before);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
  });

  const unknown = { schemaVersion: 90, groups: ['preserve me'] };
  await worker.evaluate(({ key, state }) => chrome.storage.local.set({ [key]: state }), { key: STORAGE_KEY, state: unknown });
  await page.goto(base + '/saved.html');
  await expect(page.getByRole('heading', { name: 'Recover your library' })).toBeVisible();
  const raw = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download raw stored data' }).click();
  assert.deepEqual(JSON.parse(await readFile(await (await raw).path())), unknown);
  await page.getByRole('button', { name: 'Import JSON for recovery' }).click();
  await expect(page.getByRole('button', { name: 'Export JSON' })).toBeHidden();
  const upload = page.getByLabel('Choose a backup file');
  const importButton = page.getByRole('button', { name: 'Import file' });
  await upload.setInputFiles({ name: 'too-large.json', mimeType: 'application/json', buffer: Buffer.alloc(MAX_IMPORT_BYTES + 1, 32) });
  await importButton.click();
  await expect(page.locator('#transfer-status')).toHaveText('Choose or paste a backup of 8 MiB or less.');
  await upload.setInputFiles({ name: 'archive.json', mimeType: 'application/json', buffer: json });
  page.once('dialog', (dialog) => dialog.dismiss());
  await importButton.click();
  await expect(importButton).toBeEnabled();
  assert.deepEqual(await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], STORAGE_KEY), unknown);
  page.once('dialog', async (dialog) => {
    assert.match(dialog.message(), /unreadable library.*3 tabs in 2 groups/u);
    await dialog.accept();
  });
  await importButton.click();
  await expect(page.locator('#summary')).toHaveText('3 tabs in 2 groups');
  assert.deepEqual(await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key].data, RAW_KEY), unknown);

  await page.getByRole('button', { name: 'Import or export' }).click();
  const oversized = 'é'.repeat(MAX_IMPORT_BYTES / 2) + 'a';
  // Set the textarea as a paste would, without sending keystrokes to the host desktop.
  await page.locator('#import-text').evaluate((input, value) => { input.value = value; }, oversized);
  await page.getByRole('button', { name: 'Import text' }).click();
  await expect(page.locator('#transfer-status')).toHaveText('Choose or paste a backup of 8 MiB or less.');
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('button', { name: 'Import or export' }).click();
  const portable = path.join(scratch, 'portable.json');
  const exportPending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  await (await exportPending).saveAs(portable);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  assert.deepEqual(errors, []);
  const uninstalled = worker.waitForEvent('close', { timeout: 10_000 });
  await worker.evaluate(() => {
    setTimeout(() => chrome.management.uninstallSelf({ showConfirmDialog: false }), 25);
  });
  await uninstalled;
  assert.equal(JSON.parse(await readFile(portable)).groups.length, 2);
  await context.close();
  context = await launch(path.join(scratch, 'clean-profile'));
  const [installed] = context.serviceWorkers();
  const freshWorker = installed ?? await context.waitForEvent('serviceworker');
  const reinstall = await addTab(`chrome-extension://${new URL(freshWorker.url()).hostname}/saved.html`);
  await expect(reinstall.locator('#summary')).toHaveText('0 tabs in 0 groups');
  await reinstall.getByRole('button', { name: 'Import or export' }).click();
  await reinstall.getByLabel('Choose a backup file').setInputFiles(portable);
  reinstall.once('dialog', (dialog) => dialog.accept());
  await reinstall.getByRole('button', { name: 'Import file' }).click();
  await expect(reinstall.locator('#summary')).toHaveText('3 tabs in 2 groups');
});
