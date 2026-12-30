import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../lib/index.js'; // same policy wiring as a real activation; no host boot
import { setPolicyHomeInject } from '../lib/policy-store.js';
import { createPolicyStore } from '../lib/policy-store-lifecycle.js';
import { migratePolicy } from '../lib/policy-migration.js';
import { withFileLock } from '../lib/state-io.js';
import { registerTools } from '../lib/registration.js';
import { registerRosterTool } from '../lib/team-registration.js';
import { createRotation } from '../lib/rotation.js';
import { deliverToTarget } from '../lib/messaging.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'agency-policy-'));
const bytes = file => readFileSync(file, 'utf8');
const envelope = policy => JSON.stringify({ schema: 1, policy });
let count = 0;
function ok(label) { console.log('PASS', label); count++; }
function fixture(name) {
	const home = path.join(root, name);
	const sources = { env: { DSH_HOME: home }, homedir: () => home };
	setPolicyHomeInject(sources);
	const dir = path.join(home, 'team-agency');
	return { home, dir, file: path.join(dir, 'policy.json'), migrate: options => migratePolicy({ sources, ...options }) };
}
function settings(data) {
	let cleanup, writes = 0, active = true;
	const ctx = {
		get: key => active && key === 'settings' ? { register: ns => ({ get: () => ns === 'team-agency' ? structuredClone(data) : {},
			update: async patch => { writes++; Object.assign(data, patch); } }) } : undefined,
		effect: fn => { cleanup = fn(); },
	};
	return { ctx, writes: () => writes, detach() { active = false; cleanup(); } };
}
// Cross-domain races use registered tools and the real rotation and messaging paths.
async function concurrentPolicyWrites(backend) {
	const { home: cwd } = fixture(`parallel-${backend}`);
	const sessions = new Map(['self', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(id => [id, {
		id, status: 'idle', session: { header: { id, cwd } }, followup() {},
	}]));
	const tools = new Map(), scheduled = new Set();
	const provider = backend === 'settings' ? settings({}).ctx : {};
	const ctx = {
		agents: { get: id => sessions.get(id) }, effect: cb => cb(), tools: { register: t => tools.set(t.name, t) },
		get(key) {
			if (key === 'settings') return provider.get?.(key);
			if (key === 'userQuestions') return { async ask({ questions: [q], agent }) {
				const choice = q.id === 'send-confirm' ? '记住该目标并发送' : ['b', 'd'].includes(agent.id) ? '配对：双向免确认' : '总是接收该会话';
				return { answers: [{ id: q.id, selected: [choice] }] };
			} };
		},
	};
	const policy = createPolicyStore(ctx);
	assert.equal(policy.snapshot().backend, backend);
	registerTools(ctx, policy, { schedule: row => scheduled.add(row.id), cancel: id => scheduled.delete(id) }, {});
	const exec = { agent: sessions.get('self') };
	const watch = args => tools.get('team_agency_watch').execute(args, exec);
	const register = target => watch({ action: 'register', targets: [target] });
	const messages = await Promise.all([register('a'), register('b')]);
	assert(messages.every(result => result.includes('已注册看门狗')), messages.join('\n'));
	assert.equal(scheduled.size, 2);
	assert.deepEqual(new Set(policy.peek().watchdogs.map(w => w.id)), scheduled, `${backend}: no ghost timers`);
	ok(`${backend}: both concurrent watch registrations persisted, no ghost timers`);
	const send = (s, t) => deliverToTarget(ctx, policy, sessions.get(s), { agent: sessions.get(s) }, t, 'fixture', {});
	const sent = await Promise.all([send('a','b'), send('c','d'), send('e','f'), send('g','h')]);
	assert(sent.every(result => result.outcome === 'delivered'), JSON.stringify(sent));
	const view = policy.peek();
	assert.deepEqual(view.pairs.map(r => [r.a, r.b].sort().join('/')).sort(), ['a/b', 'c/d']);
	assert.deepEqual(view.rememberTargets.sort(), ['b', 'd', 'f', 'h']);
	assert.deepEqual(view.trustedSenders.sort(), ['e', 'g']);
	ok(`${backend}: four approvals retain both pairs, four targets and two trusted senders`);
	const rotation = createRotation(ctx, policy);
	registerRosterTool(ctx, policy, rotation);
	const roster = args => tools.get('team_agency_roster').execute({ team: 'alpha', ...args }, exec);
	await policy.transact(null, draft => draft.teams.push({ name: 'alpha', createdAt: 1, workspace: cwd, roles: [{ role: 'coordinator', current: 'self', history: [] }] }));
	const [alerting, prepared, registered] = await Promise.all([
		roster({ action: 'alerting', muted: true }),
		rotation.prepare({ teamName: 'alpha', roleName: 'coordinator', caller: 'self', successor: 'a', now: Date.now() }),
		register('c'),
	]);
	assert.match(alerting, /已保存/u); assert.equal(prepared.error, undefined); assert.match(registered, /已注册看门狗/u);
	const after = policy.peek();
	assert.equal(after.teams[0].alerting.muted, true);
	assert.equal(after.teams[0].roles[0].pending?.session, 'a');
	assert.equal(after.watchdogs.length, 3);
	ok(`${backend}: rotation pending survives parallel roster alerting and watchdog addition`);
	const id = after.watchdogs[0].id;
	await Promise.all([watch({ action: 'update', id, silentMinutes: 37 }), watch({ action: 'mute', id, hours: 1 })]);
	const updated = policy.peek().watchdogs.find(w => w.id === id);
	assert.equal(updated.silentMinutes, 37); assert(updated.mutedUntil > Date.now());
	await watch({ action: 'clear', id });
	const quota = await Promise.all([register('d'), register('e')]);
	assert.equal(quota.filter(msg => msg.includes('已注册看门狗')).length, 1);
	assert.equal(policy.peek().watchdogs.length, 3);
	assert.deepEqual(new Set(policy.peek().watchdogs.map(w => w.id)), scheduled);
	const result = await Promise.allSettled([policy.update({ receiveMode: 'reject' }), policy.update({ receiveMode: 'accept' })]);
	assert.equal(result.filter(r => r.reason?.code === 'revision-conflict').length, 1);
	assert.equal(policy.peek().receiveMode, 'reject');
	ok(`${backend}: update plus mute, quota race and compatibility CAS`);
}
try {
	const a = fixture('file');
	assert.equal((await a.migrate()).status, 'empty');
	assert(!existsSync(a.home));
	const store = createPolicyStore({ get: () => ({ forms: {} }) });
	assert.equal(store.snapshot().backend, 'file');
	await Promise.all(['one', 'two'].map(id => store.transact(null, draft => draft.trustedSenders.push(id))));
	assert.deepEqual(store.peek().trustedSenders, ['one', 'two']);
	assert.deepEqual(JSON.parse(bytes(a.file)).policy, store.peek());
	ok('dry-run empty is write-free; no-register forms; concurrent draft mutations both committed');
	const old = store.snapshot();
	await withFileLock(a.file, async () => {
		await assert.rejects(store.update({ receiveMode: 'accept' }), { code: 'busy' });
		assert(existsSync(a.file + '.lock'));
	});
	await assert.rejects(store.transact(old.rev, async draft => { draft.receiveMode = 'accept'; }), { code: 'async-mutator' });
	assert.deepEqual(store.snapshot(), old);
	assert.deepEqual(readdirSync(a.dir), ['policy.json']);
	ok('foreign lock never stolen; async mutation rejected without publication');
	const other = createPolicyStore({});
	await other.transact(old.rev, draft => { draft.trustedSenders = []; });
	await assert.rejects(store.transact(old.rev, () => {}), { code: 'revision-conflict' });
	assert.deepEqual(store.peek().trustedSenders, []);
	await other.update({ receiveMode: 'reject' });
	await assert.rejects(store.update({ receiveMode: 'accept' }), { code: 'revision-conflict' });
	assert.equal(store.peek().receiveMode, 'reject');
	ok('a second store invalidates stale revision and stale replacement patch');
	const provider = settings({ trustedSenders: ['provider'] });
	const conflict = createPolicyStore(provider.ctx);
	assert.equal(conflict.snapshot().health, 'needs-review');
	assert.deepEqual(conflict.peek().trustedSenders, []);
	await assert.rejects(conflict.update({ receiveMode: 'accept' }), { code: 'needs-review' });
	assert.equal(provider.writes(), 0);
	const settingsFile = path.join(a.home, 'export.json');
	const before = bytes(a.file), exported = envelope({ trustedSenders: ['provider'] });
	writeFileSync(settingsFile, exported);
	assert.equal((await a.migrate({ settingsFile })).status, 'needs-review');
	const plan = await a.migrate({ settingsFile, source: 'settings' });
	const apply = { settingsFile, source: 'settings', apply: true, expectedRev: plan.rev };
	await assert.rejects(a.migrate({ ...apply, source: 'file' }), { code: 'revision-conflict' });
	writeFileSync(settingsFile, envelope({ receiveMode: 'accept' }));
	await assert.rejects(a.migrate(apply), { code: 'revision-conflict' });
	assert.equal(bytes(a.file), before);
	writeFileSync(settingsFile, exported);
	assert.equal((await a.migrate(apply)).status, 'applied');
	assert.equal(bytes(`${a.file}.before-${plan.rev}`), before);
	assert.equal(bytes(settingsFile), exported);
	assert.equal((await a.migrate(apply)).status, 'already-selected');
	const pinned = createPolicyStore(settings({ trustedSenders: ['ignored'] }).ctx);
	assert.deepEqual(pinned.peek().trustedSenders, ['provider']);
	assert.equal(pinned.snapshot().backend, 'file');
	ok('no implicit merge; exact source/revision binding, backup, idempotent selection, pinned after restart');
	const b = fixture('legacy');
	const legacy = path.join(b.home, 'team-link');
	mkdirSync(legacy, { recursive: true });
	const raw = envelope({ autoWatchdog: true, watchdogs: [{}], sections: { resources: true }, trustedSenders: ['legacy'] });
	writeFileSync(path.join(legacy, 'policy.json'), raw);
	const preview = await b.migrate({ source: 'legacy' });
	assert.equal(preview.status, 'dry-run');
	assert(!existsSync(b.dir));
	assert.equal((await b.migrate({ source: 'legacy', expectedRev: preview.rev, apply: true })).status, 'applied');
	assert.equal(bytes(path.join(legacy, 'policy.json')), raw);
	assert(existsSync(path.join(b.dir, 'legacy-import.json')));
	const imported = createPolicyStore({}).peek();
	assert.deepEqual(imported.trustedSenders, ['legacy']);
	assert.deepEqual(imported.watchdogs, []);
	assert.equal(imported.sections.resources, false);
	assert.equal(imported.autoWatchdog, false);
	ok('empty-target legacy migration preserves source and drops watchdogs/resources');
	const c = fixture('compat');
	const compat = settings({});
	const service = createPolicyStore(compat.ctx);
	await service.update({ trustedSenders: ['before'] });
	compat.detach();
	await assert.rejects(service.update({ receiveMode: 'accept' }), { code: 'detached' });
	assert.deepEqual(service.peek().trustedSenders, []);
	assert(!existsSync(c.file));
	ok('settings detach refuses new writes and stale trust, no file fallback');
	mkdirSync(c.dir, { recursive: true });
	for (const bad of ['{', envelope({ blocks: [{ a: 'a', b: 'b' }] }), JSON.stringify({ schema: 1, policy: {}, authority: { schema: 1, backend: 'file' } })]) {
		writeFileSync(c.file, bad);
		const broken = createPolicyStore({});
		assert.equal(broken.snapshot().health, 'corrupt');
		await assert.rejects(broken.update({ receiveMode: 'accept' }), { code: 'corrupt' });
		await assert.rejects(c.migrate());
		assert.equal(bytes(c.file), bad);
	}
	ok('bad JSON, block and authority metadata are never overwritten');
	for (const backend of ['settings', 'file']) await concurrentPolicyWrites(backend);
	console.log(`policy migration: ${count}/${count} PASS`);
} finally {
	setPolicyHomeInject(null);
	if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('agency-policy-')) rmSync(root, { recursive: true, force: true });
}
