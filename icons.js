const { readFile } = require('node:fs/promises');
const { dirname, resolve, sep } = require('node:path');

async function loadIcons(vscode, web, media) {
  const id = vscode.workspace.getConfiguration('workbench').get('iconTheme');
  const extension = vscode.extensions.getExtension('Catppuccin.catppuccin-vsc-icons');
  const theme = extension?.packageJSON.contributes.iconThemes.find(item => item.id === id);
  if (!theme) return;
  const path = resolve(extension.extensionPath, theme.path);
  const data = JSON.parse(await readFile(path, 'utf8'));
  const root = resolve(dirname(path), 'icons');
  web.options = { enableScripts: true, localResourceRoots: [media, vscode.Uri.file(root)] };
  const cache = new Map();
  function url(key) {
    const icon = data.iconDefinitions[key]?.iconPath;
    if (!icon) return;
    if (!cache.has(key)) {
      const file = resolve(dirname(path), icon);
      if (!file.startsWith(root + sep) || !file.endsWith('.svg')) return;
      cache.set(key, web.asWebviewUri(vscode.Uri.file(file)).toString());
    }
    return cache.get(key);
  }
  return (name, folder, root) => iconKeys(data, name, folder, root).map(url);
}

function iconKeys(theme, name, folder, root) {
  const lower = name.toLowerCase();
  if (root) return [theme.rootFolder, theme.rootFolderExpanded];
  if (folder) return [theme.folderNames[lower] ?? theme.folder, theme.folderNamesExpanded[lower] ?? theme.folderExpanded];
  const parts = lower.split('.');
  let key = theme.fileNames[lower];
  for (let i = 1; !key && i < parts.length; i++) key = theme.fileExtensions[parts.slice(i).join('.')];
  return [key ?? theme.file];
}

module.exports = { loadIcons, iconKeys };
