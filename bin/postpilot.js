#!/usr/bin/env node
// Hide only the node:sqlite "experimental" notice; every other warning still prints.
const emit = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const msg = typeof warning === 'string' ? warning : warning?.message;
  if (/SQLite is an experimental feature/i.test(msg || '')) return;
  return emit.call(process, warning, ...args);
};

const { main } = await import('../src/cli.js');
process.exitCode = await main(process.argv.slice(2));
