'use strict';
// R51: a real Move imported successfully, then the engine refused its state at
// startup (legacy Codex chats had no `account`) and the user had to restore
// VS Code by hand. These cases fail on cc91e2a.
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert/strict');
const { spawnSync } = require('child_process');
const { productionFixture } = require('./helpers/production-cutover');
// Resolved per case so each case reports separately on code without them.
const lazy = (file, name) => (...args) => require(file)[name](...args);
const preservedInstances = lazy('../src/legacyExtensionSource', 'preservedInstances');
const bindCodexAccount = lazy('../src/engineStartupCheck', 'bindCodexAccount'), legacyQueueMessage = lazy('../src/engineStartupCheck', 'legacyQueueMessage');
const validateStartupState = lazy('../src/engineState', 'validateStartupState');
const { DOMAIN } = require('../src/engineState');
const repo = path.resolve(__dirname, '..');

async function caseOf(name, fn) {
  try { await fn(); check(name, true); } catch (error) { checkEqual(name, error.stack || error.message, 'PASS'); }
}
const errorCode = async (fn) => { try { await fn(); return 'NO_ERROR'; } catch (e) { return e.code || e.message; } };
// The real shape (real-shapes.json codexInstanceKeys): provider "codex", id "cx-"+threadId, no `account`.
const legacyCodex = (cwd, threadId = 'thread-r51') => ({ id: 'cx-' + threadId, cwd, provider: 'codex', threadId,
  customTitle: null, autoLabel: null, ticket: null, claudeSessionId: null, prUrl: null, prPane: null, prPinned: false,
  totalCost: 0, usage: {}, turnLog: [], startedAt: 1, finishedAt: 2, turns: 1, errors: 0, interrupts: 0, compactions: 0,
  status: 'idle', unread: false, queue: [] });
function withCodex(slot, instances) {
  Object.defineProperty(slot.engine.codex, 'list', { configurable: true, get: typeof instances === 'function' ? instances : () => instances });
}
const owned = (f) => fs.existsSync(path.join(f.selection.root, 'production-owner.json'));
const workspaceValues = (slot) => Object.fromEntries(slot.original.workspaceState.keys().map((k) => [k, structuredClone(slot.original.workspaceState.get(k))]));
function supersetOf(after, before) {
  for (const [key, value] of Object.entries(before)) {
    if (key === 'nikui.sessions.v1') {
      const ids = new Set((after[key] || []).map((s) => s.id));
      assert(value.every((s) => ids.has(s.id)), 'sessions shrank: ' + JSON.stringify([...ids]));
    } else assert.deepEqual(after[key], value, key);
  }
}

module.exports = async () => {
  suite('R51 A: legacy Codex chats bind to the window Codex account');
  await caseOf('a legacy Codex chat without account moves and the engine starts with it bound', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0], codexHome = fs.realpathSync(path.join(f.home, '.codex-work'));
      withCodex(slot, [legacyCodex(slot.project)]); slot.codexAccount = { version: 1, home: codexHome };
      const coordinator = f.coordinator(), review = await coordinator.review();
      // E: the app's first Move step runs the same check with no effects.
      assert.equal((await coordinator.checkMove(review)).ok, true); assert(!owned(f) && slot.source.legacy);
      await coordinator.move(review);
      // D: the saved import itself, offline, with values never printed.
      const saved = path.join(f.selection.root, 'generation-import.json');
      const pf = spawnSync(process.execPath, [path.join(repo, 'scripts/move-preflight.js'), saved, '--home', f.home],
        { encoding: 'utf8', timeout: 120000, env: { PATH: '/usr/bin:/bin', HOME: f.home } });
      assert.equal(pf.status, 0, pf.stdout + pf.stderr);
      assert.deepEqual(Object.keys(JSON.parse(pf.stdout.trim())).sort(), ['instances', 'ok', 'phase']);
      assert(!pf.stdout.includes(f.home) && !pf.stdout.includes('thread-r51'));
      const runtime = await f.start();
      const bound = runtime.authority.snapshot().values[DOMAIN].instances.find((i) => i.id === 'cx-thread-r51');
      assert.equal(bound?.account, codexHome);
    } finally { await f.cleanup(); }
  });
  await caseOf('a different engine Codex account refuses before any window joins or releases', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0], other = path.join(f.home, '.codex'); fs.mkdirSync(other, { mode: 0o700 });
      withCodex(slot, [legacyCodex(slot.project)]); slot.codexAccount = { version: 1, home: other };
      const before = workspaceValues(slot);
      const coordinator = f.coordinator();
      assert.equal(await errorCode(async () => coordinator.checkMove(await coordinator.review())), 'CODEX_ACCOUNT_MISMATCH');
      assert.equal(await errorCode(async () => coordinator.move(await coordinator.review())), 'CODEX_ACCOUNT_MISMATCH');
      assert(!owned(f), 'production ownership was written');
      assert(!slot.restored && slot.source.legacy, 'the window let go');
      assert(slot.engine.manager.get('session-0'), 'live window engine lost its chat');
      supersetOf(workspaceValues(slot), before);
      const again = await coordinator.review(); assert(again.ready, JSON.stringify(again.blockers));
    } finally { await f.cleanup(); }
  });
  await caseOf('bindCodexAccount only binds legacy Codex chats', async () => {
    assert.equal(bindCodexAccount(legacyCodex('/p'), { version: 1, home: '/h' }).account, '/h');
    assert.equal(bindCodexAccount({ ...legacyCodex('/p'), account: '/x' }, { version: 1, home: '/h' }).account, '/x');
    assert.equal(bindCodexAccount({ id: 's', cwd: '/p' }, { version: 1, home: '/h' }).account, undefined);
    assert.equal(bindCodexAccount(legacyCodex('/p'), { version: 1, home: null }).account, undefined);
  });

  suite('R51 B: anything engine startup refuses is refused before the window releases anything');
  await caseOf('an unbound Codex chat is refused at Move preflight with the window still legacy', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0]; withCodex(slot, [legacyCodex(slot.project)]); slot.codexAccount = { version: 1, home: null };
      const coordinator = f.coordinator();
      assert.equal(await errorCode(async () => coordinator.move(await coordinator.review())), 'CODEX_ACCOUNT_UNBOUND');
      assert(!owned(f) && !slot.restored && slot.source.legacy && !slot.source.service);
    } finally { await f.cleanup(); }
  });
  await caseOf('state that changes after preflight is refused by the importer before commit and the window regains everything', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0]; slot.codexAccount = { version: 1, home: null };
      const before = workspaceValues(slot); let reads = 0;
      // Preflight sees no Codex chat; the detach export (later) sees an unbound one.
      withCodex(slot, () => ++reads > 2 ? [legacyCodex(slot.project, 'late')] : []);
      const coordinator = f.coordinator();
      assert.equal(await errorCode(async () => coordinator.move(await coordinator.review())), 'CODEX_ACCOUNT_UNBOUND');
      assert(!owned(f), 'committed an import the engine would refuse');
      if (slot.restored) { slot.restored = false; await f.close(slot); await f.open(slot); }
      assert(slot.source.legacy && !slot.source.service && !slot.source.recovering, 'window left borrowed or in recovery');
      assert(slot.engine.manager.get('session-0'));
      supersetOf(workspaceValues(slot), before);
    } finally { await f.cleanup(); }
  });
  await caseOf('validateStartupState is the check createEngineState runs', async () => {
    const base = { v: 1, engineId: 'e', scope: 's', clockHighWater: 0, entries: [], outbox: [], values: { [DOMAIN]: { v: 1, nextEntity: 0,
      instances: [legacyCodex('/tmp')].map(({ queue, ...m }) => m), retiredInstances: [], folders: { folders: [], assign: {}, byConversation: {} },
      settings: { version: 1, user: {}, projects: [] }, account: { limits: null, pause: null, limitOverride: 0, knownReset: null } } } };
    let error; try { validateStartupState(base, { account: { home: '/x', id: 'y' } }); } catch (e) { error = e; }
    assert.equal(error?.diagnostics?.code, 'CODEX_ACCOUNT_UNBOUND');
    assert.deepEqual(error.diagnostics.paths, ['$.values["engine.current.v1"].instances[0].account']);
    let wrong; try { validateStartupState(base, { account: { home: '/x', id: 'y' } }); } catch (e) { wrong = e; }
    assert.equal(wrong.code, 'STORAGE_UNAVAILABLE', 'engine startup keeps its historical code; the reason names the field');
    const bound = structuredClone(base); bound.values[DOMAIN].instances[0].account = '/x';
    validateStartupState(bound, { account: { home: '/x', id: 'y' } });
  });
  await caseOf('legacy queued attachments without a name are admitted the same way at preflight and startup', async () => {
    const message = legacyQueueMessage({ text: 'hi', attachments: [{ mediaType: 'image/jpeg', data: 'AA==' }] });
    assert.equal(message.attachments[0].name, 'attachment-1.jpeg');
    require('../src/engineState').validateSend(message);
  });

  suite('R51 C: a failed engine start returns everything to VS Code');
  await caseOf('import ok, engine start fails, Restore (run automatically by the app) returns a superset of the window state', async () => {
    const f = await productionFixture(2);
    try {
      const before = f.slots.map(workspaceValues);
      const coordinator = f.coordinator();
      await coordinator.move(await coordinator.review());
      assert(owned(f));
      const failing = { resolveAll: async () => { throw Object.assign(new Error('fixture'), { code: 'STORAGE_UNAVAILABLE' }); } };
      assert.equal(await errorCode(() => f.start({ resolver: failing })), 'STORAGE_UNAVAILABLE');
      await f.stop();
      const result = await coordinator.restore();
      assert.equal(result.stage, 'returned');
      for (const slot of f.slots) {
        if (slot.restored || !slot.source?.legacy) { slot.restored = false; await f.close(slot); await f.open(slot); }
        assert(slot.source.legacy && !slot.source.recovering, 'window ' + slot.i + ' still sealed');
        assert(slot.engine.manager.get('session-' + slot.i), 'chat missing until a manual step');
        supersetOf(workspaceValues(slot), before[slot.i]);
      }
    } finally { await f.cleanup(); }
  });
  await caseOf('the merge keeps window chats a return payload omits unless the engine deleted them', async () => {
    const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' };
    assert.deepEqual(preservedInstances([a, b, c], [a]).map((s) => s.id), ['a', 'b', 'c']);
    assert.deepEqual(preservedInstances([a, b, c], [b, a], ['c']).map((s) => s.id), ['b', 'a']);
    assert.deepEqual(preservedInstances(undefined, [a]).map((s) => s.id), ['a']);
  });
  await caseOf('a partial return payload cannot shrink the window session list', async () => {
    const f = await productionFixture();
    try {
      const slot = f.slots[0], { returnAdapters } = require('../src/legacyExtensionSource');
      const sessions = [{ id: 'kept-1', cwd: slot.project }, { id: 'kept-2', cwd: slot.project }];
      await slot.original.workspaceState.update('nikui.sessions.v1', sessions);
      const adapters = returnAdapters({ profile: f.profile, authorityFile: path.join(f.home, 'storage', 'r51.authority'), snapshotsFile: null }, slot.original, slot.vscode);
      const payload = { version: 1, workspace: require('../src/sourceWorkspace').identity(slot.vscode.workspace), instances: [sessions[0]], exportedSessionIDs: ['kept-1'], deletedSessionIDs: [],
        folders: { folders: [], assign: {}, byConversation: {} }, beforeWorkspace: {}, projects: [], sessions: [] };
      // kept-2 reached window state outside the Move export; the payload omits it.
      await adapters.importWorkspace(payload, { keepSettings: true });
      const ids = (slot.original.workspaceState.get('nikui.sessions.v1') || []).map((s) => s.id);
      assert(['kept-1', 'kept-2'].every((id) => ids.includes(id)), JSON.stringify(ids));
    } finally { await f.cleanup(); }
  });

  suite('R51 D: offline move preflight prints only codes and paths');
  await caseOf('--from-vscode-state exits 0 for a startable state and 1 with codes and paths for an unbound Codex chat', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r51-pf-')));
    try {
      const home = path.join(dir, 'home'), project = path.join(home, 'project');
      for (const p of [project, path.join(home, '.codex-work')]) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
      const secretTitle = 'SECRET-TITLE-' + Date.now();
      const claude = { id: 'session-1', cwd: project, customTitle: secretTitle, claudeSessionId: 'c1', totalCost: 0, turns: 0, errors: 0, interrupts: 0, queue: [] };
      const dump = (codexHome) => ({ workspaceFolder: project, workspace: { 'nikui.sessions.v1': [claude] }, global: {},
        settings: { user: { 'remote.port': 0 }, projects: [{ root: project }] }, codexHome, codexSessions: [legacyCodex(project)] });
      const run = (file) => spawnSync(process.execPath, [path.join(repo, 'scripts/move-preflight.js'), '--from-vscode-state', file, '--home', home],
        { encoding: 'utf8', timeout: 120000, env: { PATH: '/usr/bin:/bin', HOME: home, NIKUI_KEEPER_DIR: path.join(dir, 'k') } });
      const good = path.join(dir, 'good.json'); fs.writeFileSync(good, JSON.stringify(dump(path.join(home, '.codex-work'))), { mode: 0o600 });
      const ok = run(good);
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      assert.equal(JSON.parse(ok.stdout.trim().split('\n').pop()).ok, true);
      const bad = path.join(dir, 'bad.json'); fs.writeFileSync(bad, JSON.stringify(dump(null)), { mode: 0o600 });
      const refused = run(bad);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      const line = JSON.parse(refused.stdout.trim().split('\n').pop());
      assert.equal(line.code, 'CODEX_ACCOUNT_UNBOUND');
      assert(line.paths.every((p) => /^[A-Za-z$][\w$.[\]"*-]*$/.test(p)), JSON.stringify(line.paths));
      for (const out of [ok, refused]) for (const secret of [secretTitle, project, home]) assert(!(out.stdout + out.stderr).includes(secret), 'printed a value');
      const usage = spawnSync(process.execPath, [path.join(repo, 'scripts/move-preflight.js')], { encoding: 'utf8' });
      assert.equal(usage.status, 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
};
