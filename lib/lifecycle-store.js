// Private profile registry. No workspace-derived path, no fallback to process memory.
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { resolvePolicyFilePath } from './policy-store.js';
import { atomicJson, mutateCopy, readOptional, revision, serialQueue, stateError, withFileLock } from './state-io.js';

const groups = ['residents', 'members', 'intents', 'tombstones'];
const text = x => typeof x === 'string' && x.trim() !== '';
const positive = n => Number.isSafeInteger(n) && n > 0;
export const residentName = value => {
	if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,31}$/u.test(value)) throw stateError('invalid-name');
	return value.toLowerCase();
};

function location(ctx) {
	const p = ctx.get?.('profileContext');
	const policy = resolvePolicyFilePath();
	if (!text(p?.name) || !text(p.dir) || !text(p.home) || !policy.ok || !path.isAbsolute(p.home) || !path.isAbsolute(p.dir)) throw stateError('unsupported');
	if (path.basename(p.dir) !== p.name || path.relative(p.home, path.dirname(policy.dir)) !== '' || path.relative(p.dir, path.join(p.home, 'profiles', p.name)) !== '') throw stateError('profile-mismatch');
	const home = realpathSync.native(p.home);
	const profile = realpathSync.native(p.dir);
	if (path.relative(profile, path.join(home, 'profiles', p.name)) !== '') throw stateError('unsafe-profile');
	const dir = path.join(profile, 'data', 'dsh-team-agency');
	for (const parent of [path.dirname(dir), dir]) {
		try {
			const stat = lstatSync(parent);
			if (stat.isSymbolicLink() || !stat.isDirectory() || path.relative(parent, realpathSync.native(parent))) throw stateError('unsafe-profile');
		} catch (error) { if (error.code !== 'ENOENT') throw error; }
	}
	return { file: path.join(dir, 'lifecycle.json'), scope: { name: p.name, home, dir: profile } };
}

export function scopeDigest(scope, row) {
	const { id, name, team, role, incarnation, generation, headerCreatedAt, workspaceId, environmentId, mainDirectory, resourcesDigest, preset, model, permission } = row;
	return revision({ scope, id, name, team, role, incarnation, generation, headerCreatedAt, workspaceId, environmentId, mainDirectory, resourcesDigest, preset, model, permission });
}

function validate(doc, scope) {
	const invalid = () => { throw stateError('invalid-lifecycle'); };
	if (doc?.schema !== 1 || !Number.isSafeInteger(doc.rev) || doc.rev < 0 || !doc.scope || revision(doc.scope) !== revision(scope)) invalid();
	const ids = new Set(), names = new Set();
	for (const key of groups) {
		if (!Array.isArray(doc[key])) invalid();
		for (const row of doc[key]) {
			if (!text(row?.id) || !positive(row.generation) || ids.has(row.id)) invalid();
			ids.add(row.id);
			if (key === 'tombstones') {
				if (!positive(row.revokedAt)) invalid();
				continue;
			}
			if (key !== 'members') {
				if (!/^team-agency-resident-[0-9a-f-]{36}$/u.test(row.id) || residentName(row.name) !== row.name || names.has(row.name)) invalid();
				names.add(row.name);
			} else if (!text(row.team) || !text(row.role) || !text(row.incarnation) || row.createdByPlugin !== true) invalid();
			if (key === 'intents') {
				if (!text(row.opId) || !['creating', 'needs-review'].includes(row.stage) || row.grant) invalid();
				continue;
			}
			if (![row.workspaceId, row.environmentId, row.mainDirectory, row.resourcesDigest, row.preset, row.model?.provider, row.model?.model].every(text)
				|| !path.isAbsolute(row.mainDirectory) || !positive(row.headerCreatedAt) || !['active', 'retired', 'manual', 'deleted'].includes(row.desired)
				|| row.permission?.approval !== 'ask' || !['workspace-write', 'read-only'].includes(row.permission.sandbox)) invalid();
			if (row.firstContact !== undefined) {
				const fc = row.firstContact;
				if (fc === null || typeof fc !== 'object' || !text(fc.from) || fc.from !== row.createdBy || fc.remaining !== 1) invalid();
				if (fc.reserved !== undefined && (fc.reserved === null || typeof fc.reserved !== 'object' || !text(fc.reserved.token) || !positive(fc.reserved.at))) invalid();
			}
			if (row.desired === 'active') {
				const g = row.grant;
				if (row.autoRevive !== true || g?.kind !== (key === 'members' ? 'member-start' : 'resident-start') || g.subject !== row.id
					|| g.generation !== row.generation || g.revokedAt !== null || !positive(g.grantedAt) || g.scopeDigest !== scopeDigest(scope, row)) invalid();
			} else if (row.autoRevive || row.grant != null) invalid();
		}
	}
	return doc;
}

export class LifecycleStore {
	#ctx;
	#enqueue = serialQueue();
	constructor(ctx) { this.#ctx = ctx; }
	peek() {
		const { file, scope } = location(this.#ctx);
		const raw = readOptional(file);
		if (raw === null) return { schema: 1, rev: 0, scope, residents: [], members: [], intents: [], tombstones: [] };
		let doc;
		try { doc = JSON.parse(raw); } catch { throw stateError('invalid-lifecycle'); }
		return validate(doc, scope);
	}
	transact(expectedRev, mutate) {
		const target = location(this.#ctx);
		return this.#enqueue(() => withFileLock(target.file, async () => {
			const doc = this.peek();
			if (revision(target.scope) !== revision(doc.scope)) throw stateError('profile-mismatch');
			if (expectedRev != null && expectedRev !== doc.rev) throw stateError('revision-conflict');
			const next = mutateCopy(doc, mutate);
			next.rev = doc.rev + 1;
			validate(next, doc.scope);
			if (location(this.#ctx).file !== target.file) throw stateError('profile-mismatch');
			await atomicJson(target.file, next);
			return next;
		}));
	}
}
