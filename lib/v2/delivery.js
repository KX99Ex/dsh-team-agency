// 0.10.2 v2 shared delivery layer (used by send / phone / later task notices).
//
// Cold target wake-up follows the E1 host probe contract (DSH 0.4.0-rc.1):
//   observeSession(id, {projectionMode:"all"}) -> header + projections.values
//   agentPreset  = projections.values.agentPreset (fallback header.agentPreset)
//   provider/model = projections.values.modelSelection.lastUsed
//   resume = agents.resume({ resumeSessionId, agentOptions, setup: mount(preset) })
// Single-flight merges concurrent resumes by session id. A SessionAlreadyOwnedError
// is not a failure when the session is already live in agents.get(id) (deliver to
// the live agent); otherwise it is a refused target. Resume failure only reports
// an error: never reassigns a role, never retries another session.

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { localStamp, wellFormed } from "../shared.js";

function deliveryError(code, message) {
	return Object.assign(new Error(message), { code });
}

function isAlreadyOwned(error) {
	return error?.name === "SessionAlreadyOwnedError" || /already owned by an active write handle/i.test(String(error?.message ?? ""));
}

function mapResumeError(error) {
	if (error?.name === "SessionPersistenceNotFoundError") return "session-not-found";
	if (error?.name === "SessionPersistenceCorruptionError") return "session-corrupt";
	if (error?.name === "SessionAlreadyOwnedError") return "resume-already-owned";
	if (typeof error?.code === "string" && error.code !== "") return error.code;
	return "resume-failed";
}

// R3: a delivery must never wake or enqueue into a session whose workspace
// directory is missing or not a directory. Checked BEFORE ensureLive/resume.
function checkWorkspaceUsable(cwd) {
	if (typeof cwd !== "string" || cwd === "") return { ok: false, reason: "workspace-unavailable", detail: "目标会话记录缺少 cwd，无法确认工作区可用" };
	let stat;
	try {
		stat = statSync(cwd);
	} catch (error) {
		return { ok: false, reason: "workspace-unavailable", detail: `目标会话工作区目录不可用：${cwd}（${error?.code ?? error?.message ?? error}）` };
	}
	if (!stat.isDirectory()) return { ok: false, reason: "workspace-unavailable", detail: `目标会话工作区不是目录：${cwd}` };
	return { ok: true };
}

export function createDeliveryLayer(options = {}) {
	const agents = options.agents;
	const sessionQuery = options.sessionQuery;
	const resolveAgentPresets = () => options.agentPresets ?? (typeof options.get === "function" ? options.get("agentPresets") : undefined);
	const resolveDefaultModel = () => options.defaultModel ?? (typeof options.get === "function" ? options.get("agentDefaultModel") : undefined);
	const now = options.now ?? (() => Date.now());
	const inflight = new Map();

	function liveAgent(sessionId) {
		try {
			return typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
		} catch {
			return undefined;
		}
	}

	async function readResumeParams(sessionId, { signal } = {}) {
		const agentPresets = resolveAgentPresets();
		if (typeof sessionQuery?.observeSession !== "function") throw deliveryError("resume-unavailable", "宿主 sessionQuery.observeSession 不可用，无法读取冷会话恢复参数");
		if (typeof agentPresets?.resolve !== "function" || typeof agentPresets?.mount !== "function") throw deliveryError("resume-unavailable", "宿主 agentPresets.resolve/mount 不可用，无法恢复冷会话");
		if (typeof agents?.resume !== "function") throw deliveryError("resume-unavailable", "宿主 agents.resume 不可用，无法恢复冷会话");
		let obs;
		try {
			obs = await sessionQuery.observeSession(sessionId, { projectionMode: "all", ...(signal === undefined ? {} : { signal }) });
		} catch (error) {
			throw deliveryError(mapResumeError(error), `读取会话记录失败：${error?.message ?? error}`);
		}
		if (obs === null || typeof obs !== "object") throw deliveryError("resume-params-unavailable", "会话记录为空");
		try {
			const values = obs.projections?.values ?? {};
			const header = obs.header ?? {};
			const presetName = typeof values.agentPreset === "string" && values.agentPreset !== "" ? values.agentPreset : header.agentPreset;
			if (typeof presetName !== "string" || presetName === "") throw deliveryError("resume-params-unavailable", "会话记录缺少 agentPreset");
			let presetId = presetName;
			try {
				const resolved = await agentPresets.resolve(presetName);
				if (typeof resolved?.id === "string" && resolved.id !== "") presetId = resolved.id;
			} catch (error) {
				throw deliveryError("preset-unavailable", `preset 解析失败（${presetName}）：${error?.message ?? error}`);
			}
			const selection = values.modelSelection ?? {};
			const defaultModel = resolveDefaultModel();
			const chosen = selection.lastUsed ?? selection.next ?? (typeof defaultModel?.currentSelection === "function" ? defaultModel.currentSelection() : undefined) ?? null;
			const provider = chosen?.provider;
			const model = chosen?.model;
			if (typeof provider !== "string" || provider === "" || typeof model !== "string" || model === "") {
				throw deliveryError("resume-params-unavailable", "会话记录缺少 modelSelection.lastUsed（provider/model）");
			}
			const agentOptions = { provider, model };
			if (typeof chosen?.reasoningEffort === "string" && chosen.reasoningEffort !== "") agentOptions.reasoningEffort = chosen.reasoningEffort;
			return { presetId, agentOptions, cwd: header.cwd };
		} finally {
			try { obs[Symbol.dispose]?.(); } catch { /* lease disposal is best effort */ }
		}
	}

	async function doResume(sessionId, { signal } = {}) {
		const params = await readResumeParams(sessionId, { signal });
		const workspace = checkWorkspaceUsable(params.cwd);
		if (!workspace.ok) throw deliveryError(workspace.reason, workspace.detail);
		const agentPresets = resolveAgentPresets();
		const setup = async (agentCtx) => {
			await agentPresets.mount(agentCtx, params.presetId);
		};
		const handle = await agents.resume({ resumeSessionId: sessionId, agentOptions: params.agentOptions, setup });
		return handle?.agent ?? handle;
	}

	/** Ensure a target agent is live; merge concurrent resumes by session id. */
	async function ensureLive(sessionId, { signal } = {}) {
		if (typeof sessionId !== "string" || sessionId === "") return { ok: false, reason: "invalid-session", detail: "session id 非法" };
		const existing = liveAgent(sessionId);
		if (existing !== undefined && existing !== null) {
			const workspace = checkWorkspaceUsable(existing?.session?.header?.cwd);
			if (!workspace.ok) return workspace;
			return { ok: true, agent: existing, resumed: false };
		}
		let flight = inflight.get(sessionId);
		if (flight === undefined) {
			const started = doResume(sessionId, { signal });
			flight = started.then(
				(value) => { if (inflight.get(sessionId) === flight) inflight.delete(sessionId); return value; },
				(error) => { if (inflight.get(sessionId) === flight) inflight.delete(sessionId); throw error; },
			);
			inflight.set(sessionId, flight);
		}
		try {
			const agent = await flight;
			const actualId = agent?.id ?? agent?.session?.header?.id ?? agent?.session?.id;
			if (actualId !== sessionId || typeof agent?.followup !== "function" || typeof agent?.steer !== "function") {
				return { ok: false, reason: "resume-id-mismatch", detail: `恢复后实际会话 id=${String(actualId)}（预期 ${sessionId}）` };
			}
			const registered = liveAgent(sessionId);
			if (registered !== undefined && registered !== null && registered !== agent) {
				if (registered?.id === sessionId) return { ok: true, agent: registered, resumed: true };
				return { ok: false, reason: "resume-id-mismatch", detail: "agents.get 返回了不同的活动代理" };
			}
			return { ok: true, agent, resumed: true };
		} catch (error) {
			if (isAlreadyOwned(error)) {
				const live = liveAgent(sessionId);
				if (live !== undefined && live !== null) return { ok: true, agent: live, resumed: false, alreadyOwned: true };
			}
			const reason = mapResumeError(error);
			return { ok: false, reason, detail: String(error?.message ?? error) };
		}
	}

	function buildRelayMessage({ senderId, text, kind, teamName, fromRole, at = undefined }) {
		const when = at instanceof Date ? at : new Date(at ?? now());
		const stamp = localStamp(when);
		let banner;
		let footer;
		if (kind === "team") {
			banner = `📨 [团队消息 · 团队 ${teamName} · 来自角色 ${fromRole}（会话 ${senderId}）· ${stamp}]`;
			footer = `（如需回复，请调用 team_agency_send：team=${teamName}，role=${fromRole}；不要用 session id 寻址。）`;
		} else {
			banner = `📨 [跨会话消息 · 来自会话 ${senderId} · ${stamp}]`;
			footer = `（如需回复，请调用 team_agency_phone：sessionId=${senderId}。）`;
		}
		return {
			id: `v2-${randomUUID()}`,
			role: "user",
			source: { kind: "agent-message", form: "relay", senderSessionId: senderId },
			content: [{ type: "text", text: wellFormed(`${banner}\n\n${text}\n\n${footer}`) }],
		};
	}

	/**
	 * running -> steer (step-boundary inject); otherwise -> followup (new turn).
	 * Optional synchronous pre-enqueue validation (`beforeEnqueue`): called right
	 * before steer/followup; returning {allow:false, reason, detail} refuses the
	 * delivery without touching the agent (used by task start under its store lock).
	 */
	function enqueue(agent, { senderId, text, kind, teamName, fromRole, at = undefined, beforeEnqueue = undefined }) {
		if (agent === null || typeof agent !== "object" || typeof agent.steer !== "function" || typeof agent.followup !== "function") {
			return { status: "refused", reason: "no-agent", detail: "目标代理不可用（缺少 steer/followup）" };
		}
		if (typeof beforeEnqueue === "function") {
			let verdict;
			try {
				verdict = beforeEnqueue();
			} catch (error) {
				return { status: "refused", reason: "pre-enqueue-failed", detail: `入队前校验失败：${error?.message ?? error}` };
			}
			if (verdict !== undefined && verdict !== null && verdict.allow === false) {
				return { status: "refused", reason: verdict.reason ?? "pre-enqueue-rejected", detail: verdict.detail ?? "入队前校验拒绝" };
			}
		}
		const running = agent.status === "running";
		const message = buildRelayMessage({ senderId, text, kind, teamName, fromRole, at });
		try {
			if (running) agent.steer(message);
			else agent.followup(message);
		} catch (error) {
			return { status: "refused", reason: "enqueue-failed", detail: String(error?.message ?? error) };
		}
		return { status: "delivered", mode: running ? "steer" : "followup", messageId: message.id };
	}

	return {
		ensureLive,
		enqueue,
		buildRelayMessage,
		readResumeParams,
		get inflightCount() { return inflight.size; },
	};
}
