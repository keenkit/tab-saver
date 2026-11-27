# KeenKit Tab Saver

Save individual tabs or an entire window in Chrome, Microsoft Edge, and Firefox. Search and reopen saved groups, export a backup, or recover a previous library state from local snapshots.

KeenKit Tab Saver is for people who want to close a busy window and pick up the same set of pages later. A local library and backups give saved tabs a place to live without keeping an account or leaving the tabs open.

For availability, see https://keenkit.app/tab-saver/.

## Permissions

| Permission | Why it is used |
| --- | --- |
| `tabs` | Reads tab URLs and titles for saving and manages tabs when you save or reopen them. |
| `storage` | Keeps saved groups, settings, undo data, and backups on this device. |
| `unlimitedStorage` | Gives larger libraries and backup histories room beyond the default extension storage quota. |

## Privacy

Saved URLs, titles, groups, settings, and backup snapshots stay in local extension storage. There is no account, sync, or analytics. Your exported backups contain saved URLs and titles. [Privacy policy](https://keenkit.app/tab-saver/privacy)

## Build and test

The checked-in extension files are ready to load. In Chrome or Edge, open the browser’s extensions page, enable developer mode, choose **Load unpacked**, and select `extension/`.

In Firefox, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `firefox/manifest.json`.

Pack with Python 3.11 or later. The ZIP is written to `dist/`.

```sh
python3 scripts/pack.py extension
```

Move the Chromium ZIP before packing Firefox. Both builds use the same output name for a given version.

```sh
mv "dist/tab-saver-<version>.zip" "dist/tab-saver-chromium-<version>.zip"
python3 scripts/pack.py firefox
mv "dist/tab-saver-<version>.zip" "dist/tab-saver-firefox-<version>.zip"
```

Substitute the version from the corresponding manifest in each filename.

For changes shared by Chromium and Firefox, run `npm run build:firefox` to regenerate `firefox/` from `extension/`.

Run the unit tests with Node.js 24. They require no npm dependencies.

```sh
npm run test:unit
```

For the headless Chromium end-to-end tests, install the development dependency and browser once. Run the suite with `DISPLAY` unset.

```sh
npm install
npx playwright install chromium
npm run test:e2e
```

After packing and renaming the Firefox ZIP as shown above, run the headless Firefox smoke test with `python3 tests/e2e/firefox_smoke.py`. Set `FIREFOX_BIN` if Firefox is installed somewhere other than `/usr/bin/firefox`.

## Verify a store package

Check out the source for the version shown in your installed extension. Give the verifier a downloaded store package or a locally built ZIP.

```sh
python3 scripts/verify_package.py /path/to/package.crx extension
```

For Firefox, run `python3 scripts/verify_package.py /path/to/package.xpi firefox`.

The script reads ZIP, CRX2, CRX3, and XPI payloads. It compares the SHA-256 of every extension file and reports missing, extra, and changed files. It lists any recognized store-generated signing metadata it skips. Package signature validation is a separate check performed by the browser.

## License and security

[MIT License](LICENSE). Report security issues privately to support@keenkit.app. See [Security](SECURITY.md).

Written and reviewed by AI agents (OpenAI Codex and Anthropic Claude); every release passes an adversarial review.
