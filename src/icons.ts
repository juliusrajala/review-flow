import { readFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Uri, Webview } from 'vscode';

interface Theme {
  iconDefinitions: Record<string, { iconPath?: string }>;
  rootFolder: string;
  rootFolderExpanded: string;
  folder: string;
  folderExpanded: string;
  folderNames: Record<string, string>;
  folderNamesExpanded: Record<string, string>;
  fileNames: Record<string, string>;
  fileExtensions: Record<string, string>;
  file: string;
}

export type Icons = (name: string, folder: boolean, root: boolean) => (string | undefined)[];

async function loadIcons(vscode: typeof import('vscode'), web: Webview, media: Uri): Promise<Icons | undefined> {
  const id = vscode.workspace.getConfiguration('workbench').get('iconTheme');
  const extension = vscode.extensions.getExtension('Catppuccin.catppuccin-vsc-icons');
  if (!extension) return;
  const themes: { id: string; path: string }[] = extension.packageJSON.contributes.iconThemes;
  const theme = themes.find(item => item.id === id);
  if (!theme) return;
  const path = resolve(extension.extensionPath, theme.path);
  const data: Theme = JSON.parse(await readFile(path, 'utf8'));
  const root = resolve(dirname(path), 'icons');
  web.options = { enableScripts: true, localResourceRoots: [...(web.options.localResourceRoots ?? [media]), vscode.Uri.file(root)] };
  const cache = new Map<string, string>();
  function url(key: string) {
    const cached = cache.get(key);
    if (cached) return cached;
    const icon = data.iconDefinitions[key]?.iconPath;
    if (!icon) return;
    const file = resolve(dirname(path), icon);
    if (!file.startsWith(root + sep) || !file.endsWith('.svg')) return;
    const url = web.asWebviewUri(vscode.Uri.file(file)).toString();
    cache.set(key, url);
    return url;
  }
  return (name, folder, root) => iconKeys(data, name, folder, root).map(url);
}

function iconKeys(theme: Theme, name: string, folder: boolean, root: boolean) {
  const lower = name.toLowerCase();
  if (root) return [theme.rootFolder, theme.rootFolderExpanded];
  if (folder) return [theme.folderNames[lower] ?? theme.folder, theme.folderNamesExpanded[lower] ?? theme.folderExpanded];
  const parts = lower.split('.');
  let key = theme.fileNames[lower];
  for (let i = 1; !key && i < parts.length; i++) key = theme.fileExtensions[parts.slice(i).join('.')];
  return [key ?? theme.file];
}

export { loadIcons, iconKeys };
