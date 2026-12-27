// Shared data contracts for the extension host and the browser webview.
// This file must not import runtime modules. The webview compiles it as a script.
export type Badge = 'A' | 'R' | 'M' | 'D' | 'U';

export interface TreeRow {
  id: string;
  name: string;
  added?: number;
  removed: number;
  skipped?: number;
  badge?: Badge;
  icons?: (string | undefined)[];
  children?: TreeRow[];
  threads?: number;
}

export type TreeAction = { type: 'ready' } | {
  type: 'open'; root: string; id: string; singleFile: boolean; base?: string; tip?: string;
};
