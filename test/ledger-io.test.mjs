// F2 定向测试：LedgerSnapshot / 同物理路径写锁 / 并发分号 / 归档 claim / 跨队隔离 / 损坏拒写。
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decisionRow, ledgerTransitionGate, tasksRow } from "../lib/ledger.js";
import { appendDecisionLedger, appendTaskLedger, LEDGER_ARCHIVE_BODY_MARKER, ledgerLockPath, readLedgerSnapshot } from "../lib/ledger-io.js";
import { archiveBlackboard } from "../lib/team-tools.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const root = await mkdtemp(path.join(os.tmpdir(), "dsh-agency-ledger-io-"));
const makeTeam = async (name) => {
	const dir = path.join(root, "team", name);
	await mkdir(dir, { recursive: true });
	return { name, workspace: root, dir, tasks: path.join(dir, "tasks.md"), decisions: path.join(dir, "decisions.md") };
};
const archiveText = (lines) => ["# 黑板归档 · fixture", "- 团队：fixture", LEDGER_ARCHIVE_BODY_MARKER, ...lines].join("\n") + "\n";
const pointer = (file, archiveName) => `> 归档指针：${file}.md 第 1..1 行（共 1 行）已搬至 archive/${archiveName}（世代 g1；只搬不删；该归档文件只写一次）`;
const iso = (seq) => `2026-01-01T00:00:0${seq}.000Z`;
const dec = (seq, body, author = "session-a") => decisionRow(seq, iso(seq), author, body);
const task = (seq, kind, taskId, body = kind, author = "session-a") => tasksRow(seq, iso(seq), author, kind, taskId, body);
const exists = async (file) => { try { await stat(file); return true; } catch { return false; } };

try {
	// 1) 基本快照形状 + 活跃/归档并集
	{
		const team = await makeTeam("snap-dec");
		await mkdir(path.join(team.dir, "archive"), { recursive: true });
		await writeFile(path.join(team.dir, "archive", "decisions-g1-L1-L1.md"), archiveText([dec(1, "归档裁决")]), "utf8");
		await writeFile(team.decisions, `${pointer("decisions", "decisions-g1-L1-L1.md")}\n${dec(2, "活跃裁决")}\n`, "utf8");
		const snapshot = await readLedgerSnapshot(team.decisions);
		check("A81-snapshot-shape: canonicalPath/kind/live/archiveBodies/maxSeq/maxTask/byTask/issues 形状齐备，活跃 ∪ 归档 seq 连续", snapshot.kind === "decisions" && snapshot.canonicalPath === path.resolve(team.decisions) && snapshot.live.exists === true && snapshot.archiveBodies.length === 1 && snapshot.maxSeq === 2 && snapshot.maxTask === 0 && typeof snapshot.byTask === "object" && Array.isArray(snapshot.rows) && Array.isArray(snapshot.issues) && snapshot.issues.length === 0 && snapshot.rows.map((row) => row.seq).join(",") === "1,2");
	}
	// 2) 归档里的 claim 让 done 通过迁移表门（旧实现只扫活跃正文 ⇒ 误拒）
	{
		const team = await makeTeam("archived-claim");
		await mkdir(path.join(team.dir, "archive"), { recursive: true });
		await writeFile(path.join(team.dir, "archive", "tasks-g1-L1-L2.md"), archiveText([task(1, "plan", "t-5", "旧任务"), task(2, "claim", "t-5", "接活")]), "utf8");
		await writeFile(team.tasks, `${pointer("tasks", "tasks-g1-L1-L2.md")}\n${task(3, "block", "t-5", "卡住")}\n`, "utf8");
		const snapshot = await readLedgerSnapshot(team.tasks);
		const gateWithSnapshot = ledgerTransitionGate({ kind: "done", task: "t-5", body: "完成", rows: snapshot.rows });
		const oldGateActiveOnly = ledgerTransitionGate({ kind: "done", task: "t-5", body: "完成", fileText: snapshot.live.text });
		const doneOut = await appendTaskLedger({ file: team.tasks, kind: "done", taskArg: "t-5", text: "完成", author: "session-a", gateOn: true });
		const after = await readLedgerSnapshot(team.tasks);
		check("A81-archived-claim-done: 归档里的 claim 被 LedgerSnapshot 计入 ⇒ 迁移表门放行 done（旧活跃正文口径会误拒）；写入后 byTask/rows 可见 done", oldGateActiveOnly.ok === false && gateWithSnapshot.ok === true && doneOut.ok === true && after.issues.length === 0 && after.rows.some((row) => row.task === "t-5" && row.kind === "done"));
	}
	// 3) 同文不同队不串档：两份活跃正文逐字相同，archive 各自不同
	{
		const teamA = await makeTeam("same-text-a");
		const teamB = await makeTeam("same-text-b");
		await mkdir(path.join(teamA.dir, "archive"), { recursive: true });
		await mkdir(path.join(teamB.dir, "archive"), { recursive: true });
		const live = `${task(1, "plan", "t-1", "同文活跃计划")}\n`;
		await writeFile(teamA.tasks, live, "utf8");
		await writeFile(teamB.tasks, live, "utf8");
		await writeFile(path.join(teamA.dir, "archive", "tasks-g1-L1-L1.md"), archiveText([task(2, "plan", "t-9", "A 队旧任务")]), "utf8");
		await writeFile(path.join(teamB.dir, "archive", "tasks-g1-L1-L1.md"), archiveText([task(2, "plan", "t-4", "B 队旧任务")]), "utf8");
		const snapA = await readLedgerSnapshot(teamA.tasks);
		const snapB = await readLedgerSnapshot(teamB.tasks);
		const planA = await appendTaskLedger({ file: teamA.tasks, kind: "plan", text: "A 新任务", author: "session-a" });
		const planB = await appendTaskLedger({ file: teamB.tasks, kind: "plan", text: "B 新任务", author: "session-a" });
		check("A81-archive-same-text-different-teams: 活跃正文相同的两队各按自己 archive 分号（A t-10 / B t-5），不按正文内容串队", snapA.maxTask === 9 && snapB.maxTask === 4 && planA.task === "t-10" && planB.task === "t-5" && snapA.archiveBodies[0].name === "tasks-g1-L1-L1.md");
	}
	// 4) 并发 plan 不重号/不重 seq
	{
		const team = await makeTeam("parallel-plan");
		const results = await Promise.all(Array.from({ length: 16 }, (_, index) => appendTaskLedger({ file: team.tasks, kind: "plan", text: `并行任务 ${index}`, author: `session-${index}` })));
		const ok = results.filter((entry) => entry.ok === true);
		const ids = [...new Set(ok.map((entry) => entry.task))].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
		const seqs = [...new Set(ok.map((entry) => entry.seq))].sort((a, b) => a - b);
		const snapshot = await readLedgerSnapshot(team.tasks);
		check("A81-parallel-plan-unique: 同进程 16 个并发 plan 全部成功、task 号 t-1..t-16 与 seq 1..16 唯一且文件行数一致", ok.length === 16 && ids.length === 16 && ids[0] === "t-1" && ids[15] === "t-16" && seqs.length === 16 && seqs[15] === 16 && snapshot.rows.length === 16 && snapshot.issues.length === 0 && !(await exists(ledgerLockPath(team.tasks))));
	}
	// 5) 并发 decisions seq 唯一
	{
		const team = await makeTeam("parallel-dec");
		const results = await Promise.all(Array.from({ length: 12 }, (_, index) => appendDecisionLedger({ file: team.decisions, author: `session-${index}`, text: `并发裁决 ${index}` })));
		const ok = results.filter((entry) => entry.ok === true);
		const seqs = [...new Set(ok.map((entry) => entry.seq))].sort((a, b) => a - b);
		const snapshot = await readLedgerSnapshot(team.decisions);
		check("A81-parallel-decision-unique: 12 个并发 decisions 追加 seq 1..12 唯一、行数正确、锁文件已清理", ok.length === 12 && seqs.length === 12 && seqs[11] === 12 && snapshot.rows.length === 12 && snapshot.maxSeq === 12 && snapshot.issues.length === 0);
	}
	// 6) 真实 archiveBoard + 确认框外并发追加：不丢行、归档/锁共用同路径
	{
		const team = await makeTeam("archive-append");
		await writeFile(team.tasks, [task(1, "plan", "t-1", "旧1"), task(2, "plan", "t-2", "旧2"), task(3, "claim", "t-1", "旧3")].join("\n") + "\n", "utf8");
		let appendedDuringConfirm = null;
		const archived = await archiveBlackboard({
			team, file: "tasks", keepTail: 1, now: Date.parse("2026-01-02T00:00:00.000Z"), exec: { agent: { id: "session-a" } },
			confirm: async () => {
				appendedDuringConfirm = await appendTaskLedger({ file: team.tasks, kind: "plan", text: "确认期间追加的新任务", author: "session-a" });
				return { confirmed: true };
			},
		});
		const snapshot = await readLedgerSnapshot(team.tasks);
		const live = await readFile(team.tasks, "utf8");
		check("A81-archive-append-same-lock: 确认框在锁外；确认期间 append 成功且归档提交时并入尾部（新任务不丢、归档行逐字在 archive、锁清理）", archived.lines !== undefined && appendedDuringConfirm?.ok === true && snapshot.issues.length === 0 && snapshot.maxTask === 3 && snapshot.byTask["t-3"]?.[0]?.kind === "plan" && live.includes("确认期间追加的新任务") && snapshot.archiveBodies.length === 1 && snapshot.archiveBodies[0].rows.length === 2 && !(await exists(ledgerLockPath(team.tasks))));
	}
	// 7) 尾行破损：拒写 + 零写入
	{
		const team = await makeTeam("tail-damage");
		const before = `${dec(7, "手工补写的行")}`; // 故意不带末尾换行
		await writeFile(team.decisions, before, "utf8");
		const out = await appendDecisionLedger({ file: team.decisions, author: "session-a", text: "补一行" });
		const snapshot = await readLedgerSnapshot(team.decisions);
		check("A81-tail-damage-refuse: 尾行未换行 ⇒ snapshot issue tail-unterminated，append 拒绝且文件逐字节未变（只读诊断）", snapshot.issues.some((entry) => entry.code === "tail-unterminated") && out.error?.includes("尾行未以换行结束") === true && out.error?.includes("拒绝写入") === true && (await readFile(team.decisions, "utf8")) === before);
	}
	// 8) 同 seq 异文/缺归档/坏归档：拒写 + 只读诊断
	{
		const team = await makeTeam("corrupt");
		await mkdir(path.join(team.dir, "archive"), { recursive: true });
		await writeFile(path.join(team.dir, "archive", "tasks-g1-L1-L1.md"), archiveText([task(1, "plan", "t-8", "归档 A")]), "utf8");
		await writeFile(team.tasks, `${task(1, "plan", "t-1", "活跃同号异文")}\n`, "utf8");
		const conflict = await readLedgerSnapshot(team.tasks);
		const beforeConflict = await readFile(team.tasks, "utf8");
		const refused = await appendTaskLedger({ file: team.tasks, kind: "plan", text: "不应写入", author: "session-a" });
		const afterConflictRefusal = await readFile(team.tasks, "utf8");
		await writeFile(path.join(team.dir, "archive", "tasks-g1-L1-L1.md"), "损坏归档，没有正文标记\n", "utf8");
		const corrupt = await readLedgerSnapshot(team.tasks);
		const beforeCorruptRefusal = await readFile(team.tasks, "utf8");
		const refused2 = await appendTaskLedger({ file: team.tasks, kind: "plan", text: "不应写入", author: "session-a" });
		const afterCorruptRefusal = await readFile(team.tasks, "utf8");
		await writeFile(team.tasks, `${pointer("tasks", "tasks-g9-L9-L9.md")}\n`, "utf8");
		const beforeMissingRefusal = await readFile(team.tasks, "utf8");
		const missing = await readLedgerSnapshot(team.tasks);
		const refused3 = await appendTaskLedger({ file: team.tasks, kind: "plan", text: "不应写入", author: "session-a" });
		const afterMissingRefusal = await readFile(team.tasks, "utf8");
		check("A81-corrupt-refuse: 同 seq 异文(seq-conflict)、归档缺正文标记(archive-corrupt)、指针缺页(missing-archive) 均产生 issue 并拒绝写入，文件未被追加", conflict.issues.some((entry) => entry.code === "seq-conflict") && refused.error !== undefined && afterConflictRefusal === beforeConflict && corrupt.issues.some((entry) => entry.code === "archive-corrupt") && refused2.error !== undefined && afterCorruptRefusal === beforeCorruptRefusal && missing.issues.some((entry) => entry.code === "missing-archive") && refused3.error !== undefined && afterMissingRefusal === beforeMissingRefusal);
	}
	// 9) 同 seq 同文的归档中断副本只算一次；普通坏行仍按旧口径不判死
	{
		const team = await makeTeam("dedupe-identical");
		await mkdir(path.join(team.dir, "archive"), { recursive: true });
		const row = task(1, "plan", "t-2", "同一条账");
		await writeFile(path.join(team.dir, "archive", "tasks-g1-L1-L1.md"), archiveText([row]), "utf8");
		await writeFile(team.tasks, `${pointer("tasks", "tasks-g1-L1-L1.md")}\n${row}\n${task(2, "plan", "t-3", "正常下一行")}\n`, "utf8");
		const snapshot = await readLedgerSnapshot(team.tasks);
		const next = await appendTaskLedger({ file: team.tasks, kind: "plan", text: "新任务", author: "session-a" });
		check("A81-identical-archive-copy-once: 同 seq 同文只算一次（不报 seq-conflict、rows 不重复），maxTask 继续 3 ⇒ 下一条 t-4", snapshot.issues.length === 0 && snapshot.rows.filter((entry) => entry.seq === 1).length === 1 && snapshot.rows.length === 2 && next.ok === true && next.task === "t-4");
	}
	// 10) 异常锁只诊断不盲删
	{
		const team = await makeTeam("stale-lock");
		await writeFile(team.decisions, `${dec(1, "已有行")}\n`, "utf8");
		const lock = ledgerLockPath(team.decisions);
		await writeFile(lock, "external-holder", "utf8");
		const before = await readFile(team.decisions, "utf8");
		const out = await appendDecisionLedger({ file: team.decisions, author: "session-a", text: "锁占用时不应写入" });
		check("A81-lock-busy-no-steal: 既有锁文件存在 ⇒ 等待后报台账写锁被占用（ELOCKED 文案），不删/不抢锁、台账逐字节未变", out.error?.includes("台账写锁被占用") === true && (await readFile(team.decisions, "utf8")) === before && (await readFile(lock, "utf8")) === "external-holder");
	}
} finally {
	await rm(root, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nF2 LEDGER TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
