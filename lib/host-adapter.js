// rc.1 surfaces only. Never create a workspace, drive an Agent, or copy approval settings.
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { revision, stateError } from './state-io.js';
import { installTeamSessionModelSelection } from './team-session-creation.js';

const text = s => typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 512 && !/[\x00-\x1f]/u.test(s);
const empty = items => Array.isArray(items) && items.length === 0;
const ordinary = header => header && header.origin !== 'subagent' && header.origin !== 'side' && !header.delegationDepth;
const requireMethods = (value, ...keys) => {
	if (keys.some(k => typeof value?.[k] !== 'function')) throw stateError('unsupported');
	return value;
};
function modelPair(value) {
	if (!text(value?.provider) || !text(value.model)) throw stateError('model-unverified');
	return { provider: value.provider, model: value.model, ...(text(value.reasoningEffort) ? { reasoningEffort: value.reasoningEffort } : {}) };
}
function fingerprint(dir, scope) {
	if (!text(dir) || !path.isAbsolute(dir)) throw stateError('workspace-unavailable');
	const physical = realpathSync.native(dir);
	const stat = statSync(physical, { bigint: true });
	if (!stat.isDirectory() || path.relative(physical, dir)) throw stateError('workspace-unavailable');
	// The data granting startup cannot be under any writable workspace resource.
	const rel = path.relative(physical, path.join(scope.dir, 'data', 'dsh-team-agency'));
	if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)) throw stateError('unsafe-workspace');
	return { path: physical, dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs) };
}
export function quiet(agent) {
	return agent?.status === 'idle' && empty(agent.inbox?.nextStep) && empty(agent.inbox?.nextTurn);
}

export function hostAdapter(ctx) {
	// A not-yet-active Cordis service is undefined. Reading ctx[name] instead
	// would throw "without inject" on the very startup path we must retry.
	const service = name => ctx.get?.(name);
	// Access through root ctx so the owner is the plugin, never the calling Agent.
	const agents = () => requireMethods(ctx.agents, 'get');
	const registry = () => requireMethods(service('workspaceRegistry'), 'get', 'resolveBySession');
	const presets = () => requireMethods(service('agentPresets'), 'resolve', 'mount', 'acquireScope', 'presetForSession');
	const live = id => agents().get(id);
	function caller(exec) {
		const a = exec?.agent;
		if (!text(a?.id) || a.session?.header?.id !== a.id || !ordinary(a.session.header) || live(a.id) !== a || exec.signal?.aborted) throw stateError('invalid-caller');
		return a.id;
	}
	function permission(session) {
		const serviceApi = requireMethods(service('permissionPresets'), 'resolve', 'current');
		try {
			const name = session ? serviceApi.current(session) : serviceApi.defaultPreset;
			if (!text(name) || name === 'custom') throw stateError('permission-unverified');
			const { sandbox, approval } = serviceApi.resolve(name);
			if (!['read-only', 'workspace-write'].includes(sandbox) || approval !== 'ask') throw stateError('permission-unverified');
			return { sandbox, approval };
		} catch { throw stateError('permission-unverified'); }
	}
	function workspace(workspaceId, scope) {
		if (!text(workspaceId)) throw stateError('workspace-required');
		const reg = registry();
		const ws = reg.get(workspaceId);
		if (!ws || ws.id !== workspaceId) throw stateError('workspace-not-found');
		const env = requireMethods(reg.environments, 'require', 'mainDirectory');
		if (!Array.isArray(reg.archivedSessionIds)) throw stateError('unsupported');
		try {
			const environmentId = ws.defaultEnvironmentId;
			const record = env.require(environmentId);
			if (!text(environmentId) || record.id !== environmentId || !Array.isArray(record.resources) || !record.resources.length || record.resources.length > 32) throw stateError('workspace-unavailable');
			const ordered = record.resources.map(resource => fingerprint(resource.kind === 'dir' ? resource.path : null, scope));
			const mainDirectory = env.mainDirectory(environmentId);
			if (!text(mainDirectory) || !path.isAbsolute(mainDirectory) || path.relative(mainDirectory, ordered[0].path)) throw stateError('workspace-unavailable');
			return { ws, resources: ordered.map(x => x.path), binding: { workspaceId, environmentId, mainDirectory, resourcesDigest: revision(ordered) } };
		} catch (error) {
			if (error.code === 'unsafe-workspace') throw error;
			throw stateError('workspace-unavailable');
		}
	}
	function checkWorkspace(row, scope, attached = true) {
		const result = workspace(row.workspaceId, scope);
		if (Object.entries(result.binding).some(([key, value]) => value !== row[key])) throw stateError('workspace-changed');
		const reg = registry();
		if (reg.archivedSessionIds.includes(row.id)) throw stateError('archived');
		const existing = reg.resolveBySession(row.id);
		if (attached ? existing?.id !== row.workspaceId : existing != null) throw stateError('workspace-mismatch');
		return result;
	}
	async function plan(args, scope) {
		if (!text(args.workspaceId)) throw stateError('workspace-required');
		if (Object.keys(args).some(k => !['name', 'workspaceId', 'preset', 'provider', 'model'].includes(k))) throw stateError('invalid-arguments');
		requireMethods(agents(), 'create', 'resume', 'turnBoundaryOf');
		requireMethods(service('workingDirectory'), 'get', 'host');
		requireMethods(service('sessionQuery'), 'observeSession');
		const { ws, binding, resources } = workspace(args.workspaceId, scope);
		requireMethods(ws, 'attachSession', 'detachSession');
		if (args.preset !== undefined && !text(args.preset)) throw stateError('preset-unverified');
		const preset = (await presets().resolve(args.preset))?.id;
		if (!text(preset) || (args.preset !== undefined && args.preset !== preset)) throw stateError('preset-unverified');
		const model = modelPair(args.provider === undefined && args.model === undefined ? service('agentDefaultModel')?.currentSelection?.() : args);
		return { ...binding, resources, permission: permission(), preset, model };
	}
	function checkHeader(header, row) {
		if (!ordinary(header) || header.id !== row.id || header.cwd !== row.mainDirectory || !Number.isSafeInteger(header.createdAt)
			|| header.createdAt <= 0 || (row.headerCreatedAt && row.headerCreatedAt !== header.createdAt)) throw stateError('session-mismatch');
	}
	function verify(agent, row, idle = false) {
		if (agent?.id !== row.id) throw stateError('session-mismatch');
		checkHeader(agent.session?.header, row);
		const cwd = requireMethods(service('workingDirectory'), 'get', 'host');
		if (cwd.get(agent.session) !== row.mainDirectory || cwd.host(agent.session) != null) throw stateError('workspace-changed');
		if (presets().presetForSession(agent.session) !== row.preset) throw stateError('preset-changed');
		if (revision(permission(agent.session)) !== revision(row.permission)) throw stateError('permission-changed');
		if (revision(modelPair(agent.model?.current?.() ?? agent.options)) !== revision(row.model)) throw stateError('model-changed');
		if (idle && (!quiet(agent) || requireMethods(agents(), 'turnBoundaryOf').turnBoundaryOf(agent.session)?.openTurnStartSeq !== null)) throw stateError('pending-inbox');
	}
	async function observe(row, signal) {
		const query = requireMethods(service('sessionQuery'), 'observeSession');
		const obs = await query.observeSession(row.id, { projectionMode: 'all', signal });
		if (!obs) throw stateError('session-not-found');
		requireMethods(obs, Symbol.dispose);
		try {
			checkHeader(obs.header, row);
			const values = obs.projections?.values;
			if (values?.agentPreset !== row.preset) throw stateError('preset-changed');
			if (!values.modelSelection || !Object.hasOwn(values.modelSelection, 'next')) throw stateError('model-unverified');
			if (values.modelSelection.next !== null && revision(modelPair(values.modelSelection.next)) !== revision(row.model)) throw stateError('model-changed');
			// turnBoundary is a host-only projection on rc.1: verify it on the unpublished Agent.
			if (values.workingDirectory != null && values.workingDirectory !== row.mainDirectory) throw stateError('workspace-changed');
			if ((values.turnBoundary && values.turnBoundary.openTurnStartSeq !== null) || !empty(values.inbox?.['next-step']) || !empty(values.inbox?.['next-turn'])
				|| (obs.persistedEventCount != null && obs.cursor + 1 > obs.persistedEventCount)) throw stateError('pending-inbox');
		} finally { obs[Symbol.dispose](); }
	}
	async function acquire(row, create, signal, fence, beforeStart, stage = () => {}) {
		stage('preset');
		const api = presets();
		if ((await api.resolve(row.preset))?.id !== row.preset) throw stateError('preset-changed');
		const lease = await api.acquireScope(row.preset);
		requireMethods(lease, Symbol.asyncDispose);
		try {
			const check = () => {
				if (signal.aborted) throw stateError('cancelled');
				fence();
				if (live(row.id)) throw stateError('live-external');
			};
			check();
			const options = {
				signal, agentOptions: { ...row.model },
				setup: async (agentCtx, agent) => {
					stage('setup');
					check();
					const mounted = await api.mount(agentCtx, row.preset);
					if (mounted?.id !== row.preset) throw stateError('preset-changed');
					installTeamSessionModelSelection(agentCtx, row.model);
					const commit = () => { stage('commit'); check(); verify(agent, row, true); };
					commit();
					return { commit };
				},
			};
			beforeStart?.();
			stage(create ? 'create' : 'resume');
			return create
				? await agents().create({ ...options, sessionId: row.id, meta: { cwd: row.mainDirectory, agentPreset: row.preset } })
				: await requireMethods(agents(), 'resume').resume({ ...options, resumeSessionId: row.id });
		} finally {
			// Never let a lease-release exception hide a successfully acquired handle.
			try { await lease[Symbol.asyncDispose](); } catch { ctx.logger?.warn?.('team-agency: preset lease release failed'); }
		}
	}
	function memberPlan(id, handle, scope) {
		const a = live(id);
		if (!a || handle?.agent !== a || typeof handle.dispose !== 'function') throw stateError('creation-unverified');
		const { binding } = workspace(registry().resolveBySession(id)?.id, scope);
		const row = { id, ...binding, headerCreatedAt: a.session.header.createdAt, permission: permission(a.session),
			preset: presets().presetForSession(a.session), model: modelPair(a.model?.current?.() ?? a.options) };
		verify(a, row);
		checkWorkspace(row, scope);
		return row;
	}
	return { caller, live, plan, memberPlan, verify, observe, checkWorkspace, acquire, registry, permission };
}
