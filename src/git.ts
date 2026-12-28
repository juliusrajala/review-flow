import type { Event, Uri } from 'vscode';

// The built-in Git extension exposes these members through getAPI(1).
export interface Ref {
  name?: string;
  commit?: string;
  type: number;
}

export interface Change {
  uri: Uri;
  originalUri?: Uri;
  status: number;
}

export interface Repository {
  rootUri: Uri;
  state: {
    HEAD?: Ref;
    remotes: { name: string; fetchUrl?: string }[];
    indexChanges: Change[];
    untrackedChanges: Change[];
    workingTreeChanges: Change[];
    onDidChange: Event<void>;
  };
  status(): Promise<void>;
  diffBetweenWithStats2(range: string): Promise<(Change & { insertions: number; deletions: number })[]>;
  getRefs(query: { pattern: string[]; sort: 'committerdate'; count: number }): Promise<Ref[]>;
  getCommit(hash: string): Promise<{ hash: string; message: string }>;
  getMergeBase(from: string, to: string): Promise<string | undefined>;
}

export interface Git {
  repositories: Repository[];
  onDidOpenRepository: Event<Repository>;
  onDidCloseRepository: Event<Repository>;
  getRepository(uri: Uri): Repository | null;
  toGitUri(uri: Uri, ref: string): Uri;
}
