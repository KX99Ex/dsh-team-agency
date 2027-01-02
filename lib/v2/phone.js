// 0.10.2 v2 team_agency_phone: out-of-team direct message by session id.
//
// Authorization lives ONLY in the new auth-v2.json store:
//   - persisted pair (both directions) or sender grant (recipient remembered the
//     sender) -> deliver without asking;
//   - otherwise ask the live receiver via userQuestions with four choices:
//     allow once / always allow (remember sender) / pair (bidirectional) / deny;
//   - no confirm service, timeout, error, unknown answer or deny -> refused
//     (default deny). There is no block option and legacy policy auth is ignored.
// Cold targets are resumed before the receiver dialog so the dialog runs on the
// live receiving agent; when no confirm service exists the target is not woken.

import { askDialog, preview, wellFormed } from "../shared.js";

const ALLOW_LABELS = new Set(["允许", "接收"]);
const ALWAYS_LABELS = new Set(["始终允许", "总是接收该会话"]);
const PAIR_LABELS = new Set(["配对", "配对：双向免确认"]);
const REJECT_LABELS = new Set(["拒绝", "拒绝并屏蔽该会话"]);

export const PHONE_AUTH_DIALOG_ID = "phone-auth";
export const PHONE_AUTH_OPTIONS = Object.freeze([
	{ label: "允许", description: "仅本次允许；下次发送仍需确认" },
	{ label: "始终允许", description: "记住该发送方：今后该发送方发往目标会话的消息免确认" },
	{ label: "配对", description: "建立配对：双方今后互发免确认" },
	{ label: "拒绝", description: "不授予，本次不发送（不提供屏蔽选项）" },
]);

function fail(code, message) {
	return { ok: false, error: { code, message }, results: [], delivered: 0, refused: 0 };
}

function validatePhoneArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "phone 参数必须是对象。" } };
	const allowed = new Set(["sessionId", "message"]);
	const unknown = Object.keys(args).filter((key) => !allowed.has(key));
	if (unknown.length > 0) return { error: { code: "invalid-args", message: `team_agency_phone 只接受 sessionId（单个）与 message；不接受字段：${unknown.join("、")}（不支持广播/数组/任务/屏蔽）。` } };
	if (typeof args.sessionId !== "string" || args.sessionId.trim() === "") return { error: { code: "invalid-args", message: "phone 需要单个目标 sessionId（非空字符串）。" } };
	if (typeof args.message !== "string" || args.message.trim() === "") return { error: { code: "invalid-args", message: "phone 需要非空 message 正文。" } };
	return { value: { sessionId: args.sessionId.trim(), message: args.message } };
}

/**
 * Strictly extract the normalized userQuestions answer into allow/always/pair/denied.
 * This is a single-question dialog: the answer batch must contain EXACTLY ONE
 * item (answers.length === 1), that item must carry the exact expected question
 * id, and selected must be exactly ONE recognized label. Duplicate/conflicting
 * answers for the same id, extra unknown/mixed items, missing ids, non-array
 * selected, empty or multi-select answers are all denied (default deny, zero
 * grant write, zero wake, zero delivery).
 */
export function parsePhoneAnswer(answer) {
	const list = Array.isArray(answer?.answers) ? answer.answers : null;
	if (list === null) return { kind: "denied", detail: "答卷缺少 answers 数组；默认拒绝" };
	if (list.length !== 1) return { kind: "denied", detail: `单问 phone 授权答卷必须恰含 1 项（收到 ${list.length} 项；重复/多余/矛盾一律默认拒绝，未写 grant、未唤醒、未投递）` };
	const item = list[0];
	if (item === null || typeof item !== "object" || Array.isArray(item) || item.id !== PHONE_AUTH_DIALOG_ID) {
		return { kind: "denied", detail: "答卷问题 id 非本次 phone-auth 授权问题（或条目格式非法）；默认拒绝" };
	}
	const selected = Array.isArray(item?.selected) ? item.selected : [];
	if (selected.length !== 1) {
		return { kind: "denied", detail: selected.length === 0 ? "用户在确认框未选择（默认拒绝）" : `答案不是单一选项（${selected.join("、")}）；默认拒绝` };
	}
	const pick = selected[0];
	if (ALLOW_LABELS.has(pick)) return { kind: "allow" };
	if (ALWAYS_LABELS.has(pick)) return { kind: "always" };
	if (PAIR_LABELS.has(pick)) return { kind: "pair" };
	if (pick === undefined || !REJECT_LABELS.has(pick)) return { kind: "denied", detail: `用户未授予（未识别选项：${String(pick)}）；默认拒绝` };
	return { kind: "denied", detail: `用户选择「${pick}」：不授予，本次不发送` };
}

async function askPhoneAuth({ userQuestions, agent, senderId, targetId, text, signal, timeoutMs }) {
	const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 180000;
	const controller = new AbortController();
	let timedOut = false;
	let aborted = false;
	let timer;
	const timeoutPromise = new Promise((_resolve, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
			reject(Object.assign(new Error(`确认框 ${limit}ms 内未确认（默认拒绝）`), { code: "PHONE_AUTH_TIMEOUT" }));
		}, limit);
	});
	let forward;
	const abortPromise = new Promise((_resolve, reject) => {
		forward = () => {
			aborted = true;
			controller.abort();
			reject(Object.assign(new Error("确认已取消（调用方 signal 已 abort），默认拒绝"), { code: "PHONE_AUTH_ABORTED" }));
		};
		if (signal?.aborted) forward();
		else signal?.addEventListener?.("abort", forward, { once: true });
	});
	// The phone authorization dialog runs BEFORE any cold-target wake-up and is
	// bound to the CALLER's live root agent (request.agent) when supplied, so the
	// host routes it to the agent-scoped waterfall the Web UI answerer listens
	// on. It must never bind the target agent (the target may be cold): the
	// dialog does not require the target to be live. Deny/timeout/abort/unknown
	// answer must not resume a cold target and must not deliver anything. If the
	// caller agent cannot be resolved, the original neutral ask is kept (real
	// host: no global answerer -> default deny, still no wake).
	const timeoutDetail = `确认框 ${limit}ms 内未确认（默认拒绝；迟到答案已忽略）`;
	const abortedDetail = "确认已取消（调用方 signal 已 abort；迟到答案已忽略）";
	try {
		const answerRequest = askDialog(userQuestions, {
			questions: [{
				id: PHONE_AUTH_DIALOG_ID,
				header: "跨会话消息请求",
				question: wellFormed(`发送方会话 ${senderId} 请求通过 phone 向目标会话 ${targetId} 发送消息，是否允许？`),
				detail: wellFormed([
					`被联系的目标会话：${targetId}（此确认框显示在发送方会话 ${senderId} 的宿主对话框界面；允许后才会唤醒冷目标并投递消息）。`,
					`消息预览：`,
					preview(text, 300),
					"",
					"允许 = 仅本次向目标会话发送；始终允许 = 记住发送方（今后该发送方发给目标会话的消息免确认）；配对 = 双向免确认；拒绝 = 不授予、本次不发送。",
					"默认拒绝：无确认服务、超时、未识别答案或拒绝都拒发；不提供屏蔽选项。",
				].join("\n")),
				options: PHONE_AUTH_OPTIONS.map((option) => ({ ...option })),
			}],
			...(agent === undefined ? {} : { agent }),
			signal: controller.signal,
		});
		const answer = await Promise.race([answerRequest, timeoutPromise, abortPromise]);
		if (timedOut || aborted || controller.signal.aborted || signal?.aborted) {
			return { kind: "denied", detail: timedOut ? timeoutDetail : abortedDetail };
		}
		const parsed = parsePhoneAnswer(answer);
		if (parsed.kind === "denied") {
			return parsed;
		}
		return parsed;
	} catch (error) {
		if (timedOut || error?.code === "PHONE_AUTH_TIMEOUT") return { kind: "denied", detail: timeoutDetail };
		if (aborted || signal?.aborted || error?.code === "PHONE_AUTH_ABORTED") return { kind: "denied", detail: "确认已取消（调用方 signal 已 abort），默认拒绝" };
		return { kind: "denied", detail: `确认失败（${error?.message ?? error}），默认拒绝` };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener?.("abort", forward);
	}
}

/**
 * Execute team_agency_phone. Returns { ok, results:[{sessionId,status,reason?,detail?,via?,auth?,mode?}], delivered, refused, error? }.
 */
export async function runPhone({ authStore, delivery, args, sender, userQuestions, agent, signal, timeoutMs = 180000 } = {}) {
	const validated = validatePhoneArgs(args);
	if (validated.error !== undefined) return fail(validated.error.code, validated.error.message);
	const input = validated.value;
	if (typeof sender !== "string" || sender.trim() === "") return fail("invalid-caller", "无法确定发送者会话（exec.agent.id 缺失）。");
	if (input.sessionId === sender) return fail("self", "phone 不能发送给当前会话自己。");
	if (authStore === undefined || typeof authStore.checkAuthorization !== "function" || typeof authStore.addSenderGrant !== "function" || typeof authStore.addPair !== "function") return fail("unsupported", "新授权存储（auth-v2）未注入。");
	if (delivery === undefined || typeof delivery.ensureLive !== "function" || typeof delivery.enqueue !== "function") return fail("unsupported", "投递层未注入。");

	const results = [];
	const refused = (reason, detail) => {
		results.push({ sessionId: input.sessionId, status: "refused", reason, ...(detail === undefined ? {} : { detail }) });
	};

	let persisted;
	try {
		persisted = await authStore.checkAuthorization(sender, input.sessionId);
	} catch (error) {
		return fail(error?.code ?? "auth-v2-corrupt", `读取新授权文件失败（fail-closed，未唤醒目标、未发送）：${error?.message ?? error}`);
	}
	const wantDialog = persisted?.allowed !== true;
	if (wantDialog && (userQuestions === undefined || userQuestions === null || typeof userQuestions.ask !== "function")) {
		refused("auth-unavailable", "确认服务（userQuestions）不可用：新授权未授予，默认拒绝（未唤醒目标、未发送）。");
		return finish(results, input.sessionId);
	}

	let authVia = persisted?.allowed === true ? persisted.via ?? "grant" : null;
	if (wantDialog) {
		const choice = await askPhoneAuth({ userQuestions, agent, senderId: sender, targetId: input.sessionId, text: input.message, signal, timeoutMs });
		if (choice.kind === "denied") {
			refused("auth-denied", choice.detail);
			return finish(results, input.sessionId);
		}
		if (choice.kind === "always") {
			try {
				await authStore.addSenderGrant(sender, input.sessionId);
			} catch (error) {
				refused("auth-store-error", `授权已选择「始终允许」但写入 auth-v2 失败（默认拒绝、未发送）：${error?.message ?? error}`);
				return finish(results, input.sessionId);
			}
			authVia = "sender";
		} else if (choice.kind === "pair") {
			try {
				await authStore.addPair(sender, input.sessionId);
			} catch (error) {
				refused("auth-store-error", `授权已选择「配对」但写入 auth-v2 失败（默认拒绝、未发送）：${error?.message ?? error}`);
				return finish(results, input.sessionId);
			}
			authVia = "pair";
		} else {
			authVia = "once";
		}
	}

	// Only now (authorized) wake/resume the target if it is cold, then re-validate
	// the live target and any persisted grant before enqueueing.
	const stillLive = await delivery.ensureLive(input.sessionId, { signal });
	if (stillLive?.ok !== true) {
		refused(stillLive?.reason ?? "target-changed", stillLive?.detail ?? "授权后目标会话不可用");
		return finish(results, input.sessionId);
	}
	const liveAgent = stillLive.agent;
	const actualId = liveAgent?.id ?? liveAgent?.session?.header?.id ?? liveAgent?.session?.id;
	if (actualId !== input.sessionId) {
		refused("resume-id-mismatch", `恢复后实际 id=${String(actualId)}（预期 ${input.sessionId}）`);
		return finish(results, input.sessionId);
	}
	if (choice_was_persisted(authVia)) {
		const again = await authStore.checkAuthorization(sender, input.sessionId).catch(() => ({ allowed: false }));
		if (again?.allowed !== true) {
			refused("auth-changed", "授权复验失败（auth-v2 未找到对应 grant）");
			return finish(results, input.sessionId);
		}
	}
	const enq = delivery.enqueue(liveAgent, { senderId: sender, text: input.message, kind: "phone" });
	if (enq.status === "delivered") {
		results.push({ sessionId: input.sessionId, status: "delivered", mode: enq.mode, auth: authVia ?? "grant" });
	} else {
		refused(enq.reason ?? "enqueue-failed", enq.detail ?? "入队失败");
	}
	return finish(results, input.sessionId);
}

function choice_was_persisted(via) {
	return via === "pair" || via === "sender";
}

function finish(results, sessionId) {
	const delivered = results.filter((entry) => entry.status === "delivered").length;
	const refusedCount = results.length - delivered;
	return { ok: delivered > 0, results, delivered, refused: refusedCount, sessionId };
}

export function formatPhoneResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.error !== undefined) return `phone 发送失败 [${result.error.code}]：${result.error.message}`;
	const lines = [`phone ${result.delivered > 0 ? "发送完成" : "发送失败"}：已投递 ${result.delivered} / 拒绝 ${result.refused}`];
	for (const entry of result.results) {
		if (entry.status === "delivered") {
			const how = entry.mode === "steer" ? "目标正在运行，消息将在步边界注入当前回合" : "目标空闲，已唤醒目标会话并作为新回合处理";
			const via = entry.auth === "pair" ? "配对" : entry.auth === "sender" ? "始终允许（记住发送方）" : entry.auth === "once" ? "允许（仅本次）" : "新授权";
			lines.push(`- delivered 会话 ${entry.sessionId}：已投递（授权：${via}；${how}）`);
		} else {
			lines.push(`- refused 会话 ${entry.sessionId}：reason=${entry.reason}${entry.detail ? `（${entry.detail}）` : ""}`);
		}
	}
	return lines.join("\n");
}
