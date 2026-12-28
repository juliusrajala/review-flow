import type { ReviewContext, PullRequest } from './context.ts';

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// Render a small Markdown subset. Never load images or follow links from review text.
function markdown(text: string) {
  let code = false;
  const lines = escape(text).split(/\r?\n/).map(line => {
    if (line.startsWith('```')) {
      code = !code;
      return code ? '<pre>' : '</pre>';
    }
    if (code) return line;
    const inline = line.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    if (/^#{1,6} /.test(line)) return `<h4>${inline.replace(/^#+ /, '')}</h4>`;
    return `<div>${inline.replace(/^[-*] /, '• ') || '<br>'}</div>`;
  });
  return lines.join('\n') + (code ? '</pre>' : '');
}

function pull(pr: PullRequest, head: string | null) {
  const label = `#${escape(String(pr.number))} · ${escape(pr.title)}`;
  const link = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url) ? `<a href="${pr.url}">${label}</a>` : label;
  return `<h3>${link}</h3><small>GitHub · @${escape(pr.author)}</small>` +
    (pr.head !== head ? '<p>PR snapshot is for another revision.</p>' : '') + markdown(pr.description);
}

export function section(label: string, value: ReviewContext | undefined, head: string | null, stale: boolean, commit = '') {
  const title = `<h2>${escape(label)}</h2>`;
  if (!value) return title + 'Loading context…';
  const { manual, agent, github } = value;
  const blocks = [];
  if (github) blocks.push(pull(github, head));
  if (commit && !github) blocks.push('<h3>Tip commit</h3>' + markdown(commit));
  if (manual.trim()) blocks.push('<h3>Local notes</h3>' + markdown(manual));
  if (agent) {
    const status = stale ? 'Agent · Context may be stale' : 'Agent';
    blocks.push(`<h3>${escape(agent.title)}</h3><small>${status}</small>` + markdown(agent.description));
  }
  return title + (blocks.join('<hr>') || 'Edit local notes or ask an agent to publish context.');
}

export function page(sections: string[]) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
body {padding: 0 16px 12px; overflow-wrap: anywhere; line-height: 1.45}
h2, h3, h4 {font-size: 1em; margin: .8em 0 .25em}
h2, small {color: var(--vscode-descriptionForeground)}
small {display: block; margin-bottom: .6em}
hr {border: none; border-top: 1px solid var(--vscode-panel-border); margin: 1em 0}
pre, code {white-space: pre-wrap; background: var(--vscode-textCodeBlock-background)}
</style></head><body>${sections.join('<hr>') || 'Open a Git checkout to review changes.'}</body></html>`;
}
