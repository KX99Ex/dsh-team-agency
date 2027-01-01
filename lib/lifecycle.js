// A grant permits one exact root to start. It never authorizes sending or changing permissions.
import { randomUUID } from 'node:crypto';
import { hostAdapter, quiet } from './host-adapter.js';
import { LifecycleStore, residentName, scopeDigest } from './lifecycle-store.js';
import { revision, stateError } from './state-io.js';

const instances = new WeakMap();
export const lifecycleFor = ctx => instances.get(ctx);
const prefix = 'team-agency-resident-';
const retryDelays = [2000, 10000, 60000, 300000];
const scanRetryDelays = [50, 200, 1000, 5000];
const transient = new Set(['unsupported', 'busy', 'EBUSY', 'EAGAIN', 'ETIMEDOUT', 'service-unavailable']);
const restoreServices = ['profileContext', 'workspaceRegistry', 'agentPresets', 'workingDirectory', 'permissionPresets'];
// Only the exact old, unclassified first failure is eligible for a one-time recheck.
const legacyFailure = f => f?.code === 'restore-failed' && f.count === 1 && f.nextAt === null && f.stage === undefined;
const retryableFailure = f => f && (transient.has(f.code) || f.code === 'restore-failed');
const same = (a, b) => revision(a ?? null) === revision(b ?? null);
const fail = code => { throw stateError(code); };
const findId = (doc, id) => doc.residents.find(r => r.id === id) ?? doc.members.find(r => r.id === id);
function grant(row, scope, source) {
	row.desired = 'active';
	row.autoRevive = true;
	row.grant = { kind: row.team ? 'member-start' : 'resident-start', subject: row.id, generation: row.generation,
		scopeDigest: scopeDigest(scope, row), grantedAt: Date.now(), source, revokedAt: null };
	delete row.failure;
}
function revoke(row, desired) {
	row.desired = desired;
	row.generation++;
	row.autoRevive = false;
	row.grant = null;
	delete row.firstContact;
	delete row.failure;
}
function resident(doc, args) {
	if (!args || Object.keys(args).length !== 1 || (!args.name && !args.sessionId)) fail('invalid-arguments');
	const name = args.name ? residentName(args.name) : null;
	return doc.residents.find(r => name ? name === r.name : args.sessionId === r.id) ?? fail('resident-not-found');
}
function member(doc, args) {
	return doc.members.find(r => r.team === args.team && r.role === args.role && r.id === args.sessionId) ?? fail('creation-unverified');
}
function reserve(doc, name, skip) {
	if (doc.intents.some(r => r.name === name) || doc.residents.some(r => r.id !== skip && r.name === name)
		|| doc.tombstones.some(r => r.name === name && Date.now() - r.revokedAt < 86400000)) fail('name-reserved');
	if (doc.intents.length + doc.residents.filter(r => r.desired === 'active' && r.id !== skip).length >= 16) fail('quota');
}

export function createLifecycle(ctx, { policy }) {
	const store = new LifecycleStore(ctx);
	const host = hostAdapter(ctx);
	const owned = new Map(), flights = new Map(), stopping = new Set(), draining = new Set();
	const timers = new Map(), listeners = [], pending = new Set(), queue = [];
	const shutdown = new AbortController();
	let started = false, running = 0;
	let scanRetryTimer = null, scanRetryCount = 0;
	const activeFirstContacts = new Set();
	const active = () => { if (!started || shutdown.signal.aborted) fail('inactive'); };
	const warn = error => ctx.logger?.warn?.(`team-agency: lifecycle ${error.code ?? 'failed'}`);
	/** t-91: give a newly created resident its name as the GUI session title. Fail-open: creation/authorization never depend on it. */
	function renameResidentTitle(handle, id, name) {
		const sessionTitle = ctx.get?.("sessionTitle");
		if (sessionTitle === undefined || sessionTitle === null || typeof sessionTitle.rename !== 'function') {
			ctx.logger?.warn?.(`team-agency: sessionTitle service unavailable — resident ${id} 未设标题（打算用的标题是「${name}」）；会话照常创建，可在 GUI 手动重命名。`);
			return;
		}
		const warnRename = error => ctx.logger?.warn?.(`team-agency: sessionTitle.rename failed for resident ${id} (${error?.message ?? String(error)}) — 会话照常创建，标题保持宿主默认。`);
		try {
			const renaming = sessionTitle.rename(handle?.agent?.session, name);
			if (renaming !== null && typeof renaming === 'object' && typeof renaming.catch === 'function') renaming.catch(warnRename);
		} catch (error) {
			warnRename(error);
		}
	}
	function background(job) {
		pending.add(job);
		void job.catch(warn).finally(() => pending.delete(job));
	}
	function policyView() {
		const snapshot = policy.authoritativeSnapshot?.() ?? policy.snapshot();
		if (snapshot.health !== 'ok') fail('policy-unavailable');
		return snapshot.view;
	}
	function seat(row, operator) {
		const team = policyView().teams.find(t => t.name === row.team);
		const slot = team?.roles.find(r => r.role === row.role);
		if (!slot || slot.current !== row.id || team.mode !== 'sessions' || slot.provisional || team.roles.some(r => r.pending)) fail('seat-changed');
		if (operator && !team.roles.some(r => r.current === operator && !r.provisional)) fail('not-member');
		const incarnation = revision([team.createdAt, team.workspace, slot.role, slot.current, slot.history]);
		if (row.incarnation && row.incarnation !== incarnation) fail('seat-changed');
		return incarnation;
	}
	function independent(id) {
		if (policyView().teams.some(t => t.roles.some(r => r.current === id || r.pending?.successor === id))) fail('already-member');
	}
	function status(row) {
		const { id } = row;
		const a = host.live(id);
		const owner = !a ? 'none' : owned.get(id)?.agent === a ? 'plugin' : 'external';
		const actual = row.stage ? 'needs-review' : draining.has(id) ? 'draining' : flights.has(id) ? 'recovering'
			: owner === 'external' ? 'live-external' : a?.status ?? (row.failure?.nextAt ? 'retrying' : row.failure ? 'blocked' : 'offline');
		const result = structuredClone(row);
		// A read never edits the registry. Old boot errors are not the current
		// liveness of an Agent independently opened by the host.
		if (owner === 'external' && retryableFailure(result.failure)) delete result.failure;
		return { ...result, owner, actual, error: result.failure?.code, nextAt: result.failure?.nextAt };
	}
	function listResidents() {
		const doc = store.peek();
		return [...doc.residents, ...doc.intents.map(r => ({ ...r, desired: 'pending' }))].map(status);
	}
	function listMembers(team) { return store.peek().members.filter(r => !team || r.team === team).map(status); }
	function resolveResident(name) {
		const normalized = residentName(name);
		return store.peek().residents.find(r => r.name === normalized && r.desired === 'active' && !stopping.has(r.id))?.id;
	}
	/** t-95: unused first-contact permission (eligible, not reserved). */
	function firstContactFor(id, senderId) {
		if (typeof id !== 'string' || typeof senderId !== 'string') return false;
		try {
			const row = store.peek().residents.find(r => r.id === id);
			return !!row && row.desired === 'active' && row.firstContact?.from === senderId
				&& row.firstContact?.remaining === 1 && row.firstContact?.reserved === undefined
				&& !stopping.has(id) && !draining.has(id);
		} catch {
			return false;
		}
	}
	/** t-95: whether an in-flight first-contact reservation token is still the live one. */
	function firstContactReservedFor(id, senderId, token) {
		if (typeof id !== 'string' || typeof senderId !== 'string' || typeof token !== 'string' || token === '') return false;
		try {
			const row = store.peek().residents.find(r => r.id === id);
			return !!row && row.desired === 'active' && row.firstContact?.from === senderId
				&& row.firstContact?.remaining === 1 && row.firstContact?.reserved?.token === token
				&& !stopping.has(id) && !draining.has(id);
		} catch {
			return false;
		}
	}
	/** t-95: atomically reserve the single in-flight first-contact use before any confirmation bypass. */
	async function reserveFirstContact(id, senderId, token) {
		if (typeof id !== 'string' || typeof senderId !== 'string' || typeof token !== 'string' || token === '') return { reserved: false, code: 'invalid-arguments' };
		try {
			active();
			let reserved = false;
			await store.transact(null, draft => {
				const row = draft.residents.find(r => r.id === id);
				const fc = row?.firstContact;
				if (!row || row.desired !== 'active' || fc?.from !== senderId || fc.remaining !== 1 || fc.reserved !== undefined) fail('first-contact-unavailable');
				row.firstContact = { from: fc.from, remaining: 1, reserved: { token, at: Date.now() } };
				reserved = true;
			});
			if (reserved) activeFirstContacts.add(token);
			return { reserved };
		} catch (error) {
			return { reserved: false, code: error?.code ?? 'error' };
		}
	}
	/** t-95: finalize a delivered first contact by deleting the permission atomically. */
	async function finalizeFirstContact(id, senderId, token) {
		try {
			let finalized = false;
			await store.transact(null, draft => {
				const row = draft.residents.find(r => r.id === id);
				if (!row || row.firstContact?.from !== senderId || row.firstContact?.remaining !== 1 || row.firstContact?.reserved?.token !== token) fail('first-contact-reservation-mismatch');
				delete row.firstContact;
				finalized = true;
			});
			activeFirstContacts.delete(token);
			return { finalized };
		} catch (error) {
			const code = error?.code ?? 'error';
			if (code === 'first-contact-reservation-mismatch') activeFirstContacts.delete(token);
			return { finalized: false, code };
		}
	}
	/** t-95: release a reservation only for a definitively not-delivered (refused) outcome. */
	async function releaseFirstContact(id, senderId, token) {
		try {
			let released = false;
			await store.transact(null, draft => {
				const row = draft.residents.find(r => r.id === id);
				const fc = row?.firstContact;
				if (!row || fc?.from !== senderId || fc?.remaining !== 1 || fc?.reserved?.token !== token) fail('first-contact-reservation-mismatch');
				row.firstContact = { from: fc.from, remaining: 1 };
				released = true;
			});
			activeFirstContacts.delete(token);
			return { released };
		} catch (error) {
			const code = error?.code ?? 'error';
			if (code === 'first-contact-reservation-mismatch') activeFirstContacts.delete(token);
			return { released: false, code };
		}
	}

	function assertNotResident(id) {
		if (id?.startsWith(prefix)) fail('resident-independent');
	}
	function assertDeliverable(id) {
		if (!id?.startsWith(prefix)) return;
		active();
		const doc = store.peek();
		const row = doc.residents.find(r => r.id === id);
		if (!row || row.desired !== 'active' || stopping.has(id) || draining.has(id)) fail('resident-inactive');
		if (flights.has(id)) fail('recovering');
		host.checkWorkspace(row, doc.scope);
		const a = host.live(id);
		if (!a) fail('offline');
		host.verify(a, row);
		return { id, generation: row.generation };
	}
	function ensure(row, manual = false) {
		active();
		const doc = store.peek();
		const current = findId(doc, row.id);
		if (stopping.has(row.id) || draining.has(row.id) || !current || current.generation !== row.generation || current.desired !== row.desired
			|| (!manual && current.desired !== 'active') || !same(current.grant, row.grant) || scopeDigest(doc.scope, current) !== scopeDigest(doc.scope, row)) fail('revoked');
		// t-171 (0.10.1): a resident may now occupy a roster role (controlled
		// roster write) — only lifecycle-created member rows carry `team` and are
		// checked against their seat; resident rows stay independent identities.
		if (row.team) seat(row);
		host.checkWorkspace(row, doc.scope);
	}
	async function approved(action, row, exec, confirm, resources, detailOverride = undefined) {
		active();
		const agent = exec?.agent;
		const who = host.caller(exec);
		const detail = {
			create: '创建独立会话并授权以后在启动时自动恢复。不会自动配对或发送初始指令（是否入队由本次 team/role 参数决定）；收件唤醒后可能产生模型费用。可用 team_agency_roster action=resident-retire 撤销。创建后允许创建者向该 resident 发送一条首发消息（一次性；不建立配对/长期信任）。',
			resume: '按原 ID 恢复独立会话；已退休时重新授权启动恢复，收件唤醒后可能产生模型费用。',
			retire: '撤销启动授权并停用别名。仅在安全空闲时释放本插件持有的代理，保留会话和登记。',
			remove: '移除已退休的登记，保留拒达墓碑。不删除会话、消息、工作区或其他配对。',
			'member-auto-on': '仅授权此角色本任期的当前会话启动恢复，换任失效；后续收件唤醒可能产生模型费用。',
			'member-auto-off': '撤销此角色本任期的启动恢复授权。',
			'member-resume': '仅按原 ID 恢复本次，不授予启动权限。',
		}[action];
		if (typeof confirm !== 'function' || await confirm(structuredClone({ ...row, action, resources, detail: detailOverride ?? detail })) !== true) fail('not-confirmed');
		active();
		if (exec.agent !== agent || host.caller(exec) !== who) fail('invalid-caller');
	}
	function cancel(id) {
		clearTimeout(timers.get(id));
		timers.delete(id);
		flights.get(id)?.controller.abort();
	}
	async function release(id, force = false) {
		const handle = owned.get(id);
		if (!handle) return;
		if (!force && !quiet(handle.agent)) { draining.add(id); return; }
		owned.delete(id);
		draining.delete(id);
		try { await handle.dispose(); } catch (error) {
			if (host.live(id) === handle.agent) { owned.set(id, handle); draining.add(id); }
			throw error;
		}
	}
	function flight(id, work, signal) {
		active();
		if (flights.has(id)) return flights.get(id).promise;
		const controller = new AbortController();
		const combined = AbortSignal.any([shutdown.signal, controller.signal, ...(signal ? [signal] : [])]);
		const promise = Promise.resolve().then(() => work(combined)).finally(() => flights.delete(id));
		flights.set(id, { controller, promise });
		return promise;
	}
	function remember(row, handle) {
		if (!handle?.agent || handle.agent.id !== row.id || typeof handle.dispose !== 'function') fail('invalid-handle');
		owned.set(row.id, handle);
		if (host.live(row.id) !== handle.agent) fail('owner-changed');
		host.verify(handle.agent, row);
	}
	async function createResident(args, exec, confirm, options = undefined) {
		active();
		const createdBy = host.caller(exec), name = residentName(args?.name);
		const doc = store.peek();
		const plan = await host.plan(args, doc.scope);
		const { resources, ...binding } = plan;
		const existing = doc.residents.find(r => r.name === name);
		if (existing) {
			if (existing.desired !== 'active' || existing.createdBy !== createdBy || Object.entries(binding).some(([k,v]) => !same(existing[k], v))) fail('name-reserved');
			return status(existing);
		}
		reserve(doc, name);
		const id = prefix + randomUUID();
		const row = { id, name, ...binding, generation: 1, createdBy, createdAt: Date.now(), persistent: true, firstContact: { from: createdBy, remaining: 1 } };
		independent(id);
		const team = options?.team;
		const detailOverride = typeof team === 'string' && team !== ''
			? `创建独立会话并授权以后在启动时自动恢复；同时由受控名册路径加入团队 ${team} 的角色 ${options.role ?? name}（调用者须为该队现任 coordinator、role 须空缺；不迁移 pairs/信任；resident 记忆/身份仍独立）。不会自动配对或发送初始指令；收件唤醒后可能产生模型费用。可用 team_agency_roster action=resident-retire/resident-remove 撤销。创建后允许创建者向该 resident 发送一条首发消息（一次性；不建立配对/长期信任）。`
			: undefined;
		await approved('create', row, exec, confirm, resources, detailOverride);
		if (!same(plan, await host.plan(args, doc.scope))) fail('scope-changed');
		const opId = randomUUID();
		const assertPlan = () => {
			active();
			if (host.caller(exec) !== createdBy || !same(host.permission(), row.permission)) fail('scope-changed');
			independent(id);
		};
		await store.transact(doc.rev, draft => {
			assertPlan();
			host.checkWorkspace(row, draft.scope, false);
			reserve(draft, name);
			draft.intents.push({ opId, id, name, createdBy, generation: 1, workspaceId: row.workspaceId, stage: 'creating' });
		});
		await flight(id, async signal => {
			let attaching = false, invoked = false;
			const fence = () => {
				assertPlan();
				if (signal.aborted || stopping.has(id) || !store.peek().intents.some(i => i.opId === opId && i.stage === 'creating')) fail('revoked');
				return host.checkWorkspace(row, doc.scope, false);
			};
			try {
				fence();
				const handle = await host.acquire(row, true, signal, fence, () => { invoked = true; });
				remember(row, handle);
				row.headerCreatedAt = handle.agent.session.header.createdAt;
				const { ws } = fence();
				attaching = true;
				await ws.attachSession(id);
				await store.transact(null, draft => {
					assertPlan();
					if (signal.aborted || stopping.has(id) || host.live(id) !== handle.agent || !draft.intents.some(i => i.opId === opId && i.stage === 'creating')) fail('revoked');
					host.checkWorkspace(row, draft.scope);
					host.verify(handle.agent, row);
					draft.intents = draft.intents.filter(i => i.opId !== opId);
					grant(row, draft.scope, 'summon-confirm');
					draft.residents.push(row);
				});
				// Creation + attach + ownership verification have committed. The title
				// only affects the GUI sidebar, so a missing/failing service is fail-open.
				renameResidentTitle(handle, id, name);
			} catch (error) {
				const a = owned.get(id)?.agent;
				if (attaching && quiet(a) && host.live(id) === a && !stopping.has(id)) {
					try {
						const current = host.registry().resolveBySession(id);
						if (current?.id === row.workspaceId) await current.detachSession(id);
					} catch (cleanup) { warn(cleanup); }
				}
				await release(id).catch(warn);
				await store.transact(null, draft => {
					const entry = draft.intents.find(i => i.opId === opId);
					if (invoked && entry) entry.stage = 'needs-review';
					else draft.intents = draft.intents.filter(i => i.opId !== opId);
				}).catch(warn);
				if (invoked) throw stateError('needs-review', `needs-review: ${id} (${error.code ?? 'create-failed'}); session may exist`);
				throw error;
			}
		}, exec.signal);
		ensure(row);
		return status(row);
	}

	async function clearRecovered(row, agent) {
		if (!row.failure || !agent) return status(row);
		const { id } = row;
		const saved = await store.transact(null, draft => {
			active();
			const current = findId(draft, id);
			if (current?.generation !== row.generation || current.desired !== 'active' || (current.failure && !same(current.failure, row.failure))) fail('revoked');
			if (host.live(id) !== agent || agent.session?.header?.createdAt !== current.headerCreatedAt || agent.session.header.id !== id) fail('session-mismatch');
			host.checkWorkspace(current, draft.scope);
			delete current.failure;
		});
		clearTimeout(timers.get(id)); timers.delete(id);
		return status(findId(saved, id));
	}
	async function restore(row, manual = false, exec, stage = () => {}) {
		const { id } = row;
		await flight(id, async signal => {
			const fence = () => {
				if (signal.aborted) fail('cancelled');
				ensure(row, manual);
				if (exec) {
					const operator = host.caller(exec);
					if (row.team) seat(row, operator);
				}
			};
			fence();
			if (host.live(id)) return;
			stage('observe');
			await host.observe(row, signal);
			fence();
			if (host.live(id)) return;
			let handle;
			try {
				handle = await host.acquire(row, false, signal, fence, undefined, stage);
				stage('verify');
				remember(row, handle);
				fence();
			} catch (error) {
				if (handle && owned.get(id) === handle) await release(id).catch(warn);
				else if (handle && typeof handle.dispose === 'function' && quiet(handle.agent)) {
					// An invalid return never entered owned. Release only the handle
					// returned by this acquisition, never a registry lookup's Agent.
					try { await handle.dispose(); } catch (cleanup) { warn(cleanup); }
				}
				if (!handle && host.live(id)) { fence(); return; }
				throw error;
			}
		}, exec?.signal);
		ensure(row, manual);
		return status(row);
	}
	async function manage(action, args, exec, confirm) {
		active();
		host.caller(exec);
		const doc = store.peek();
		const row = resident(doc, args), { id } = row;
		if (action === 'remove' && (!['retired', 'deleted'].includes(row.desired) || flights.has(id) || owned.has(id))) fail('not-retired');
		if (action === 'resume' && row.desired === 'deleted') fail('deleted');
		if (action === 'resume' && row.desired === 'active' && host.live(id)) {
			ensure(row);
			if (retryableFailure(row.failure)) return clearRecovered(row, host.live(id));
			return status(row);
		}
		if (action === 'retire' && row.desired !== 'active') return status(row);
		const resources = action === 'resume' ? host.checkWorkspace(row, doc.scope).resources : [];
		await approved(action, row, exec, confirm, resources);
		if (action === 'resume' && row.desired === 'active') {
			// A retry is not a fresh grant. In particular it cannot cancel a parallel
			// retry, or carry a previously approved operation into another generation.
			ensure(row);
			clearTimeout(timers.get(id)); timers.delete(id);
			const result = await restore(row, false, exec);
			if (!row.failure) return result;
			return clearRecovered(row, host.live(id));
		}
		const next = await store.transact(null, draft => {
			active(); host.caller(exec);
			const r = resident(draft, { sessionId: id });
			if (r.generation !== row.generation || r.desired !== row.desired) fail('revision-conflict');
			if (action === 'remove') {
				if (flights.has(id) || owned.has(id)) fail('busy');
				draft.residents = draft.residents.filter(v => v.id !== id);
				draft.tombstones.push({ id, name: row.name, generation: r.generation, revokedAt: Date.now() });
			} else if (action === 'retire') revoke(r, 'retired');
			else {
				independent(id);
				host.checkWorkspace(r, draft.scope);
				if (draining.has(id)) fail('draining');
				if (r.desired !== 'active') { reserve(draft, r.name, id); r.generation++; }
				grant(r, draft.scope, 'resume-confirm');
			}
		});
		cancel(id);
		if (action === 'remove') return { id, name: row.name, workspaceId: row.workspaceId, desired: 'removed', actual: 'removed', owner: 'none' };
		const changed = findId(next, id);
		if (action === 'retire') { await release(id); return status(changed); }
		stopping.delete(id);
		return restore(changed, false, exec);
	}

	async function registerMember(args, handle) {
		active();
		const { team, role, sessionId: id } = args;
		assertNotResident(id);
		const doc = store.peek();
		const row = { team, role, ...host.memberPlan(id, handle, doc.scope), createdByPlugin: true, generation: 1, desired: 'manual', autoRevive: false };
		row.incarnation = seat(row);
		const out = await store.transact(doc.rev, draft => {
			active(); seat(row);
			if (host.live(id) !== handle.agent || findId(draft, id)) fail('creation-unverified');
			draft.members.push(row);
		});
		return status(findId(out, id));
	}
	async function revokeMember(args) {
		const doc = store.peek();
		if (!doc.members.some(r => r.id === args.sessionId && r.team === args.team && r.role === args.role)) return;
		await store.transact(null, draft => { revoke(member(draft, args), 'retired'); });
		cancel(args.sessionId);
		await release(args.sessionId);
	}
	async function memberAction(args, exec, confirm, once) {
		active();
		const doc = store.peek(), row = member(doc, args);
		seat(row, host.caller(exec));
		if (row.desired === 'retired' || row.desired === 'deleted') fail('revoked');
		if (!once && typeof args.enabled !== 'boolean') fail('invalid-arguments');
		const resources = (once || args.enabled) ? host.checkWorkspace(row, doc.scope).resources : [];
		await approved(once ? 'member-resume' : args.enabled ? 'member-auto-on' : 'member-auto-off', row, exec, confirm, resources);
		seat(row, host.caller(exec));
		if (once) return restore(row, true, exec);
		const next = await store.transact(null, draft => {
			active(); seat(row, host.caller(exec));
			const r = member(draft, args);
			if (r.generation !== row.generation) fail('revision-conflict');
			revoke(r, 'manual');
			if (args.enabled) {
				host.checkWorkspace(r, draft.scope);
				if (host.live(r.id)) host.verify(host.live(r.id), r);
				grant(r, draft.scope, 'member-confirm');
			}
		});
		cancel(row.id);
		if (args.enabled) stopping.delete(row.id);
		return status(member(next, args));
	}

	// The retry budget survives reload. Only transient service/lock errors get timers.
	function schedule(row, delay) {
		if (timers.has(row.id) || shutdown.signal.aborted || stopping.has(row.id)) return;
		const timer = setTimeout(() => {
			timers.delete(row.id);
			queue.push(row);
			pump();
		}, delay);
		timer.unref?.();
		timers.set(row.id, timer);
	}
	async function attempt(row) {
		let failure, stage = 'preflight';
		try {
			await restore(row, false, undefined, step => { stage = step; });
			if (row.failure) await clearRecovered(row, host.live(row.id));
			return;
		} catch (error) {
			if (shutdown.signal.aborted || stopping.has(row.id) || error?.code === 'revoked') return;
			const count = legacyFailure(row.failure) ? 1 : (row.failure?.count ?? 0) + 1;
			const code = /^[A-Za-z0-9_-]{1,64}$/u.test(error?.code ?? '') ? error.code : 'restore-failed';
			const delay = transient.has(code) || (!error?.code && stage !== 'verify') ? retryDelays[count - 1] : null;
			failure = { count, code, stage, nextAt: delay ? Date.now() + delay + Math.floor(Math.random() * 250) : null };
			// Host messages and stacks can contain full paths, session data or credentials.
			ctx.logger?.warn?.(`team-agency: restore ${row.id} stage=${stage} code=${code} attempt=${count} nextAt=${failure.nextAt ?? 'none'}`);
		}
		const external = host.live(row.id);
		if (external && owned.get(row.id)?.agent !== external && retryableFailure(failure)) {
			if (retryableFailure(row.failure)) await clearRecovered(row, external);
			return;
		}
		const next = await store.transact(null, draft => {
			const r = findId(draft, row.id);
			if (!r || r.generation !== row.generation || r.desired !== 'active' || !same(r.failure, row.failure)) fail('revoked');
			r.failure = failure;
		});
		const saved = findId(next, row.id), live = host.live(row.id);
		if (live && owned.get(row.id)?.agent !== live && retryableFailure(failure)) await clearRecovered(saved, live);
		else if (failure.nextAt) schedule(saved, failure.nextAt - Date.now());
	}
	function pump() {
		while (running < 2 && queue.length && !shutdown.signal.aborted) {
			running++;
			background(attempt(queue.shift()).finally(() => { running--; pump(); }));
		}
	}
	async function scan(servicesReady = false) {
		if (shutdown.signal.aborted) return;
		try {
			let doc = store.peek();
			// t-95: a reservation left by a crash/abort is fail-closed consumed on
			// startup; it is never re-enabled as a free first-contact permission.
			if (doc.residents.some(r => r.firstContact?.reserved !== undefined && !activeFirstContacts.has(r.firstContact.reserved.token))) {
				await store.transact(null, draft => {
					for (const r of draft.residents) {
						if (r.firstContact?.reserved !== undefined && !activeFirstContacts.has(r.firstContact.reserved.token)) delete r.firstContact;
					}
				});
				doc = store.peek();
			}
			scanRetryCount = 0;
			for (const r of [...doc.residents, ...doc.members]) {
				if (r.desired !== 'active' || stopping.has(r.id) || flights.has(r.id) || queue.some(q => q.id === r.id)) continue;
				const readyRetry = servicesReady && r.failure?.code === 'unsupported' && r.failure.stage === 'preflight';
				const liveRetry = retryableFailure(r.failure) && host.live(r.id);
				if (readyRetry || liveRetry) { clearTimeout(timers.get(r.id)); timers.delete(r.id); }
				else if (timers.has(r.id) || (r.failure && !r.failure.nextAt && !legacyFailure(r.failure))) continue;
				if (!readyRetry && !liveRetry && r.failure?.nextAt > Date.now()) schedule(r, r.failure.nextAt - Date.now());
				else queue.push(r);
			}
			pump();
		} catch (error) {
			if (shutdown.signal.aborted) return;
			if (error?.code === 'unsupported') {
				// T94-S2: profileContext/store not ready yet is a real preflight
				// failure, not a silent no-op. Retry a bounded number of times and
				// leave a warn trail; later readiness can also trigger scan(true).
				if (scanRetryTimer === null && scanRetryCount < scanRetryDelays.length) {
					const delay = scanRetryDelays[scanRetryCount] + Math.floor(Math.random() * 50);
					scanRetryCount += 1;
					scanRetryTimer = setTimeout(() => {
						scanRetryTimer = null;
						void scan(true);
					}, delay);
					scanRetryTimer.unref?.();
				}
				return;
			}
			warn(error);
		}
	}
	function halt(id, reason) {
		let row;
		try { row = findId(store.peek(), id); } catch (error) { if (owned.has(id)) warn(error); }
		if (!row && !owned.has(id) && !flights.has(id)) return Promise.resolve();
		stopping.add(id);
		cancel(id);
		return (async () => {
			if (reason && row) {
				await store.transact(null, draft => {
					const r = findId(draft, id);
					if (r && r.desired !== 'deleted') revoke(r, reason);
				});
			}
			await release(id, reason !== 'retired');
		})();
	}
	function start() {
		if (started) fail('already-started');
		started = true;
		const on = (event, handler) => {
			const off = ctx.on?.(event, handler);
			if (typeof off === 'function') listeners.push(off);
		};
		on('workspace/session-stop', ({ sessionIds }) => Promise.all(sessionIds.map(id => halt(id))));
		// The archive callback runs under the workspace write queue. Never wait on it here.
		on('workspace/session-archived', ({ sessionId }) => { background(halt(sessionId, 'retired')); });
		on('workspace/session-deleted', ({ sessionIds }) => { for (const id of sessionIds) background(halt(id, 'deleted')); });
		on('agent/created', ({ agent }) => {
			// A Web follow(activate:true) may publish after our failed startup scan.
			// Never adopt or dispose its handle, and never block the host's announcement.
			if (!agent?.id?.startsWith(prefix) || flights.has(agent.id) || shutdown.signal.aborted) return;
			background(Promise.resolve().then(() => {
				const row = findId(store.peek(), agent.id);
				if (row?.desired === 'active' && retryableFailure(row.failure)) return clearRecovered(row, agent);
			}));
		});
		on('agent/disposed', ({ agent }) => {
			if (owned.get(agent.id)?.agent === agent) { owned.delete(agent.id); draining.delete(agent.id); }
		});
		on('agent/status', ({ agent, status }) => {
			if (status === 'idle' && draining.has(agent.id) && owned.get(agent.id)?.agent === agent) background(release(agent.id));
		});
		// Preset resolution may itself wait for loader settlement. Do not await it during apply.
		// Optional services must not prevent the rest of the plugin from starting.
		// Keep the root ctx as owner; the injection only signals readiness, and a
		// bounded fallback still reports missing services on older hosts.
		let initial;
		const waiting = typeof ctx.inject === 'function' && restoreServices.some(key => !ctx.get?.(key));
		initial = setTimeout(() => { void scan(); }, waiting ? retryDelays[0] : 0);
		initial.unref?.();
		if (waiting) ctx.inject(restoreServices, () => {
			if (shutdown.signal.aborted) return;
			clearTimeout(initial);
			initial = setTimeout(() => { void scan(true); }, 0);
			initial.unref?.();
		});
		return async () => {
			if (shutdown.signal.aborted) return;
			shutdown.abort();
			clearTimeout(initial);
			if (scanRetryTimer !== null) { clearTimeout(scanRetryTimer); scanRetryTimer = null; }
			for (const timer of timers.values()) clearTimeout(timer);
			timers.clear(); queue.length = 0;
			for (const off of listeners) off();
			await Promise.allSettled([...pending, ...[...flights.values()].map(f => f.promise)]);
			await Promise.all([...owned.keys()].map(id => release(id, true)));
			if (instances.get(ctx) === api) instances.delete(ctx);
		};
	}
	const api = {
		start, listResidents, resolveResident, assertDeliverable, assertNotResident, createResident, firstContactFor, firstContactReservedFor, reserveFirstContact, finalizeFirstContact, releaseFirstContact,
		resumeResident: (...params) => manage('resume', ...params), retireResident: (...params) => manage('retire', ...params),
		removeResident: (...params) => manage('remove', ...params), listMembers, registerMember, revokeMember,
		setMemberAuto: (args, exec, confirm) => memberAction(args, exec, confirm, false),
		resumeMember: (args, exec, confirm) => memberAction(args, exec, confirm, true),
	};
	instances.set(ctx, api);
	return api;
}
