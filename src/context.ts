import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Target, replace, watchSnapshot } from './store.ts';

interface AgentContext {
  title: string;
  description: string;
  base: string | null;
  tip?: string;
  published: string;
}

export interface PullRequest {
  title: string;
  description: string;
  author: string;
  url: string;
  number: number;
  head: string;
  branch?: string;
}

export interface ReviewContext {
  manual: string;
  agent: AgentContext | null;
  github: PullRequest | null;
}

const files = ['notes.md', 'agent.snapshot', 'github.snapshot'];

async function read(dir: string, name: string) {
  const path = join(dir, name);
  try {
    if (await realpath(path) !== path) throw Error('Unsafe context path.');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function checkText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim();
}

function agentNote(input: Record<string, unknown>, target: Target | null): AgentContext {
  const { base, tip, title, description } = input;
  if (Object.keys(input).some(key => !['base', 'tip', 'title', 'description'].includes(key))) throw Error('Unexpected context field.');
  if (tip !== target?.tip || (target && base !== target.base)) throw Error('Review target changed. Check review_target.');
  if (base !== null && (typeof base !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))) throw Error('Expected a full base commit ID or null.');
  if (!checkText(title, 200) || !checkText(description, 12000)) throw Error('Provide a title and Markdown description.');
  return { base, tip: target?.tip, title, description, published: new Date().toISOString() };
}

export function createContextStore(dir: string, target: Target | null, write: typeof replace, watch: typeof watchSnapshot) {
  async function prepare() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await realpath(dir) !== dir) throw Error('Unsafe review directory.');
  }

  async function loadContext(): Promise<ReviewContext> {
    if (target?.kind === 'github') {
      const github = await read(dir, 'github.snapshot');
      if (!github) throw Error('PR description unavailable. Select the PR again.');
      return { manual: '', agent: null, github: JSON.parse(github) };
    }
    const [manual, agent] = await Promise.all([read(dir, 'notes.md'), read(dir, 'agent.snapshot')]);
    return { manual, agent: agent ? JSON.parse(agent) : null, github: null };
  }

  function requireLocal() {
    if (target?.kind === 'github') throw Error('GitHub PR context is read-only. Use a review comment instead.');
  }

  async function editNotes() {
    requireLocal();
    await prepare();
    const path = join(dir, 'notes.md');
    try {
      await writeFile(path, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await realpath(path) !== path) throw Error('Unsafe notes path.');
    }
    return path;
  }

  async function saveContext(input: Record<string, unknown>) {
    requireLocal();
    const note = agentNote(input, target);
    await prepare();
    await write(dir, 'agent.snapshot', note);
    return note;
  }

  async function savePullRequest(pr: PullRequest) {
    if (target?.kind !== 'github' || pr.head !== target.tip) throw Error('PR head changed. Select the PR again.');
    await prepare();
    await write(dir, 'github.snapshot', pr);
  }

  function onContextChange(notify: (value: ReviewContext) => void, report: (error: unknown) => void) {
    return watch(dir, files, loadContext, notify, report);
  }

  return { loadContext, editNotes, saveContext, savePullRequest, onContextChange };
}
