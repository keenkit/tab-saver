import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const chromium = new URL('../../extension/', import.meta.url);
const firefox = new URL('../../firefox/', import.meta.url);
const read = async (filename, root) => JSON.parse(await readFile(new URL(filename, root), 'utf8'));

test('release manifests use the same narrow permissions and platform-specific MV3 entry points', async () => {
  const common = await read('manifest.json', chromium);
  const gecko = await read('manifest.json', firefox);
  for (const manifest of [common, gecko]) {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.name, 'KeenKit Tab Saver');
    assert.ok(manifest.short_name.length <= 12);
    assert.deepEqual(manifest.permissions, ['tabs', 'storage', 'unlimitedStorage']);
    for (const key of ['host_permissions', 'optional_host_permissions', 'optional_permissions', 'content_scripts']) {
      assert.equal(manifest[key], undefined, key);
    }
    assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/u);
    assert.ok(manifest.commands['save-all'].suggested_key.default);
  }
  assert.deepEqual(common.background, { service_worker: 'background.js', type: 'module' });
  assert.deepEqual(gecko.background, { scripts: ['background.js'], type: 'module' });
  assert.equal(gecko.browser_specific_settings.gecko.id, 'tabsaver@keenkit.app');
  assert.deepEqual(gecko.browser_specific_settings.gecko.data_collection_permissions.required, ['none']);
});

test('the Firefox build shares the complete Chromium payload apart from the manifest', async () => {
  const names = (await readdir(chromium, { recursive: true, withFileTypes: true }))
    .filter((item) => item.isFile() && item.name !== 'manifest.json')
    .map((item) => path.relative(fileURLToPath(chromium), path.join(item.parentPath, item.name)));
  for (const filename of names) {
    const [a, b] = await Promise.all([readFile(new URL(filename, chromium)), readFile(new URL(filename, firefox))]);
    assert.deepEqual(a, b, filename);
  }
  const geckoFiles = (await readdir(firefox, { recursive: true, withFileTypes: true })).filter((item) => item.isFile());
  assert.equal(geckoFiles.length, names.length + 1);
});

test('T6 public privacy and extension copy explain recovery and plaintext backups', async () => {
  const [privacy, page, popup] = await Promise.all([
    readFile(new URL('../../site/privacy.html', import.meta.url), 'utf8'),
    readFile(new URL('saved.html', chromium), 'utf8'),
    readFile(new URL('popup.html', chromium), 'utf8'),
  ]);
  assert.ok(privacy.includes('Your library, undo and automatic backups are stored in this browser profile. Uninstalling the extension removes them. Losing or damaging the profile can also remove them. Downloaded files stay where you save them.'));
  assert.ok(page.includes('These backups stay in this browser profile and rotate as you make changes. Export JSON to keep a separate copy.'));
  assert.ok(page.includes('Exports are plaintext. Anyone with the file can read the URLs and titles. JSON also includes your settings and backup history.'));
  assert.ok(popup.includes('Close these tabs'));
  assert.doesNotMatch(privacy + page + popup, /never lost|restore them anytime|keep tabs open after saving/iu);
});

test('T8 and T10 public manifests declare browser floors and default-deny CSP', async () => {
  const [chrome, gecko, { version }] = await Promise.all([
    read('manifest.json', chromium),
    read('manifest.json', firefox),
    read('package.json', new URL('../../', import.meta.url)),
  ]);
  assert.equal(chrome.minimum_chrome_version, '110');
  assert.equal(gecko.minimum_chrome_version, undefined);
  assert.equal(gecko.browser_specific_settings.gecko.strict_min_version, '142.0');
  for (const manifest of [chrome, gecko]) {
    assert.equal(manifest.version, version);
    assert.equal(manifest.description, 'Save and search tab groups, recover recent changes, and export a backup file.');
    assert.equal(manifest.content_security_policy.extension_pages,
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  }
});
