'use strict';
// R52: fixes for the R51 review. Each case fails on the R51 worktree code.
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { productionFixture } = require('./helpers/production-cutover');
const { DOMAIN } = require('../src/engineState');
const repo = path.resolve(__dirname, '..');

async function caseOf(name, fn) {
  try { await fn(); check(name, true); } catch (error) { checkEqual(name, error.stack || error.message, 'PASS'); }
}
const errorCode = async (fn) => { try { await fn(); return 'NO_ERROR'; } catch (e) { return e.code || e.message; } };
const legacyCodex = (cwd, threadId = 'thread-r52') => ({ id: 'cx-' + threadId, cwd, provider: 'codex', threadId,
  customTitle: null, autoLabel: null, ticket: null, claudeSessionId: null, prUrl: null, prPane: null, prPinned: false,
  totalCost: 0, usage: {}, turnLog: [], startedAt: 1, finishedAt: 2, turns: 1, errors: 0, interrupts: 0, compactions: 0,
  status: 'idle', unread: false, queue: [] });
function withCodex(slot, instances) {
  Object.defineProperty(slot.engine.codex, 'list', { configurable: true, get: () => instances });
}
const noCodex = { resolveAll: async () => ({ tools: Object.fromEntries(['claude', 'codex', 'node', 'gh'].map((s) => [s, s === 'codex'
  ? { path: null, status: 'missing', source: 'missing' } : { path: '/fixture/' + s, status: 'resolved', source: 'configured' }])),
  childEnv: { PATH: '/usr/bin:/bin' } }) };
const noLogin = async () => ({ path: '/usr/bin:/bin', tools: {}, available: false });
function tempDir(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
function preflightDump(dir, { user = {}, codexHome } = {}) {
  const home = path.join(dir, 'home'), project = path.join(home, 'project');
  for (const p of [project, path.join(home, '.codex-work'), path.join(home, '.codex')]) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  const claude = { id: 'session-1', cwd: project, claudeSessionId: 'c1', totalCost: 0, turns: 0, errors: 0, interrupts: 0, queue: [] };
  const dump = { workspaceFolder: project, workspace: { 'nikui.sessions.v1': [claude] }, global: {},
    settings: { user: { 'remote.port': 0, ...user }, projects: [{ root: project }] }, codexHome: codexHome || path.join(home, '.codex-work'),
    codexSessions: [legacyCodex(project)] };
  const file = path.join(dir, 'dump.json'); fs.writeFileSync(file, JSON.stringify(dump), { mode: 0o600 });
  return { home, project, file, dump };
}
const runPreflight = (dir, home, file) => spawnSync(process.execPath, [path.join(repo, 'scripts/move-preflight.js'), '--from-vscode-state', file, '--home', home],
  { encoding: 'utf8', timeout: 120000, env: { PATH: '/usr/bin:/bin', HOME: home, NIKUI_KEEPER_DIR: path.join(dir, 'k') } });

module.exports = async () => {
  suite('R52 1: a missing codex tool never unbinds Codex chats');
  await caseOf('the engine starts with Codex chats bound when the codex tool is missing (not runnable, still owned)', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0], codexHome = fs.realpathSync(path.join(f.home, '.codex-work'));
      withCodex(slot, [legacyCodex(slot.project)]); slot.codexAccount = { version: 1, home: codexHome };
      const coordinator = f.coordinator({ toolResolver: noCodex }), review = await coordinator.review();
      const checked = await coordinator.checkMove(review);
      assert.equal(checked.ok, true);
      assert.deepEqual(checked.warnings, [{ code: 'CODEX_TOOL_MISSING', paths: ['tools.codex'] }]);
      await coordinator.move(review);
      const runtime = await f.start({ resolver: noCodex });
      assert.equal(runtime.engine.account.home, codexHome);
      assert.equal(runtime.authority.snapshot().values[DOMAIN].instances.find((i) => i.id === 'cx-thread-r52')?.account, codexHome);
      assert.equal(runtime.engine.codex.unavailableReason, 'TOOL_MISSING: codex');
    } finally { await f.cleanup(); }
  });
  await caseOf('checkCodexTool uses the production resolver and honours codexPath', async () => {
    const { checkCodexTool } = require('../src/engineStartupCheck');
    const dir = tempDir('r52-tool-');
    try {
      const state = { instances: [legacyCodex(dir)], sources: [{ id: 's', settings: { version: 1, user: { codexPath: path.join(dir, 'missing-codex') }, projects: [] } }] };
      const resolver = require('../src/productionComposition').productionToolResolver({ home: dir,
        settings: require('../src/daemonConfig').createDaemonConfig({ ...state.sources[0].settings }), lookup: noLogin });
      assert.deepEqual(await checkCodexTool(state, { home: dir, selectedSource: 's', resolver }), [{ code: 'CODEX_TOOL_MISSING', paths: ['settings.user.codexPath'] }]);
      assert.deepEqual(await checkCodexTool({ ...state, instances: [] }, { home: dir, selectedSource: 's', resolver }), []);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await caseOf('the offline rehearsal resolves codex for real and still starts with a missing tool', async () => {
    const dir = tempDir('r52-pf-');
    try {
      const { home, file } = preflightDump(dir, { user: { codexPath: path.join(dir, 'no-such-codex') } });
      const out = runPreflight(dir, home, file);
      assert.equal(out.status, 0, out.stdout + out.stderr);
      const line = JSON.parse(out.stdout.trim().split('\n').pop());
      assert.equal(line.ok, true); assert.deepEqual(line.warnings, ['CODEX_TOOL_MISSING']);
      assert(!(out.stdout + out.stderr).includes(dir), 'printed a value');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await caseOf('a #!/usr/bin/env node codex runs under the launchd PATH with the engine node first', async () => {
    const dir = tempDir('r52-env-');
    try {
      const engine = path.join(dir, 'engine'), bin = path.join(dir, 'bin'), home = path.join(dir, 'home');
      for (const p of [engine, bin, home]) fs.mkdirSync(p, { mode: 0o700 });
      // The engine's bundled node, standing in as a recognisable program.
      fs.writeFileSync(path.join(engine, 'node'), '#!/bin/sh\necho ENGINE_NODE "$1"\n', { mode: 0o700 });
      fs.writeFileSync(path.join(bin, 'codex'), '#!/usr/bin/env node\nconsole.log("never")\n', { mode: 0o700 });
      const resolver = require('../src/productionComposition').productionToolResolver({ home, node: path.join(engine, 'node'),
        settings: { get: (key, fallback) => key === 'codexPath' ? path.join(bin, 'codex') : fallback }, lookup: noLogin });
      const resolved = await resolver.resolveAll();
      assert.equal(resolved.tools.codex.path, path.join(bin, 'codex'));
      const ran = spawnSync(resolved.tools.codex.path, [], { encoding: 'utf8', env: { ...resolved.childEnv } });
      assert.equal(ran.status, 0, ran.stderr);
      assert.equal(ran.stdout.trim(), 'ENGINE_NODE ' + path.join(bin, 'codex'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  suite('R52 2: no return while the engine may still be starting');
  await caseOf('restore refuses while the engine root is held, records nothing, then returns once it is gone', async () => {
    const f = await productionFixture();
    try {
      const coordinator = f.coordinator();
      await coordinator.move(await coordinator.review());
      const { acquireRootLock } = require('../src/daemonLock'), { privateRoot } = require('../src/daemonPaths');
      const lease = await acquireRootLock(privateRoot(f.selection.root, { create: false }));
      let code;
      try { code = await errorCode(() => coordinator.restore()); } finally { lease.release(); }
      assert.equal(code, 'OWNER_UNAVAILABLE');
      const journal = JSON.parse(fs.readFileSync(path.join(f.selection.root, 'cutover-request.json'), 'utf8'));
      assert.notEqual(journal.stage, 'returning', 'started/released was recorded for a live engine');
      const owner = require('../src/engineOwner').createOwner({ root: journal.ownerRoot, profile: journal.profile, install: journal.install });
      const recovered = await owner.recover();
      assert(recovered.transition?.to === 'service' && recovered.transition.phase !== 'released', 'transition released on behalf of a live engine');
      assert.equal((await coordinator.restore()).stage, 'returned');
    } finally { await f.cleanup(); }
  });

  suite('R52 3: a return keeps recovery snapshots of preserved chats');
  await caseOf('mergedSnapshots keeps preserved entries only', async () => {
    const { mergedSnapshots } = require('../src/legacyExtensionSource');
    assert.deepEqual(mergedSnapshots([{ id: 'a', v: 0 }, { id: 'b' }, { id: 'c' }], [{ id: 'a', v: 1 }], ['b']), [{ id: 'a', v: 1 }, { id: 'b' }]);
    assert.deepEqual(mergedSnapshots(undefined, [{ id: 'a' }], ['b']), [{ id: 'a' }]);
  });
  await caseOf('the snapshots file is merged, not overwritten with only the payload', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0], { returnAdapters } = require('../src/legacyExtensionSource'), { atomicJson } = require('../src/engineOwner');
      const sessions = [{ id: 'kept-1', cwd: slot.project }, { id: 'kept-2', cwd: slot.project }];
      await slot.original.workspaceState.update('nikui.sessions.v1', sessions);
      const snapshotsFile = path.join(f.home, 'storage', 'r52.snapshots');
      atomicJson(snapshotsFile, { version: 1, sessions: [{ id: 'kept-2', cwd: slot.project, queue: [{ text: 'held' }] }, { id: 'gone', cwd: slot.project }] });
      const adapters = returnAdapters({ profile: f.profile, authorityFile: path.join(f.home, 'storage', 'r52.authority'), snapshotsFile }, slot.original, slot.vscode);
      const payload = { version: 1, workspace: require('../src/sourceWorkspace').identity(slot.vscode.workspace), instances: [sessions[0]], exportedSessionIDs: ['kept-1'], deletedSessionIDs: [],
        folders: { folders: [], assign: {}, byConversation: {} }, beforeWorkspace: {}, projects: [], sessions: [{ id: 'kept-1', cwd: slot.project }] };
      await adapters.importWorkspace(payload, { keepSettings: true });
      const saved = require('../src/daemonPaths').readPrivateJson(snapshotsFile);
      assert.deepEqual(saved.sessions.map((s) => s.id), ['kept-1', 'kept-2']);
      assert.deepEqual(saved.sessions[1].queue, [{ text: 'held' }]);
    } finally { await f.cleanup(); }
  });

  suite('R52 4: the rehearsal uses the engine Codex home for the account setting');
  await caseOf('codexAccount=personal rehearses against ~/.codex', async () => {
    const dir = tempDir('r52-personal-');
    try {
      const home = path.join(dir, 'home');
      const { file } = preflightDump(dir, { user: { codexAccount: 'personal' }, codexHome: path.join(home, '.codex') });
      const out = runPreflight(dir, home, file);
      assert.equal(out.status, 0, out.stdout + out.stderr);
      assert.equal(JSON.parse(out.stdout.trim().split('\n').pop()).ok, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  suite('R52 7: every import attempt runs the startup check');
  await caseOf('a repeated import of an existing record runs startupCheck again', async () => {
    const dir = tempDir('r52-import-');
    try {
      const { home, file } = preflightDump(dir);
      const { sourcesFromVSCodeState } = require('../src/movePreflight');
      const { sources, selectedSource, profile, install } = await sourcesFromVSCodeState(JSON.parse(fs.readFileSync(file, 'utf8')));
      void home;
      const root = path.join(dir, 'root'); require('../src/daemonPaths').privateRoot(root);
      const { createOwner } = require('../src/engineOwner'), { createParticipantGate } = require('../src/engineTransfer');
      const { buildSelectedTransfer, createSelectedImporter } = require('../src/engineImport');
      const owner = createOwner({ root: path.join(root, 'o'), profile, install }); await owner.initialize();
      const member = await owner.admit({ id: sources[0].id, build: require('../src/legacySource').SOURCE_BUILD, metaVersion: 1 });
      const transition = await owner.begin({ generation: owner.status().generation, to: 'service', target: 'com.nikui.engine',
        inventory: { complete: true, scope: owner.scope, ids: [member.id], otherScopes: [] } });
      const exported = [await createParticipantGate({ owner, member }).quiesce(transition.token, { closeAdmission() {}, cancel() {}, drain() {}, flush() {},
        detach() {}, releaseResources: () => ({ released: true, owned: [] }), exportState: () => sources[0].state })];
      const envelope = buildSelectedTransfer(transition, exported, { selectedSource });
      await owner.exported(transition.token, envelope.hash);
      const values = new Map(), adapter = { service: 'com.nikui.engine.test.' + require('crypto').randomBytes(16).toString('hex'), backend: 'login-file-keychain',
        read: (k) => values.has(k) ? Buffer.from(values.get(k)) : null, add(k, v) { values.set(k, Buffer.from(v)); },
        update(k, v) { values.set(k, Buffer.from(v)); }, delete: (k) => values.delete(k) };
      let checks = 0, refuse = false;
      const importer = createSelectedImporter({ root, target: 'com.nikui.engine', owner, secretAdapter: adapter,
        startupCheck: () => { checks++; if (refuse) throw Object.assign(new Error('refused'), { code: 'CODEX_ACCOUNT_UNBOUND' }); } });
      try {
        importer.import(envelope); assert.equal(checks, 1);
        refuse = true;
        assert.equal(await errorCode(() => importer.import(envelope)), 'CODEX_ACCOUNT_UNBOUND');
        assert.equal(checks, 2);
      } finally { importer.dispose(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  suite('R52 8: source.preflight verifies the reviewed profile and install');
  await caseOf('a preflight for another profile is refused; the reviewed one is answered', async () => {
    const f = await productionFixture();
    try {
      const { inventory, sourceRequest } = require('../src/legacySource');
      const [source] = await inventory(f.directory);
      const wrong = await sourceRequest(source, { op: 'source.preflight', profile: 'f'.repeat(64), install: source.install });
      assert.equal(wrong.ok, false); assert.equal(wrong.code, 'SOURCE_SELECTION_CHANGED');
      const right = await sourceRequest(source, { op: 'source.preflight', profile: source.profile, install: source.install });
      assert.equal(right.ok, true, JSON.stringify(right.code));
    } finally { await f.cleanup(); }
  });
};
