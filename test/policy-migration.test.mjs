import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../lib/index.js'; // same policy wiring as a real activation; no host boot
import { setPolicyHomeInject } from '../lib/policy-store.js';
import { createPolicyStore } from '../lib/policy-store-lifecycle.js';
import { migratePolicy } from '../lib/policy-migration.js';
import { withFileLock } from '../lib/state-io.js';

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
	console.log(`policy migration: ${count}/${count} PASS`);
} finally {
	setPolicyHomeInject(null);
	if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('agency-policy-')) rmSync(root, { recursive: true, force: true });
}
