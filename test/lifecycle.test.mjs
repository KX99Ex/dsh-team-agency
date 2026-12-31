// Isolated rc.1 contracts; no DSH boot, network, workspace creation or real sessions.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createLifecycle, lifecycleFor } from '../lib/lifecycle.js';
import { LifecycleStore } from '../lib/lifecycle-store.js';
import { setPolicyHomeInject } from '../lib/policy-store.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'agency-lifecycle-'));
setPolicyHomeInject({ env: { DSH_HOME: home }, homedir: () => home });
const dir = path.join(home, 'profiles', 'fixture'), cwd = path.join(home, 'same-directory'), extra = path.join(home, 'second-resource');
for (const d of [dir, cwd, extra]) mkdirSync(d, { recursive: true });
const file = path.join(dir, 'data', 'dsh-team-agency', 'lifecycle.json');
const yes = async () => true;
let count = 0;
function pass(name) { console.log(`PASS ${name}`); count++; }
async function until(read) {
	for (let i = 0; i < 500; i++) { if (read()) return; await delay(4); }
	assert.fail('fixture did not settle');
}
const live = new Map(), logs = new Map(), bindings = new Map(), events = new Map(), teams = [];
const route = { provider: 'local', model: 'pinned', reasoningEffort: 'low' };
const calls = { create: 0, resume: 0, lease: 0, observation: 0, disposed: 0, max: 0, active: 0 };
const titles = { calls: [], fail: false, unavailable: false };
const warnings = [];
const hooks = {};
const envs = new Map(), spaces = new Map();
for (const id of ['A', 'B']) {
	envs.set(`env-${id}`, { id: `env-${id}`, resources: [{ kind: 'dir', path: cwd }, { kind: 'dir', path: extra }] });
	spaces.set(id, { id, defaultEnvironmentId: `env-${id}`,
		async attachSession(s) { bindings.set(s, id); if (hooks.attachFails) throw new Error('injected attach failure'); },
		async detachSession(s) { assert.equal(bindings.get(s), id); bindings.delete(s); },
	});
}
const registry = {
	get: id => spaces.get(id), resolveBySession: id => spaces.get(bindings.get(id)), archivedSessionIds: [],
	environments: { require: id => envs.get(id), mainDirectory: () => cwd },
	create() { assert.fail('never select by path'); },
};
const makeAgent = (header, options) => ({ id: header.id, options, session: { header }, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
	model: { current: () => options }, steer() { assert.fail('no steering'); }, followup() { assert.fail('no wake'); } });
function makeHandle(agent) {
	live.set(agent.id, agent);
	return { agent, async dispose() {
		assert.equal(live.get(agent.id), agent, 'never release a foreign handle');
		calls.disposed++; live.delete(agent.id); await events.get('agent/disposed')?.({ agent });
	} };
}
const operator = makeAgent({ id: 'operator', createdAt: 1, cwd }, route);
live.set(operator.id, operator);
const exec = { agent: operator };
async function startAgent(opts, creating) {
	calls.active++; calls.max = Math.max(calls.max, calls.active);
	try {
		const id = creating ? opts.sessionId : opts.resumeSessionId;
		assert(!live.has(id));
		assert.equal(opts.agentOptions.model, 'pinned');
		if (creating) {
			calls.create++;
			assert(!logs.has(id));
			assert.equal(opts.meta.cwd, cwd);
			logs.set(id, { header: { id, createdAt: Date.now(), ...opts.meta }, inbox: { 'next-step': [], 'next-turn': [] }, preset: opts.meta.agentPreset });
		} else { calls.resume++; assert(!('sessionId' in opts)); }
		const agent = makeAgent(logs.get(id).header, opts.agentOptions);
		if (hooks.setupInbox) agent.inbox.nextStep.push('pending');
		const before = await opts.setup({ on() {} }, agent);
		await hooks.beforeCommit?.(id);
		before.commit();
		const acquired = makeHandle(agent);
		hooks.afterPublish?.(agent);
		return acquired;
	} finally { calls.active--; }
}
const ctx = {
	on(name, handler) { assert(!events.has(name)); events.set(name, handler); return () => events.delete(name); },
	get(name) {
		if (name === 'sessionTitle' && titles.unavailable) return undefined;
		if (name === 'workspaceRegistry' && hooks.cold) return undefined;
		if (name === 'profileContext' && hooks.profileCold) return undefined;
		return this[name];
	},
	logger: { warn: message => warnings.push(String(message)) },
	sessionTitle: { rename(session, title) {
		if (titles.fail) throw new Error('injected rename failure');
		titles.calls.push({ session, title, persisted: manager?.listResidents().some(r => r.id === session?.header?.id) === true });
	} },
	profileContext: { home, dir, name: 'fixture' },
	get workspaceRegistry() {
		if (hooks.cold) { hooks.unsafeRead = true; throw new Error('cannot get property "workspaceRegistry" without inject'); }
		return registry;
	},
	workingDirectory: { get: s => hooks.cwd ?? s.header.cwd, host: () => undefined },
	agents: { get: id => live.get(id), create: opts => startAgent(opts, true), resume: opts => startAgent(opts, false), turnBoundaryOf: () => ({ openTurnStartSeq: null }) },
	agentDefaultModel: { currentSelection: () => hooks.defaultModel ?? route },
	permissionPresets: { defaultPreset: 'standard', current: () => hooks.permission ?? 'standard', resolve: name => ({ sandbox: name === 'standard' ? 'workspace-write' : 'danger-full-access', approval: 'ask' }) },
	agentPresets: { resolve: async (id = 'basic') => ({ id }), mount: async (_ctx, id) => ({ id }), presetForSession: s => logs.get(s.header.id)?.preset,
		async acquireScope() { calls.lease++; return { async [Symbol.asyncDispose]() { calls.lease--; } }; } },
	sessionQuery: { async observeSession(id, { projectionMode }) {
		assert.equal(projectionMode, 'all');
		const record = logs.get(id);
		if (!record) return null;
		await hooks.observe?.(id);
		calls.observation++;
		return { header: record.header, cursor: -1, persistedEventCount: 0, projections: { values: {
			agentPreset: record.preset, modelSelection: { lastUsed: null, next: null }, inbox: record.inbox,
		} }, [Symbol.dispose]() { calls.observation--; } };
	} },
};
const policy = { snapshot: () => ({ health: hooks.health ?? 'ok', view: { teams } }) };
const store = new LifecycleStore(ctx);
let manager, dispose;
function boot() {
	manager = createLifecycle(ctx, { policy }); dispose = manager.start();
	assert.equal(lifecycleFor(ctx), manager);
}
async function unload() {
	await dispose(); assert.equal(events.size, 0); assert.equal(calls.lease, 0); assert.equal(calls.observation, 0);
}
const create = (name, confirm = yes) => manager.createResident({ name, workspaceId: 'B' }, exec, confirm);
const retire = name => manager.retireResident({ name }, exec, yes);
const resume = name => manager.resumeResident({ name }, exec, yes);
try {
	boot(); await delay(10);
	assert(!existsSync(file));
	await assert.rejects(manager.createResident({ name: 'x', cwd }, exec, yes), { code: 'workspace-required' });
	await assert.rejects(manager.createResident({ name: 'x', workspaceId: 'A', cwd }, exec, yes), { code: 'invalid-arguments' });
	await assert.rejects(manager.createResident({ name: 'x', workspaceId: 'Z' }, exec, yes), { code: 'workspace-not-found' });
	await assert.rejects(create('x', async () => 'yes'), { code: 'not-confirmed' });
	operator.session.header.origin = 'subagent';
	await assert.rejects(create('x'), { code: 'invalid-caller' }); delete operator.session.header.origin;
	await assert.rejects(create('x', async () => { envs.get('env-B').resources.pop(); return true; }), { code: 'scope-changed' });
	envs.get('env-B').resources.push({ kind: 'dir', path: extra });
	assert.equal(calls.create, 0); assert(!existsSync(file));
	pass('A81-workspace-id-only-no-create / post-confirm scope, root and strict true');
	const first = await create('Lint', async preview => { assert.deepEqual(preview.resources, [cwd, extra]); return true; });
	const id = first.id;
	assert.equal(first.owner, 'plugin'); assert.equal(first.actual, 'idle'); assert.equal(first.name, 'lint');
	assert.equal(bindings.get(id), 'B'); assert.equal(manager.resolveResident('LINT'), id);
	assert.equal(titles.calls.length, 1); assert.equal(titles.calls[0].title, 'lint');
	assert.equal(titles.calls[0].session, live.get(id).session); assert.equal(titles.calls[0].persisted, true);
	assert.equal((await create('lint')).id, id); assert.equal(calls.create, 1); assert.equal(titles.calls.length, 1);
	// t-93/t-95: one-time first-contact permission on the resident row, independent of policy.
	assert.deepEqual(first.firstContact, { from: 'operator', remaining: 1 });
	assert.equal(manager.firstContactFor(id, 'operator'), true);
	assert.equal(manager.firstContactFor(id, 'someone-else'), false);
	assert.deepEqual(await manager.reserveFirstContact(id, 'someone-else', 'token-x'), { reserved: false, code: 'first-contact-unavailable' });
	assert.equal(manager.firstContactFor(id, 'operator'), true);
	const token1 = 't95-token-1';
	assert.deepEqual(await manager.reserveFirstContact(id, 'operator', token1), { reserved: true });
	assert.equal(manager.firstContactFor(id, 'operator'), false);
	assert.equal(manager.firstContactReservedFor(id, 'operator', token1), true);
	assert.equal(manager.firstContactReservedFor(id, 'operator', 'other'), false);
	assert.deepEqual(await manager.reserveFirstContact(id, 'operator', 't95-token-2'), { reserved: false, code: 'first-contact-unavailable' });
	assert.deepEqual(await manager.releaseFirstContact(id, 'operator', token1), { released: true });
	assert.equal(manager.firstContactFor(id, 'operator'), true);
	assert.equal(manager.firstContactReservedFor(id, 'operator', token1), false);
	const token2 = 't95-token-2';
	assert.deepEqual(await manager.reserveFirstContact(id, 'operator', token2), { reserved: true });
	assert.deepEqual(await manager.finalizeFirstContact(id, 'operator', token2), { finalized: true });
	assert.equal(manager.firstContactFor(id, 'operator'), false);
	assert.equal('firstContact' in manager.listResidents().find(r => r.id === id), false);
	const idempotentAfterConsume = await create('lint');
	assert.equal(idempotentAfterConsume.id, id); assert.equal(calls.create, 1); assert.equal('firstContact' in idempotentAfterConsume, false);
	pass('t-93/t-95 first-contact: creator-only, reserve blocks second in-flight, release retryable, finalize consumes, idempotent create does not re-grant');
	assert.throws(() => manager.assertNotResident(id), { code: 'resident-independent' });
	assert.equal(manager.assertDeliverable(id).generation, 1);
	bindings.set(id, 'A'); assert.throws(() => manager.assertDeliverable(id), { code: 'workspace-mismatch' }); bindings.set(id, 'B');
	hooks.permission = 'elevated'; assert.throws(() => manager.assertDeliverable(id), { code: 'permission-unverified' }); delete hooks.permission;
	assert.deepEqual(teams, []);
	pass('A81-id-beats-shared-main / resident-idle-no-kickoff / bare-ID checks');
	await unload(); assert(!live.has(id));
	hooks.defaultModel = { provider: 'costly', model: 'other' };
	boot(); await until(() => live.has(id) && manager.listResidents()[0].actual === 'idle');
	assert.equal(calls.resume, 1); assert.equal(calls.create, 1); assert.equal(calls.lease, 0);
	delete hooks.defaultModel;
	pass('A81-reload-same-id / default model change never retargets a resident');
	await unload();
	logs.get(id).inbox['next-turn'].push('old');
	boot(); await until(() => manager.listResidents()[0]?.error === 'pending-inbox');
	assert.equal(calls.resume, 1); logs.get(id).inbox['next-turn'] = [];
	logs.get(id).header.origin = 'subagent';
	await assert.rejects(resume('lint'), { code: 'session-mismatch' }); delete logs.get(id).header.origin;
	logs.get(id).preset = 'changed'; await assert.rejects(resume('lint'), { code: 'preset-changed' }); logs.get(id).preset = 'basic';
	hooks.setupInbox = true; await assert.rejects(resume('lint'), { code: 'pending-inbox' }); delete hooks.setupInbox;
	assert.equal(calls.observation + calls.lease, 0); assert(!live.has(id));
	pass('A81-pending-inbox-no-auto / cold origin, current preset, unpublished inbox');
	hooks.observe = () => delay(15);
	const beforePair = calls.resume;
	const pair = await Promise.all([resume('lint'), resume('lint')]);
	assert(pair.every(r => r.id === id && r.owner === 'plugin'));
	assert.equal(calls.resume, beforePair + 1);
	delete hooks.observe;
	pass('same-id manual recovery shares one acquisition');
	await unload();
	hooks.observe = async () => { throw Object.assign(new Error('transient'), { code: 'EAGAIN' }); };
	boot(); await until(() => store.peek().residents[0].failure?.code === 'EAGAIN');
	const retry = store.peek().residents[0].failure; assert(retry.nextAt > Date.now());
	await unload(); boot(); await delay(10);
	assert.deepEqual(store.peek().residents[0].failure, retry); assert(!live.has(id));
	pass('retry deadline persists across reload');
	const foreign = makeAgent(logs.get(id).header, route);
	hooks.observe = async s => live.set(s, foreign);
	assert.equal((await resume('lint')).actual, 'live-external'); delete hooks.observe;
	await unload(); assert.equal(live.get(id), foreign); live.delete(id);
	pass('A81-ui-owner-race / no foreign dispose');
	const setFailure = failure => store.transact(null, draft => { draft.residents[0].failure = failure; });
	const legacy = { count: 1, code: 'restore-failed', nextAt: null };
	await setFailure(legacy);
	hooks.cold = true;
	let ready;
	ctx.inject = (names, cb) => { assert(names.includes('workspaceRegistry')); ready = cb; };
	boot(); await delay(15);
	assert.equal(hooks.unsafeRead, undefined); assert(!live.has(id));
	assert.equal(typeof ready, 'function');
	hooks.cold = false; ready();
	await until(() => live.has(id) && !store.peek().residents[0].failure);
	assert.equal(manager.listResidents()[0].owner, 'plugin');
	await unload(); delete ctx.inject;
	pass('T92 Cordis: delayed workspace readiness retries the legacy plain-error row');
	hooks.cold = true; boot();
	await until(() => store.peek().residents[0].failure?.nextAt);
	assert.equal(hooks.unsafeRead, undefined); assert.equal(store.peek().residents[0].failure.stage, 'preflight');
	await unload(); hooks.cold = false;
	await setFailure(undefined);
	hooks.observe = () => { throw new Error('temporary startup, do not persist token=fixture-secret'); };
	boot(); await until(() => store.peek().residents[0].failure?.nextAt);
	const delayed = store.peek().residents[0].failure;
	assert.equal(delayed.stage, 'observe'); assert(delayed.nextAt > Date.now());
	assert(!readFileSync(file, 'utf8').includes('fixture-secret')); assert(!warnings.join('').includes('fixture-secret'));
	delete hooks.observe; await unload();
	await setFailure({ ...delayed, count: 4, nextAt: Date.now() - 1 });
	hooks.observe = () => { throw new Error('not ready'); };
	boot(); await until(() => store.peek().residents[0].failure?.count === 5);
	assert.equal(store.peek().residents[0].failure.nextAt, null);
	await unload(); delete hooks.observe;
	boot(); await delay(15); assert(!live.has(id));
	pass('T92 missing service and no-code failures back off, persist stage, stop at cap');
	live.set(id, foreign);
	events.get('agent/created')({ agent: foreign });
	assert.equal(manager.listResidents()[0].error, undefined);
	await until(() => !store.peek().residents[0].failure);
	await setFailure(legacy);
	assert.equal((await resume('lint')).actual, 'live-external');
	assert.equal(store.peek().residents[0].failure, undefined);
	await setFailure(legacy);
	assert.equal((await retire('lint')).desired, 'retired');
	assert.equal(store.peek().residents[0].failure, undefined);
	assert.equal(live.get(id), foreign); assert.equal(manager.resolveResident('lint'), undefined);
	await resume('lint'); await unload(); assert.equal(live.get(id), foreign); live.delete(id);
	pass('T92 external activation, live resume and retire clear stale failure without taking ownership');
	const disposedBefore = calls.disposed;
	hooks.afterPublish = () => { hooks.permission = 'elevated'; };
	boot(); await until(() => store.peek().residents[0].failure?.code === 'permission-unverified');
	assert.equal(store.peek().residents[0].failure.nextAt, null);
	assert.equal(calls.disposed, disposedBefore + 1); assert(!live.has(id));
	delete hooks.afterPublish; delete hooks.permission; await unload();
	await setFailure(undefined);
	pass('T92 invalid post-publication state releases only the returned handle, no retry');
	let entered = false, go;
	const gate = new Promise(resolve => { go = resolve; });
	hooks.beforeCommit = async () => { entered = true; await gate; };
	boot(); await until(() => entered);
	assert.throws(() => manager.assertDeliverable(id), { code: 'recovering' });
	await retire('lint'); go(); delete hooks.beforeCommit;
	await until(() => manager.listResidents()[0].actual === 'offline');
	assert(!live.has(id)); assert.equal(manager.resolveResident('lint'), undefined);
	assert.throws(() => manager.assertDeliverable(id), { code: 'resident-inactive' });
	pass('A81-revoke-during-setup / late commit cannot republish');
	const renewed = await resume('lint'); assert(renewed.generation > 1);
	const busy = live.get(id); busy.status = 'running';
	assert.equal((await retire('lint')).actual, 'draining'); assert(live.has(id));
	busy.status = 'idle'; events.get('agent/status')({ agent: busy, status: 'idle' });
	await until(() => !live.has(id));
	await manager.removeResident({ sessionId: id }, exec, yes);
	assert(logs.has(id)); assert.equal(bindings.get(id), 'B'); assert.equal(store.peek().tombstones[0].id, id);
	await assert.rejects(create('lint'), { code: 'name-reserved' });
	pass('retire drains owned handles only; remove leaves log, binding and revocation tombstone');
	hooks.attachFails = true;
	await assert.rejects(create('orphan'), { code: 'needs-review' }); delete hooks.attachFails;
	const intent = store.peek().intents[0]; assert.equal(intent.stage, 'needs-review'); assert(!bindings.has(intent.id)); assert(!live.has(intent.id));
	assert.throws(() => manager.assertDeliverable(intent.id), { code: 'resident-inactive' });
	pass('failed attachment rolls back its binding; half-created intent never grants delivery');
	const archived = await create('archived'); registry.archivedSessionIds.push(archived.id);
	assert.equal(events.get('workspace/session-archived')({ sessionId: archived.id }), undefined);
	await until(() => !live.has(archived.id)); registry.archivedSessionIds.pop();
	await unload(); boot(); await delay(10); assert(!live.has(archived.id)); assert(!live.has(intent.id));
	pass('A81-archive-no-resurrection / never resume orphan intent');
	const m = { team: 'unit', role: 'worker', sessionId: 'team-agency-unit-worker-badcfade' };
	teams.push({ name: m.team, mode: 'sessions', createdAt: 1, workspace: cwd, roles: [{ role: 'coordinator', current: 'operator' }, { role: m.role, current: m.sessionId, history: [{ from: 1, session: m.sessionId }] }] });
	await assert.rejects(manager.setMemberAuto({ ...m, enabled: true }, exec, yes), { code: 'creation-unverified' });
	const header = { id: m.sessionId, createdAt: 1, cwd, agentPreset: 'basic' };
	logs.set(m.sessionId, { header, preset: 'basic', inbox: { 'next-turn': [], 'next-step': [] } }); bindings.set(m.sessionId, 'B');
	const handle = makeHandle(makeAgent(header, route));
	await manager.registerMember(m, handle); await handle.dispose(); await unload(); boot(); await delay(10);
	assert(!live.has(m.sessionId)); assert.equal(manager.listMembers('unit')[0].desired, 'manual');
	await manager.resumeMember(m, exec, yes); assert(live.has(m.sessionId));
	await manager.setMemberAuto({ ...m, enabled: true }, exec, yes); await unload();
	boot(); await until(() => live.has(m.sessionId)); await unload();
	teams[0].roles[1].history.push({ session: m.sessionId, from: 2 });
	boot(); await until(() => manager.listMembers('unit')[0].error === 'seat-changed'); assert(!live.has(m.sessionId));
	pass('A81-old-consent-no-boot / explicit member opt-in bound to one incarnation');
	const many = ['one', 'two', 'three'];
	for (const name of many) await create(name);
	await unload(); calls.max = 0;
	hooks.beforeCommit = () => delay(12); boot();
	await until(() => many.every(name => live.has(manager.resolveResident(name))));
	delete hooks.beforeCommit; assert.equal(calls.max, 2);
	// t-91: title rename is called with the resident name + session handle; a failure
	// or missing service warns and never blocks creation or authorization.
	const warnsBeforeFail = warnings.length;
	titles.fail = true;
	const failedTitle = await create('badtitle');
	titles.fail = false;
	assert.equal(failedTitle.actual, 'idle'); assert.equal(failedTitle.name, 'badtitle');
	assert.equal(manager.resolveResident('badtitle'), failedTitle.id); assert(live.has(failedTitle.id));
	assert(warnings.length > warnsBeforeFail);
	const callsBeforeUnavailable = titles.calls.length;
	titles.unavailable = true;
	const untitled = await create('untitled');
	titles.unavailable = false;
	assert.equal(untitled.actual, 'idle'); assert.equal(manager.resolveResident('untitled'), untitled.id);
	assert.equal(titles.calls.length, callsBeforeUnavailable); assert(warnings.length > warnsBeforeFail + 1);
	pass('t-91 resident title rename (session handle + name), fail-open on rename failure / missing service');
	const fcRetire = await create('fcretire');
	assert.equal(manager.firstContactFor(fcRetire.id, 'operator'), true);
	await retire('fcretire');
	assert.equal(manager.firstContactFor(fcRetire.id, 'operator'), false);
	assert.equal('firstContact' in store.peek().residents.find(r => r.id === fcRetire.id), false);
	pass('t-93 first-contact permission is revoked by retire');
	const stopId = manager.resolveResident('one');
	await events.get('workspace/session-stop')({ sessionIds: [stopId] }); assert(!live.has(stopId));
	events.get('workspace/session-deleted')({ sessionIds: [stopId] });
	await until(() => store.peek().residents.find(r => r.id === stopId).desired === 'deleted');
	await assert.rejects(resume('one'), { code: 'deleted' });
	await unload(); assert.equal(live.size, 1);
	pass('bounded boot concurrency, deletion revokes, no handle or listener leaks');
	// T94-B1/S2: a reserved first contact left by an aborted/unloaded flight is
	// purged as consumed on the next start (never re-enabled), and a cold
	// profileContext scan is a visible bounded retry rather than a silent stop.
	boot();
	await until(() => manager.firstContactFor(untitled.id, 'operator') === true);
	assert.deepEqual(await manager.reserveFirstContact(untitled.id, 'operator', 'crash-token'), { reserved: true });
	assert.equal(manager.firstContactReservedFor(untitled.id, 'operator', 'crash-token'), true);
	assert.equal(manager.firstContactFor(untitled.id, 'operator'), false);
	await unload();
	hooks.profileCold = true;
	boot();
	await delay(120);
	hooks.profileCold = false;
	await until(() => store.peek().residents.find(r => r.id === untitled.id)?.firstContact === undefined);
	assert.equal(manager.firstContactFor(untitled.id, 'operator'), false);
	assert.equal(manager.firstContactReservedFor(untitled.id, 'operator', 'crash-token'), false);
	await unload();
	pass('T94-B1/S2 reserved-first-contact purge on restart (consumed, not reusable) + cold profileContext scan retries and recovers');
	const snapshot = store.peek(); await store.transact(snapshot.rev, () => {});
	await assert.rejects(store.transact(snapshot.rev, () => {}), { code: 'revision-conflict' });
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	raw.residents.find(r => r.desired === 'active').workspaceId = 'A';
	writeFileSync(file, JSON.stringify(raw)); assert.throws(() => store.peek(), { code: 'invalid-lifecycle' });
	assert.equal(JSON.parse(readFileSync(file, 'utf8')).residents.find(r => r.desired === 'active').workspaceId, 'A');
	pass('stale revision and corrupt grant scope fail closed');
	console.log(`lifecycle: ${count}/${count} PASS`);
} finally {
	await dispose?.(); setPolicyHomeInject(null);
	if (path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith('agency-lifecycle-')) rmSync(home, { recursive: true, force: true });
}
