#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { storeFor } = require('./src/store');

async function main([command, id]) {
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

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
