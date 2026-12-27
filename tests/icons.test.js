const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { loadIcons, iconKeys } = require('../src/icons.ts');

const theme = {
  iconDefinitions: {
    root: { iconPath: 'icons/root.svg' }, open: { iconPath: 'icons/open.svg' },
    folder: { iconPath: 'icons/folder.svg' }, file: { iconPath: 'icons/file.svg' },
    ts: { iconPath: 'icons/ts.svg' }, missing: {},
    escape: { iconPath: '../outside.svg' }, text: { iconPath: 'icons/file.txt' }
  },
  rootFolder: 'root', rootFolderExpanded: 'open', folder: 'folder', folderExpanded: 'open',
  folderNames: {}, folderNamesExpanded: {}, fileNames: {}, fileExtensions: { ts: 'ts' }, file: 'file'
};

test('icon theme loads safe local SVGs and caches webview URLs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-icons-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'icons'));
  await writeFile(join(dir, 'theme.json'), JSON.stringify(theme));
  await writeFile(join(dir, 'icons/root.svg'), '<svg/>');
  let extension = {
    extensionPath: dir,
    packageJSON: { contributes: { iconThemes: [{ id: 'cats', path: 'theme.json' }] } }
  };
  const media = { fsPath: join(dir, 'media') };
  let conversions = 0;
  const web = {
    options: { localResourceRoots: [media] },
    asWebviewUri(uri) { conversions++; return `web:${uri.fsPath}`; }
  };
  const vscode = {
    workspace: { getConfiguration: () => ({ get: () => 'cats' }) },
    extensions: { getExtension: () => extension },
    Uri: { file: fsPath => ({ fsPath }) }
  };
  const icons = await loadIcons(vscode, web, media);
  assert.equal(icons('repo', false, true)[0], `web:${join(dir, 'icons/root.svg')}`);
  assert.equal(icons('repo', false, true)[0], `web:${join(dir, 'icons/root.svg')}`);
  assert.equal(conversions, 2);
  assert.equal(icons('src', true, false)[0], `web:${join(dir, 'icons/folder.svg')}`);
  assert.equal(icons('a.ts', false, false)[0], `web:${join(dir, 'icons/ts.svg')}`);
  assert.deepEqual(icons('a.unknown', false, false), [`web:${join(dir, 'icons/file.svg')}`]);
  assert.deepEqual(iconKeys({ ...theme, file: 'missing' }, 'a.unmapped', false, false), ['missing']);
  assert.deepEqual(iconKeys({ ...theme, file: 'escape' }, 'a.unmapped', false, false), ['escape']);
  assert.deepEqual(iconKeys({ ...theme, file: 'text' }, 'a.unmapped', false, false), ['text']);
  assert.deepEqual(icons('a.unmapped', false, false), [`web:${join(dir, 'icons/file.svg')}`]);
  assert.deepEqual(web.options.localResourceRoots, [media, { fsPath: join(dir, 'icons') }]);

  extension = undefined;
  assert.equal(await loadIcons(vscode, web, media), undefined);
  extension = { extensionPath: dir, packageJSON: { contributes: { iconThemes: [] } } };
  assert.equal(await loadIcons(vscode, web, media), undefined);
});
