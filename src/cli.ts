#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { storeFor } from './store.ts';

async function main([command, id]: string[]) {
  if (command !== 'list' && !(command === 'show' && id)) {
    throw Error('Usage: node cli.js list | show <id>');
  }
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).replace(/\n$/, '');
  const store = await (await storeFor(root)).active();
  const records = (await store.list()).filter(record => !record.resolved);
  if (command === 'list') {
    console.log(JSON.stringify(records.map(({ context, ...summary }) => summary), null, 2));
    return;
  }
  const matches = records.filter(record => record.id.startsWith(id));
  if (matches.length !== 1) throw Error('Use a unique open review ID or prefix.');
  console.log(JSON.stringify(matches[0], null, 2));
}

export { main };
