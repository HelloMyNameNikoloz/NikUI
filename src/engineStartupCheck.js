'use strict';

// "Nothing the engine would refuse can pass import." The production runtime,
// the Move importer (before commit), the coordinator's first Move step
// (before any window releases anything) and scripts/move-preflight.js all use
// these functions. Refusals carry a named code plus JSON field paths only.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { fail } = require('./daemonPaths');

const refuse = (code, paths = [], phase = 'startup') => Object.assign(fail(code, code), { diagnostics: { code, phase, paths } });
const resolved = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };

// What the launchd engine resolves (no shell environment, no CODEX_HOME):
// only the codexAccount setting chooses between ~/.codex and ~/.codex-work.
function engineCodexHome(home, codexAccount) {
  return path.join(home, codexAccount === 'personal' ? '.codex' : '.codex-work');
}
function codexAccountOf(home) {
  const real = resolved(home);
  return { home: real, id: crypto.createHash('sha256').update(real).digest('hex') };
}
// Legacy windows never stored `account` on Codex chats. Bind those (and only
// those) to the account the exporting window recorded for itself.
function bindCodexAccount(instance, recorded) {
  if (instance.provider !== 'codex' || instance.account !== undefined || typeof recorded?.home !== 'string' || !path.isAbsolute(recorded.home)) return instance;
  return { ...instance, account: recorded.home };
}
function startupInputs(state, selectedSource) {
  const selected = state.sources.find((s) => s.id === selectedSource) || state.sources[0];
  const mergedSettings = { ...selected.settings, projects: [...new Map(state.sources.flatMap((s) => s.settings.projects).map((p) => [p.root, p])).values()] };
  const approvedProjects = [...new Set(state.sources.flatMap((s) => s.settings.projects.map((p) => p.root)))];
  return { selected, mergedSettings, approvedProjects };
}
function initialAuthority(state, { selected, mergedSettings }, { random = () => crypto.randomBytes(16).toString('hex'), now = Date.now } = {}) {
  const { DOMAIN } = require('./engineState');
  const initial = state.authority ? structuredClone(state.authority) : { v: 1, engineId: random(),
    scope: random(), clockHighWater: now(), entries: [], outbox: [], values: {} };
  if (!initial.values[DOMAIN] || !state.completeAuthority) initial.values[DOMAIN] = { v: 1, nextEntity: initial.values[DOMAIN]?.nextEntity || 0,
    instances: state.instances.map(({ queue, ...meta }) => meta), retiredInstances: [],
    folders: require('./productionRuntime').mergeFolders(state.sources), settings: mergedSettings, account: { ...selected.account, knownReset: null } };
  return initial;
}

// A legacy window queue item as the engine re-admits it. Legacy attachments
// may lack a file name; the engine requires one, so give it a stable one.
function legacyQueueMessage(item) {
  const attachments = (item.attachments || []).map((a, i) => a && typeof a === 'object' && typeof a.name !== 'string'
    ? { ...a, name: 'attachment-' + (i + 1) + '.' + String(a.mediaType || 'image/png').split('/').pop() } : a);
  return { type: 'send', text: item.text, ...(item.sent ? { sent: item.sent } : {}), attachments, snippets: item.snippets || [] };
}
// state: materialised import (engineImport.materialize). home/root: the
// account home and engine root the production engine will use.
function checkStartup(state, { home, root, selectedSource, checkPaths = true } = {}) {
  const { createDaemonConfig } = require('./daemonConfig');
  const { validateStartupState } = require('./engineState');
  const sourceIndex = (predicate) => state.sources.flatMap((s, i) => predicate(s, i) ? [i] : []);
  const inputs = startupInputs(state, selectedSource);
  let settings;
  try { settings = createDaemonConfig({ ...inputs.mergedSettings }); }
  catch (_) { throw refuse('CONFIG_INVALID', ['sources[*].settings'], 'settings'); }
  const codexHome = engineCodexHome(home, settings.get('codexAccount'));
  const account = codexAccountOf(codexHome);
  // A: the engine's Codex account must be the one the window used.
  if (state.instances.some((i) => i.provider === 'codex')) {
    const differs = sourceIndex((s) => typeof s.files?.codexAccount?.home === 'string' && resolved(s.files.codexAccount.home) !== account.home);
    if (differs.length) throw refuse('CODEX_ACCOUNT_MISMATCH', differs.map((i) => 'sources[' + i + '].files.codexAccount.home'), 'codex-account');
  }
  if (checkPaths) {
    const { checkProductionDirectory, approvedProject } = require('./productionComposition');
    if (!inputs.approvedProjects.length) throw refuse('PROJECT_APPROVAL_REQUIRED', ['sources[*].settings.projects'], 'composition');
    const projectPaths = (root) => state.sources.flatMap((s, i) => s.settings.projects.flatMap((p, j) => p.root === root ? ['sources[' + i + '].settings.projects[' + j + '].root'] : []));
    const badProjects = inputs.approvedProjects.filter((p) => !approvedProject(p));
    if (badProjects.length) throw refuse('PROJECT_APPROVAL_REQUIRED', badProjects.flatMap(projectPaths), 'composition');
    const unavailable = [];
    for (const [directory, paths] of [[root, ['engineRoot']], [codexHome, ['settings.user.codexAccount']], ...inputs.approvedProjects.map((p) => [p, projectPaths(p)])]) {
      try { checkProductionDirectory(directory); } catch (_) { unavailable.push(...paths); }
    }
    if (unavailable.length) throw refuse('PRODUCTION_PATH_UNAVAILABLE', unavailable, 'composition');
  }
  const initial = initialAuthority(state, inputs, { random: () => '0'.repeat(32), now: () => 0 });
  try { require('./jsonlAuthority').validateState(initial, require('./jsonlAuthority').LIMITS); }
  catch (_) { throw refuse('ENGINE_STATE_INVALID', ['authority'], 'authority'); }
  try { validateStartupState(initial, { account }); }
  catch (e) {
    const code = e.diagnostics?.code || e.code || 'ENGINE_STATE_INVALID';
    // Paths inside the materialised import rather than the derived authority.
    const paths = (e.diagnostics?.paths || []).map((p) => state.completeAuthority ? p.replace(/^\$/, 'authority') : p.replace(/^\$\.values\["engine\.current\.v1"\]\.instances/, 'instances').replace(/^\$/, 'authority'));
    throw refuse(code, paths, e.diagnostics?.phase || 'state');
  }
  // A legacy queue is re-admitted through the dispatcher at first start.
  if (!state.completeAuthority) {
    const { validateSend } = require('./engineState'), refused = [];
    state.queues.forEach((queue, i) => queue.items.forEach((item, j) => {
      if (state.authority?.outbox.some((q) => q.queueId === item.id)) return;
      try { validateSend(legacyQueueMessage(item)); }
      catch (_) { refused.push('queues[' + i + '].items[' + j + ']'); }
    }));
    if (refused.length) throw refuse('IMPORT_QUEUE_REFUSED', refused, 'legacy-queue');
  }
  return { ok: true, codexHome: account.home, instances: state.instances.length, queued: state.queues.reduce((n, q) => n + q.items.length, 0) };
}
// R52: a missing codex tool never blocks a Move (the engine keeps Codex chats
// bound to its account home; they just cannot run). It is reported as a named
// warning, resolved exactly as the engine will: the production resolver, the
// account home, codexPath honoured, an empty environment.
async function checkCodexTool(state, { home, selectedSource, resolver } = {}) {
  if (!state.instances.some((i) => i.provider === 'codex')) return [];
  const { createDaemonConfig } = require('./daemonConfig');
  const settings = createDaemonConfig({ ...startupInputs(state, selectedSource).mergedSettings });
  let codex;
  try { codex = (await (resolver || require('./productionComposition').productionToolResolver({ home, settings })).resolveAll()).tools.codex; }
  catch (_) { codex = null; }
  return codex?.path ? [] : [{ code: 'CODEX_TOOL_MISSING', paths: [settings.get('codexPath', '') ? 'settings.user.codexPath' : 'tools.codex'] }];
}
module.exports = { checkCodexTool, legacyQueueMessage, engineCodexHome, codexAccountOf, bindCodexAccount, startupInputs, initialAuthority, checkStartup, refuse };
