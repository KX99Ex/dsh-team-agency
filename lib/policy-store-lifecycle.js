// One authoritative writer. Attaching a settings provider is not a migration.
import { DEFAULT_POLICY, POLICY_REASON_CORRUPT, POLICY_REASON_NOT_ACTIVE, POLICY_REASON_NO_REGISTER, POLICY_REASON_UNWRITABLE, normalizePolicy, policyIsAtDefaults, resolvePolicyFilePath } from "./policy-store.js";
import { decodePolicy } from "./policy-migration.js";
import { mutateCopy, readOptional, revision, serialQueue, stateError, withFileLock } from "./state-io.js";
import { describeError } from "./shared.js";

let PLUGIN_LABEL, POLICY_NAMESPACE, LEGACY_POLICY_NAMESPACE, PolicyConfig, writePolicyFileAtomic, POLICY_FILE_SCHEMA;
export function wirePolicyStoreLifecycle(extras) {
	({ PLUGIN_LABEL, POLICY_NAMESPACE, LEGACY_POLICY_NAMESPACE, PolicyConfig, writePolicyFileAtomic, POLICY_FILE_SCHEMA } = extras);
}

const closedView = () => structuredClone({ ...DEFAULT_POLICY, receiveMode: "reject" });
const trustKeys = ["receiveMode", "trustedSenders", "blockedSenders", "rememberTargets", "pairs"];
const hasTrust = view => trustKeys.some(k => revision(view[k]) !== revision(DEFAULT_POLICY[k]));

export function createPolicyStore(ctx) {
	const path = resolvePolicyFilePath();
	const enqueue = serialQueue();
	const handlers = new Set();
	let scope = null, legacyScope = null, legacyRefused = false, observed = false;
	let attachWarned = false, dataNotified = false, writeWarned = false, renameWarned = false;
	let authority = "file", health = "ok", generation = 0, publishing = false;
	let fileReason = path.ok ? null : path.reason;
	let disk = null, fileView = structuredClone(DEFAULT_POLICY), fileRevision = revision(null);
	const warn = text => ctx.logger?.warn?.(`${PLUGIN_LABEL}: ${text}`);
	const info = text => ctx.logger?.info?.(`${PLUGIN_LABEL}: ${text}`);
	function load() {
		if (!path.ok) return;
		try {
			const raw = readOptional(path.file);
			if (raw === null) return;
			disk = decodePolicy(raw);
			fileView = normalizePolicy(disk.policy);
			fileRevision = revision(raw);
			if (disk.foldedAt && !disk.authority) health = "needs-review";
		} catch (error) {
			health = "corrupt";
			fileReason = POLICY_REASON_CORRUPT;
			warn(`policy file ${path.file} is not valid JSON or schema (${describeError(error)}) — ${fileReason}`);
		}
	}
	load();

	function peek() {
		if (health !== "ok") return closedView();
		if (authority === "file") return structuredClone(fileView);
		try { return normalizePolicy(scope.get()); } catch { return closedView(); }
	}
	function snapshot() {
		let view;
		try { view = authority === "settings" && health === "ok" ? normalizePolicy(scope.get()) : peek(); }
		catch { return { view: closedView(), backend: authority, health: "unavailable", rev: null }; }
		return { view, backend: authority, health: !path.ok && authority === "file" ? "unavailable" : health,
			rev: authority === "file" ? fileRevision : revision([generation, view]) };
	}
	// Authority-sensitive operations (including unattended startup) must not act on
	// a cached grant after an independent process has committed a replacement.
	function authoritativeSnapshot() {
		const current = snapshot();
		if (current.health !== "ok" || current.backend !== "file") return current;
		try {
			if (revision(readOptional(path.file)) === fileRevision) return current;
		} catch { /* unknown durable state is not authorization */ }
		return { ...current, health: "revision-conflict", view: closedView(), rev: null };
	}
	function notify() {
		if (health === "ok" && !policyIsAtDefaults(peek())) dataNotified = true;
		for (const fn of handlers) {
			try { fn(); } catch (error) { warn(`policy attach handler failed (${describeError(error)})`); }
		}
	}
	function onAttach(fn) {
		if (typeof fn !== "function") return;
		handlers.add(fn);
		if (scope) notify();
	}
	function get() {
		if (!scope) attachFrom(ctx);
		const view = peek();
		if (!dataNotified && handlers.size && health === "ok" && !policyIsAtDefaults(view)) {
			dataNotified = true;
			notify();
		}
		return view;
	}
	function placement() {
		if (health === "needs-review" || health === "detached") return { kind: "blocked", reason: health };
		if (authority === "settings") return { kind: "service" };
		if (disk && fileReason === null) return { kind: "file", file: path.file };
		if (observed && path.ok && !fileReason) return { kind: "memory", pendingFile: path.file };
		return observed ? { kind: "memory", reason: POLICY_REASON_NO_REGISTER, also: fileReason } : { kind: "memory", reason: fileReason ?? POLICY_REASON_NOT_ACTIVE };
	}
	function placementLine() {
		const p = placement();
		if (p.kind === "blocked") return `⚠ 存储：${p.reason}（写入暂停；禁止自动合并）`;
		if (p.kind === "service") return `存储：设置服务（${POLICY_NAMESPACE} 命名空间）`;
		if (p.kind === "file") return `存储：文件 ${p.file}`;
		if (p.pendingFile) return `存储：尚无数据（首次写入会落盘到 ${p.pendingFile}）`;
		return `⚠ 存储：仅进程内存（重启即失）—— 原因：${p.reason}${p.also != null ? `；另：${p.also}` : ""}`;
	}
	function teamsSourceLabel() {
		const p = placement();
		if (p.kind === "blocked") return p.reason;
		if (p.kind === "service") return `设置 ${POLICY_NAMESPACE} 的 teams 键`;
		return p.kind === "file" ? `文件 ${p.file} 的 teams 键` : "进程内存的 teams 键（重启即失）";
	}

	function checkWritable() {
		if (health === "corrupt") warn(`policy file was judged corrupt at load — 拒绝写入，该文件**未被覆盖**`);
		if (health !== "ok") throw stateError(health);
		if (authority === "file" && !path.ok) throw stateError("no-home");
	}
	function nextView(current, mutate) {
		const draft = mutateCopy(current, mutate);
		if (Object.keys(draft).some(k => !Object.hasOwn(DEFAULT_POLICY, k))) throw stateError("unknown-key");
		return normalizePolicy(draft);
	}
	function transact(expectedRev, mutate, changedKeys) {
		if (!scope) attachFrom(ctx);
		const owner = generation;
		return enqueue(async () => {
			checkWritable();
			if (owner !== generation) throw stateError("authority-changed");
			if (authority === "settings") {
				const before = snapshot();
				if (before.health !== "ok") throw stateError(before.health);
				if (expectedRev != null && expectedRev !== before.rev) throw stateError("revision-conflict");
				const next = nextView(before.view, mutate);
				const keys = changedKeys ?? Object.keys(next).filter(k => revision(next[k]) !== revision(before.view[k]));
				if (keys.length) await scope.update(Object.fromEntries(keys.map(k => [k, next[k]])));
				if (owner !== generation) throw stateError("authority-changed");
				const committed = snapshot();
				if (committed.health !== "ok" || keys.some(k => revision(committed.view[k]) !== revision(next[k]))) throw stateError("revision-conflict");
				return committed;
			}
			try {
				return await withFileLock(path.file, async () => {
					const raw = readOptional(path.file);
					const actual = revision(raw);
					const doc = raw === null ? null : decodePolicy(raw);
					if (doc?.foldedAt && !doc.authority) throw stateError("needs-review");
					if ((disk && !doc) || revision(disk?.authority ?? null) !== revision(doc?.authority ?? null)) {
						health = "needs-review";
						throw stateError("authority-changed");
					}
					if (actual !== fileRevision) {
						// A different writer committed. Refresh read access but never replay an old replacement patch.
						disk = doc;
						fileView = normalizePolicy(doc?.policy);
						fileRevision = actual;
						if (changedKeys) throw stateError("revision-conflict");
					}
					if (expectedRev != null && expectedRev !== actual) throw stateError("revision-conflict");
					const current = normalizePolicy(doc?.policy);
					const next = nextView(current, mutate);
					if (!changedKeys && revision(current) === revision(next)) return snapshot();
					const target = { ...doc, schema: POLICY_FILE_SCHEMA, savedAt: new Date().toISOString(), foldedAt: doc?.foldedAt ?? null, policy: { ...doc?.policy, ...next } };
					const text = `${JSON.stringify(target, null, 2)}\n`;
					decodePolicy(text);
					checkWritable();
					if (generation !== owner || authority !== "file") throw stateError("authority-changed");
					publishing = true;
					await writePolicyFileAtomic(path.file, text, message => {
						if (!renameWarned) ctx.logger?.warn?.(message);
						renameWarned = true;
					});
					disk = target;
					fileRevision = revision(text);
					fileView = next;
					fileReason = null;
					renameWarned = writeWarned = false;
					return snapshot();
				});
			} catch (error) {
				if (error.code === "needs-review" || error.code === "invalid-policy" || error.code === "invalid-authority" || error instanceof SyntaxError) health = "needs-review";
				if (/^E[A-Z]+$/u.test(error.code ?? "") || error.code === "unsafe-file") {
					fileReason = POLICY_REASON_UNWRITABLE;
					if (!writeWarned) warn(`policy file write failed (${describeError(error)}) — 文件不可写，保留最后成功的快照`);
					writeWarned = true;
				}
				throw error;
			} finally { publishing = false; }
		});
	}
	// Compatibility-only replacement. Two callers cannot successfully overwrite the same revision.
	function update(patch) {
		if (!scope) attachFrom(ctx);
		const expected = snapshot().rev;
		const changes = structuredClone(patch);
		return transact(expected, draft => Object.assign(draft, changes), Object.keys(changes));
	}

	// Only migrate the old namespace inside the SAME settings provider, never across backends.
	async function migrateLegacyPolicy() {
		if (!legacyScope) return legacyRefused ? "legacy namespace refused (register failed)" : "no legacy namespace";
		const old = legacyScope;
		let legacy;
		try { legacy = normalizePolicy(old.get()); } catch (error) {
			warn(`legacy namespace "${LEGACY_POLICY_NAMESPACE}" could not be read (${describeError(error)}) — 本次未迁移`);
			return "legacy read failed";
		}
		if (!hasTrust(legacy)) return "no legacy data";
		if (health !== "ok" || authority !== "settings") return "needs-review";
		const current = snapshot();
		if (hasTrust(current.view)) {
			info(`legacy policy namespace "${LEGACY_POLICY_NAMESPACE}" still holds data; kept untouched (current namespace already in use)`);
			return "kept (current namespace in use)";
		}
		try {
			await transact(current.rev, draft => { for (const k of trustKeys) draft[k] = legacy[k]; }, trustKeys);
			if (old !== legacyScope || revision(legacy) !== revision(normalizePolicy(old.get()))) throw stateError("legacy-changed");
			await old.update(Object.fromEntries(trustKeys.map(k => [k, structuredClone(DEFAULT_POLICY[k])])));
			info(`migrated policy from legacy namespace "${LEGACY_POLICY_NAMESPACE}"`);
			return "migrated";
		} catch (error) {
			warn(`legacy policy migration failed (legacy data left in place): ${describeError(error)}`);
			return "failed";
		}
	}
	function attachFrom(owner) {
		if (scope || publishing) return;
		const settings = owner.get?.("settings");
		if (!settings) return;
		observed = true;
		if (typeof settings.register !== "function") return;
		const register = ns => settings.register(ns, PolicyConfig, { base: structuredClone(DEFAULT_POLICY) });
		try { scope = register(POLICY_NAMESPACE); } catch (error) {
			if (!attachWarned) warn(`settings register failed (${describeError(error)}) — ${placementLine()}`);
			attachWarned = true;
			return;
		}
		try { legacyScope = register(LEGACY_POLICY_NAMESPACE); legacyRefused = false; } catch (error) {
			legacyRefused = true;
			warn(`legacy namespace "${LEGACY_POLICY_NAMESPACE}" unavailable (${describeError(error)}) — 旧命名空间的信任数据不会自动迁移`);
		}
		const current = scope;
		const id = ++generation;
		if (health === "detached") health = "ok";
		if (health === "ok" && !disk?.authority) {
			if (!disk) authority = "settings";
			else {
				try {
					const serviceView = normalizePolicy(scope.get());
					if ((!policyIsAtDefaults(serviceView) && revision(fileView) !== revision(serviceView)) || (legacyScope && hasTrust(normalizePolicy(legacyScope.get())))) health = "needs-review";
				} catch { health = "needs-review"; }
			}
		}
		info(`policy store attached to settings namespace "${POLICY_NAMESPACE}"`);
		owner.effect(() => () => {
			if (scope !== current) return;
			generation++;
			scope = legacyScope = null;
			attachWarned = false;
			if (authority === "settings" && health === "ok") health = "detached";
			info("settings scope released with its owner fiber — no backend transfer");
		}, "team-agency: policy store settings scope");
		// Let the immediate handlers enqueue their writes first. The chain-tail
		// rearm must see the committed watchdogs, never the pre-write array.
		void Promise.resolve().then(() => generation === id && migrateLegacyPolicy()).then(outcome => enqueue(() => {
			if (generation !== id) return;
			info(`post-attach policy chain finished — authority: ${health === "ok" ? authority : health}; legacy migration: ${outcome}`);
			notify();
		})).catch(error => warn(`post-attach policy chain failed: ${describeError(error)}`));
	}
	attachFrom(ctx);
	if (!scope && !attachWarned) {
		warn(`settings not active at activation (${observed ? "no register()" : "not yet active"}) — ${path.ok ? `落点：文件后端 ${path.file}` : path.reason}`);
		attachWarned = true;
		if (typeof ctx.inject === "function") ctx.inject(["settings"], attachFrom);
		else warn("ctx.inject unavailable — 依赖首次工具调用时的惰性重试兜底");
	}
	return { get, peek, snapshot, authoritativeSnapshot, update, transact, migrateLegacyPolicy, placement, placementLine, teamsSourceLabel, onAttach };
}
