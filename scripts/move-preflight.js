#!/usr/bin/env node
'use strict';
// Offline Move preflight. Prints ONLY codes and JSON field paths, never values.
//   node scripts/move-preflight.js <generation-import.json> [--window-codex-home <dir>] [--home <dir>]
//   node scripts/move-preflight.js --from-vscode-state <state.json> [--home <dir>]
// state.json: { workspaceFolder, workspace: {<workspaceState keys>}, global: {<globalState keys>},
//               settings?: {version:1,user,projects}, codexHome?, codexSessions?, profile? }
// Exit 0: the production engine would start on this state. Exit 1: refused.
// Exit 2: bad invocation or unreadable input.
const fs = require('fs'), path = require('path');
const preflight = require('../src/movePreflight');

function usage() { process.stdout.write(JSON.stringify({ ok: false, code: 'PREFLIGHT_USAGE' }) + '\n'); process.exit(2); }
async function main(argv) {
  const options = {}, positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (['--from-vscode-state', '--window-codex-home', '--home'].includes(arg)) { if (argv[i + 1] === undefined) usage(); options[arg.slice(2)] = argv[++i]; }
    else if (arg.startsWith('--')) usage(); else positional.push(arg);
  }
  const input = options['from-vscode-state'] || positional[0];
  if (!input || positional.length > (options['from-vscode-state'] ? 0 : 1)) usage();
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(path.resolve(input), 'utf8')); }
  catch (_) { process.stdout.write(JSON.stringify({ ok: false, code: 'PREFLIGHT_INPUT_UNREADABLE' }) + '\n'); process.exit(2); }
  let selected;
  try { selected = options['from-vscode-state'] ? await preflight.sourcesFromVSCodeState(parsed) : preflight.sourcesFromImport(parsed); }
  catch (e) {
    if (e.diagnostics) { process.stdout.write(JSON.stringify({ ok: false, phase: e.diagnostics.phase, code: e.diagnostics.code, paths: e.diagnostics.paths }) + '\n'); process.exit(1); }
    process.stdout.write(JSON.stringify({ ok: false, phase: 'input', code: /^[A-Z][A-Z0-9_]{0,79}$/.test(e.code || '') ? e.code : 'PREFLIGHT_INPUT_INVALID' }) + '\n'); process.exit(2);
  }
  const result = await preflight.rehearse({ ...selected, ...(options.home ? { home: path.resolve(options.home) } : {}),
    ...(options['window-codex-home'] ? { windowCodexHome: path.resolve(options['window-codex-home']) } : {}) });
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(result.ok ? 0 : 1);
}
main(process.argv.slice(2)).catch((e) => { process.stdout.write(JSON.stringify({ ok: false, code: e.code || 'PREFLIGHT_UNEXPECTED' }) + '\n'); process.exit(1); });
