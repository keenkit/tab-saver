import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';

const source = new URL('../extension/', import.meta.url);
const destination = new URL('../firefox/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', source), 'utf8'));

delete manifest.minimum_chrome_version;
manifest.background = { scripts: ['background.js'], type: 'module' };
manifest.browser_specific_settings = {
  gecko: {
    id: 'tabsaver@keenkit.app',
    strict_min_version: '142.0',
    data_collection_permissions: { required: ['none'] },
  },
};

await mkdir(destination, { recursive: true });
await cp(source, destination, {
  recursive: true,
  filter: (entry) => !entry.endsWith('/manifest.json'),
});
await writeFile(new URL('manifest.json', destination), JSON.stringify(manifest, null, 2) + '\n');
