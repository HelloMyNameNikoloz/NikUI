'use strict';

// Move preflight. checkExports is the coordinator's first Move step (windows
// still own everything). rehearse additionally runs the real production
// engine startup (startProductionRuntime) offline in a private temp root
// with inert adapters: no tools, processes, network, Keychain or keeper.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { fail } = require('./daemonPaths');
const { refuse, checkStartup, codexAccountOf } = require('./engineStartupCheck');
const { hash, atomicJson } = require('./engineOwner');

async function checkExports(exported, { home, root, selectedSource, profile, checkPaths = true, resolver }) {
  const { validateSource, materialize } = require('./engineImport');
  exported.forEach(({ state }, i) => {
    try { validateSource(state, { profile }); }
    catch (e) { throw refuse(e.code || 'EXPORT_INVALID', ['sources[' + i + '].state'], 'export'); }
  });
  const materialized = materialize({ transition: '0'.repeat(32), generation: 1, sources: exported });
  const checked = checkStartup(materialized, { home, root, selectedSource, checkPaths });
  const warnings = await require('./engineStartupCheck').checkCodexTool(materialized, { home, selectedSource, resolver });
  return { ...checked, warnings };
}

// ---- inert adapters ------------------------------------------------------
function inertChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = undefined; child.killed = false;
  child.kill = () => { if (!child.killed) { child.killed = true; setImmediate(() => { child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); }); } return true; };
  return child;
}
class InertKeeper {
  constructor({ dir }) { this.dir = dir; this.manifest = new Map(); this.socket = null; this.socketPath = path.join(dir, 'inert.sock'); this.drained = true; this.directories = [dir]; }
  async _list() { return []; }
  spawner() { return () => { throw fail('PREFLIGHT_NO_PROCESS', 'Preflight never starts a process'); }; }
  async attach() { return false; }
  async _recover() {}
  disconnectIdle() {}
  async close() {}
}
// codex: the real resolver's result for the real account home (null when the
// engine would not find it). Nothing is ever spawned (spawn is inert).
function inertDependencies(home, { codex = '/nonexistent/preflight/codex' } = {}) {
  const tool = (s) => s === 'codex' && !codex ? { path: null, status: 'missing', source: 'missing' }
    : { path: s === 'codex' ? codex : '/nonexistent/preflight/' + s, status: 'resolved', source: 'configured' };
  return {
    account: () => ({ homedir: home }),
    resolver: { resolveAll: async () => ({ tools: Object.fromEntries(['claude', 'codex', 'node', 'gh'].map((s) => [s, tool(s)])),
      childEnv: { PATH: '/usr/bin:/bin' } }) },
    power: { recover() {}, awake() {}, lid() {}, release() {} },
    spawn: () => inertChild(),
    codexCache: { read: () => null, write() {}, sweep() {}, dispose() {}, picture: async () => null },
    keeperFactory: (options) => new InertKeeper(options),
    tailscale: { serveConfig: async () => { throw fail('PREFLIGHT_OFFLINE', 'Preflight is offline'); } },
    prRun: async () => ({ ok: false, stdout: '', code: 'PREFLIGHT_OFFLINE' }),
    sendPush: async () => { throw fail('PREFLIGHT_OFFLINE', 'Preflight is offline'); },
    sendApple: async () => { throw fail('PREFLIGHT_OFFLINE', 'Preflight is offline'); },
    listenPort: 0
  };
}
function memoryAdapter() {
  const values = new Map();
  return { service: 'com.nikui.engine.test.' + crypto.randomBytes(16).toString('hex'), backend: 'login-file-keychain',
    read: (k) => values.has(k) ? Buffer.from(values.get(k)) : null,
    add(k, v) { if (values.has(k)) throw fail('KEYCHAIN_DUPLICATE', 'Duplicate'); values.set(k, Buffer.from(v)); },
    update(k, v) { if (!values.has(k)) throw fail('KEYCHAIN_NOT_FOUND', 'Missing'); values.set(k, Buffer.from(v)); }, delete: (k) => values.delete(k) };
}
const memento = () => { const values = {}; return { values, get: (k, d) => values[k] ?? d, update: async (k, v) => { values[k] = v; }, keys: () => Object.keys(values) }; };

// Source states lose their secrets in a saved import (Keychain). Replace every
// secret with synthetic values: identity/VAPID are freshly generated pins.
function syntheticSecrets(state, { identity, vapid, selection }) {
  const secrets = {};
  for (const entry of state.inventory.secrets) if (entry.disposition === 'authoritative')
    secrets[entry.key] = entry.key === 'nikui.identity' ? identity : entry.key === 'nikui.vapid' ? vapid : 'preflight-placeholder';
  secrets['nikui.identity'] = identity; secrets['nikui.vapid'] = vapid;
  state.secrets = secrets; state.selection = structuredClone(selection);
  state.inventory.secrets = [...Object.keys(secrets).map((key) => ({ key, disposition: 'authoritative' })),
    ...state.inventory.secrets.filter((e) => e.disposition !== 'authoritative' && !Object.hasOwn(secrets, e.key))];
  for (const entry of state.inventory.global) if (entry.disposition === 'authoritative' && !Object.hasOwn(state.global, entry.key) &&
    ['nikui.devices', 'nikui.deviceTrail'].includes(entry.key)) state.global[entry.key] = [];
}
function rehash(state) { state.fileHashes = Object.fromEntries(Object.entries(state.files).map(([name, value]) => [name, hash(value)])); }

// sources: [{ id, state }] as exported by the windows (or a saved import's
// transfer). Returns { ok, phase, code, paths }; never values.
async function rehearse({ sources, selectedSource, profile, install, home = os.userInfo().homedir, windowCodexHome, lookup } = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'nkpf-'));
  fs.chmodSync(base, 0o700);
  let phase = 'input', runtime;
  try {
    sources = sources.map((s) => ({ id: s.id, state: structuredClone(s.state) }));
    if (windowCodexHome) for (const s of sources) if (!s.state.files.codexAccount) {
      s.state.files.codexAccount = { version: 1, home: codexAccountOf(windowCodexHome).home }; rehash(s.state);
    }
    const tempRoot = require('./productionComposition').productionPaths(base).root;
    require('./daemonPaths').privateRoot(tempRoot);
    // R52: the rehearsal's Codex home is the one the engine picks for this
    // codexAccount setting (~/.codex for personal), not always .codex-work.
    const selectedState = (sources.find((s) => s.id === selectedSource) || sources[0]).state;
    const { engineCodexHome } = require('./engineStartupCheck'), codexAccount = selectedState.settings?.user?.codexAccount;
    for (const dir of [engineCodexHome(base, codexAccount), path.join(base, '.claude/projects')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { loadIdentity } = require('./identity'), { loadVapid } = require('./push');
    const pins = memento(), identity = loadIdentity(pins), vapid = loadVapid(pins);
    const selection = { fingerprint: identity.fingerprint, applicationServerKey: vapid.applicationServerKey };
    for (const s of sources) { syntheticSecrets(s.state, { identity: pins.values['nikui.identity'], vapid: pins.values['nikui.vapid'], selection }); rehash(s.state); }
    // 1. The real account home: Codex account, projects, data.
    phase = 'account-home';
    // The real resolver (not a fake that always finds codex), as the engine runs it.
    let settings = null;
    try { settings = require('./daemonConfig').createDaemonConfig({ ...selectedState.settings }); } catch (_) { /* checkExports names CONFIG_INVALID */ }
    const resolver = settings && require('./productionComposition').productionToolResolver({ home, settings, lookup });
    const { warnings } = await checkExports(sources.map((s) => ({ member: { id: s.id }, state: s.state })), { home, root: tempRoot, selectedSource, profile, resolver });
    const codexTool = resolver ? (await resolver.resolveAll()).tools.codex?.path || null : null;
    // 2. Path remap only: the rehearsal engine's Codex account is the temp one.
    const realAccount = codexAccountOf(engineCodexHome(home, codexAccount)).home;
    const tempAccount = codexAccountOf(engineCodexHome(base, codexAccount)).home;
    for (const s of sources) {
      if (s.state.files.codexAccount?.home) s.state.files.codexAccount = { version: 1, home: tempAccount };
      for (const instance of s.state.instances) if (instance.account === realAccount) instance.account = tempAccount;
      const current = s.state.authority?.values['engine.current.v1'];
      for (const instance of current?.instances || []) if (instance.account === realAccount) instance.account = tempAccount;
      if (s.state.authority?.values['engine.codexAccount.v1']) delete s.state.authority.values['engine.codexAccount.v1'];
      rehash(s.state);
    }
    // 3. The real cutover path: owner, quiescent export, import, commit.
    phase = 'import';
    const { createOwner } = require('./engineOwner'), { createParticipantGate } = require('./engineTransfer');
    const { buildSelectedTransfer, createSelectedImporter } = require('./engineImport');
    const label = 'com.nikui.engine', adapter = memoryAdapter();
    const owner = createOwner({ root: path.join(tempRoot, 'o'), profile, install }); await owner.initialize();
    const members = [];
    for (const s of sources) members.push(await owner.admit({ id: s.id, build: require('./legacySource').SOURCE_BUILD, metaVersion: 1 }));
    const transition = await owner.begin({ generation: owner.status().generation, to: 'service', target: label,
      inventory: { complete: true, scope: owner.scope, ids: members.map((m) => m.id), otherScopes: [] } });
    const exported = [];
    for (const [i, member] of members.entries()) exported.push(await createParticipantGate({ owner, member }).quiesce(transition.token, {
      closeAdmission() {}, cancel() {}, drain() {}, flush() {}, detach() {}, releaseResources: () => ({ released: true, owned: [] }),
      exportState: () => sources[i].state }));
    const envelope = buildSelectedTransfer(transition, exported, { selectedSource });
    await owner.exported(transition.token, envelope.hash);
    const importer = createSelectedImporter({ root: tempRoot, target: label, owner, secretAdapter: adapter,
      startupCheck: (state, v) => checkStartup(state, { home: base, root: tempRoot, selectedSource: v.selection.source }) });
    try {
      const receipt = importer.import(envelope); await owner.imported(transition.token, receipt);
      phase = 'commit';
      await importer.commit(transition.token);
      const member = await importer.commitRuntimeMember(transition.token);
      atomicJson(path.join(tempRoot, 'production-owner.json'), { version: 1, committed: true, ownerRoot: path.join(tempRoot, 'o'),
        profile, install, transition: transition.token, generation: member.generation, member, target: label });
    } finally { importer.dispose(); }
    // 4. The production engine startup composition itself.
    phase = 'startup';
    runtime = await require('./productionRuntime').startProductionRuntime({
      selection: { home: base, root: tempRoot, flavour: 'prod', label, appID: 'com.nikui.app' }, secretAdapter: adapter, dependencies: inertDependencies(base, { codex: codexTool }) });
    const counts = { instances: runtime.engine.manager.list.length + runtime.engine.codex.list.length };
    phase = 'stop';
    await runtime.stop(); runtime = null;
    return { ok: true, phase: 'started', ...counts, ...(warnings.length ? { warnings: warnings.map((w) => w.code) } : {}) };
  } catch (e) {
    const frame = String(e.stack || '').split('\n').find((line) => line.includes(path.resolve(__dirname, '..')));
    return { ok: false, phase: e.diagnostics?.phase ? phase + ':' + e.diagnostics.phase : phase, code: e.diagnostics?.code || e.code || 'PREFLIGHT_UNEXPECTED',
      paths: e.diagnostics?.paths || [], ...(frame ? { at: frame.trim().replace(/^at\s+/, '').replace(/^.*\((.*)\)$/, '$1').replace(path.resolve(__dirname, '..') + '/', '') } : {}) };
  } finally {
    try { await runtime?.stop(); } catch (_) { /* reported above */ }
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// Inputs. A saved generation import keeps source states (minus secrets) in
// its current record's transfer. A VS Code state dump is turned into the same
// export a p3-source window produces.
function sourcesFromImport(saved) {
  const record = saved.records.find((r) => r.id === saved.current) || saved.records.at(-1);
  if (!record) throw fail('PREFLIGHT_INPUT_INVALID', 'No import record');
  const v = record.transfer;
  return { sources: v.sources.map((s) => ({ id: s.member.id, state: s.state })), selectedSource: v.selection.source,
    profile: v.scope.profile, install: v.scope.install };
}
async function sourcesFromVSCodeState(dump) {
  const { exportSelectedContext } = require('./engineImport');
  const workspace = dump.workspaceFolder;
  // Ownership proofs require a profile hash; a dump may omit it.
  const profile = /^[a-f0-9]{64}$/.test(dump.profile || '') ? dump.profile : require('crypto').createHash('sha256').update(String(dump.profile || 'preflight-profile')).digest('hex');
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw fail('PREFLIGHT_INPUT_INVALID', 'workspaceFolder');
  const store = (values = {}) => ({ get: (k, d) => values[k] ?? d, keys: () => Object.keys(values) });
  const session = (s) => ({ ...s, snapshot: () => structuredClone(s) });
  const sessions = (dump.workspace?.['nikui.sessions.v1'] || []).map(session);
  const saved = dump.workspace?.['nikui.folders.v1'] || {}, global = dump.global || {};
  // The legacy window's in-memory engine, rebuilt from its saved mementos.
  const engine = { ledger: null,
    manager: { list: sessions.filter((s) => s.provider !== 'codex'), limits: global['nikui.limits.v1'] ?? null,
      pause: global['nikui.pause.v1'] ?? null, limitOverride: global['nikui.limitOverride.v1'] ?? 0 },
    codex: { list: [...sessions.filter((s) => s.provider === 'codex'), ...(dump.codexSessions || []).map(session)] },
    folders: { list: () => saved.folders || [], assign: saved.assign || {}, byConversation: saved.byConversation || {} } };
  const user = dump.settings?.user || {};
  const settings = dump.settings?.version === 1 ? dump.settings : { version: 1, user,
    projects: (dump.settings?.projects || [{ root: workspace }]).map((p) => ({ root: p.root, approved: true,
      provenance: { profile, workspace, rawScope: 'selected-profile' }, values: p.values || {} })) };
  const { loadIdentity } = require('./identity'), { loadVapid } = require('./push'), pins = memento();
  const state = await exportSelectedContext({ context: { globalState: store(dump.global), workspaceState: store(dump.workspace) }, engine, settings,
    provenance: { profile, workspace, rawScope: 'selected-profile' },
    selection: { fingerprint: loadIdentity(pins).fingerprint, applicationServerKey: loadVapid(pins).applicationServerKey },
    secrets: store({ 'nikui.identity': pins.values['nikui.identity'], 'nikui.vapid': pins.values['nikui.vapid'] }),
    files: { sessions: () => sessions.map((s) => s.snapshot()), sourceFolders: () => [workspace], routes: () => [], keeper: () => null, keepers: () => [],
      ...(dump.codexHome ? { codexAccount: () => ({ version: 1, home: codexAccountOf(dump.codexHome).home }) } : {}) },
    keeper: { metaVersion: 1, runs: [] } }).catch((e) => {
    // The window itself could not export this state: a refusal, not bad input.
    throw refuse(/^[A-Z][A-Z0-9_]{0,79}$/.test(e?.code || '') ? e.code : 'EXPORT_INVALID', ['workspace', 'global', 'settings'], 'export');
  });
  return { sources: [{ id: 'preflight-window', state }], selectedSource: 'preflight-window', profile, install: require('../package.json').publisher + '.' + require('../package.json').name };
}
module.exports = { checkExports, rehearse, sourcesFromImport, sourcesFromVSCodeState, inertDependencies, InertKeeper };
