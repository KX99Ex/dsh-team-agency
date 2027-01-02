// 0.10.2 Step 3c — default entry (v2 always active, no env flag), legacy 0.10.1
// surface removed, package/files/scripts/config cleaned, watchers start & dispose.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, inject, name } from "../lib/index.js";
import { v2HelpText } from "../lib/v2/status.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const TEST_ROOT = process.env.DSH_TA_V2_TEST_ROOT || os.tmpdir();
fs.mkdirSync(TEST_ROOT, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TEST_ROOT, "v2entry-"));
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// 1) default apply: no env flag needed; eight v2 tools only; no legacy routes/commands/files
// ---------------------------------------------------------------------------
{
	const home = path.join(ROOT, "home-default");
	fs.mkdirSync(home, { recursive: true });
	const registered = [];
	const disposers = [];
	const accessLog = [];
	const broken = () => { throw new Error("legacy surface must not be touched"); };
	const base = {
		agents: { get: () => undefined },
		sessionQuery: { async listSessions() { return []; }, async observeSession() { const e = new Error("not found"); e.name = "SessionPersistenceNotFoundError"; throw e; } },
		get: (serviceName) => { accessLog.push(`get:${serviceName}`); return undefined; },
		effect(fn, label) { const dispose = fn(); disposers.push({ label, dispose }); return () => { if (typeof dispose === "function") dispose(); }; },
		tools: { register(definition) { registered.push(definition); return () => {}; } },
		logger: { warn() {} },
		webServer: Object.assign(function webServer() { broken(); }, { route: broken, get: broken, post: broken, bind: broken }),
		commands: { register: broken, add: broken },
		settings: { get: broken, update: broken },
		sessionReferenceResolver: { resolve: broken },
	};
	const ctx = new Proxy(base, { get(target, prop, receiver) { if (prop !== "then") accessLog.push(`prop:${String(prop)}`); return Reflect.get(target, prop, receiver); } });
	const oldFlag = process.env.TEAM_AGENCY_V2;
	const oldHome = process.env.DSH_HOME;
	delete process.env.TEAM_AGENCY_V2;
	process.env.DSH_HOME = home;
	let runtime;
	try {
		runtime = await apply(ctx);
		await new Promise((resolve) => setImmediate(resolve));
	} finally {
		if (oldFlag === undefined) delete process.env.TEAM_AGENCY_V2; else process.env.TEAM_AGENCY_V2 = oldFlag;
		if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
	}
	const names = registered.map((d) => d.name).sort();
	const expected = ["team_agency_handoff", "team_agency_phone", "team_agency_roster", "team_agency_send", "team_agency_status", "team_agency_summon", "team_agency_task", "team_agency_team"];
	const watchdogDisposer = disposers.find((entry) => String(entry.label).includes("task-watchdog"));
	const contextDisposer = disposers.find((entry) => String(entry.label).includes("context-watch"));
	const runningBefore = { watchdog: runtime.watchdog?.running === true, context: runtime.contextWatcher?.running === true };
	if (watchdogDisposer !== undefined && typeof watchdogDisposer.dispose === "function") watchdogDisposer.dispose();
	if (contextDisposer !== undefined && typeof contextDisposer.dispose === "function") contextDisposer.dispose();
	const legacyAccess = accessLog.filter((entry) => /webServer|commands|settings|sessionReferenceResolver|forensics|policyStore|lifecycle|rotation|watchdogDisarm/i.test(entry));
	const legacyFiles = ["policy.json", "lifecycle.json", "watchdog-disarm.json", "legacy-import.json", "forensics"];
	check("v2-entry-default-apply: 无 TEAM_AGENCY_V2（默认）apply 走 v2：只注册 8 个 v2 工具（旧 rotate/recover/forensics/alerting/team_session 等不存在）；不触碰 webServer/commands/settings/sessionReferenceResolver 等旧面；不创建旧 policy.json/lifecycle.json/watchdog-disarm.json/legacy-import.json/forensics；apply 返回 runtime 且两 watcher 在 ctx.effect 启动（running=true），dispose 后 running=false",
		Array.isArray(registered) && JSON.stringify(names) === JSON.stringify(expected) && legacyAccess.length === 0
			&& legacyFiles.every((f) => !fs.existsSync(path.join(home, "team-agency", f)))
			&& name === "dsh-team-agency" && Array.isArray(inject) && inject.length === 3 && inject.includes("tools") && inject.includes("sessionQuery") && inject.includes("agents") && !inject.includes("sessionReferenceResolver")
			&& runtime !== undefined && runtime !== null && runningBefore.watchdog === true && runningBefore.context === true && watchdogDisposer !== undefined && contextDisposer !== undefined
			&& runtime.watchdog.running === false && runtime.contextWatcher.running === false);
}

// ---------------------------------------------------------------------------
// 2) static cleanup: only v2 + shared helpers remain; legacy modules/tests/scripts removed
// ---------------------------------------------------------------------------
{
	const libRoot = fs.readdirSync(path.join(REPO, "lib"), { withFileTypes: true });
	const libFiles = libRoot.filter((d) => d.isFile()).map((d) => d.name).sort();
	const libDirs = libRoot.filter((d) => d.isDirectory()).map((d) => d.name).sort();
	const v2Files = fs.readdirSync(path.join(REPO, "lib", "v2")).filter((n) => n.endsWith(".js")).sort();
	const oldLibs = ["client.js", "watchdog.js", "recovery.js", "policy-store.js", "lifecycle.js", "forensics.js", "messaging.js", "registration.js", "rotation.js", "handover.js", "team-tools.js", "team-ledger-tools.js", "read-surface.js", "legacy-import.js", "sections.js", "recover-shell.js", "host-adapter.js"];
	const testFiles = fs.readdirSync(path.join(REPO, "test")).sort();
	const expectedTests = ["v2-create-form.test.mjs", "v2-entry.test.mjs", "v2-migration.test.mjs", "v2-task-handoff.test.mjs", "v2-team-core.test.mjs", "v2-tools.test.mjs"];
	const oldTests = ["host-half.test.mjs", "client-half.test.mjs", "adaptation-030.test.mjs", "adaptation-040.test.mjs", "release-0101.test.mjs", "security-fixes.test.mjs", "lifecycle.test.mjs", "policy-migration.test.mjs", "summon-recover-shell.test.mjs", "agency-fork.test.mjs", "addressing.test.mjs", "ledger-io.test.mjs", "task-flow.test.mjs", "status-watch-f5.test.mjs"];
	check("v2-entry-cleanup-static: lib 顶层只留 index.js/shared.js/state-io.js + v2/（旧 39 个模块、client.js 全删）；v2 共 21 档（含 context-watch.js/migrate.js）；test 只留 6 个 v2 套件；旧根测试 host-half/client-half、旧 scripts/、dsh-open.cmd、register-protocol.ps1、verify-D.mjs 均不存在",
		JSON.stringify(libFiles) === JSON.stringify(["index.js", "shared.js", "state-io.js"]) && JSON.stringify(libDirs) === JSON.stringify(["v2"])
			&& v2Files.length === 21 && v2Files.includes("plugin.js") && v2Files.includes("context-watch.js") && v2Files.includes("migrate.js")
			&& oldLibs.every((f) => !fs.existsSync(path.join(REPO, "lib", f)))
			&& JSON.stringify(testFiles) === JSON.stringify(expectedTests)
			&& oldTests.every((f) => !fs.existsSync(path.join(REPO, f)))
			&& !fs.existsSync(path.join(REPO, "scripts")) && !fs.existsSync(path.join(REPO, "lib", "client.js"))
			&& !fs.existsSync(path.join(REPO, "verify-D.mjs")) && !fs.existsSync(path.join(REPO, "register-protocol.ps1")) && !fs.existsSync(path.join(REPO, "dsh-open.cmd")));
}

// ---------------------------------------------------------------------------
// 3) static entry/package/config: no env flag or legacy references; package 0.11.0;
//    exports/files/scripts only reference existing v2 targets
// ---------------------------------------------------------------------------
{
	const indexSource = fs.readFileSync(path.join(REPO, "lib", "index.js"), "utf8");
	const v2Source = fs.readdirSync(path.join(REPO, "lib", "v2")).filter((n) => n.endsWith(".js")).map((n) => fs.readFileSync(path.join(REPO, "lib", "v2", n), "utf8")).join("\n");
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
	const filesExist = (pkg.files ?? []).every((entry) => fs.existsSync(path.join(REPO, entry)));
	const exportsExist = Object.values(pkg.exports ?? {}).every((entry) => fs.existsSync(path.join(REPO, entry)));
	const testCommands = [...String(pkg.scripts?.["test:all"] ?? "").matchAll(/node\s+([^\s&]+)/g)].map((m) => m[1]);
	const expectedCommands = ["test/v2-team-core.test.mjs", "test/v2-tools.test.mjs", "test/v2-task-handoff.test.mjs", "test/v2-migration.test.mjs", "test/v2-create-form.test.mjs", "test/v2-entry.test.mjs"];
	const cordis = fs.readFileSync(path.join(REPO, "cordis.patch.yml"), "utf8");
	const oldScripts = ["test:fork", "test:refactor", "test:lifecycle", "test:release", "test:adaptation", "test:adaptation:040"].filter((key) => key in (pkg.scripts ?? {}));
	check("v2-entry-package-config: lib/index.js 直接 applyV2（无 TEAM_AGENCY_V2/旧 import/旧 sessionReferenceResolver）；lib/v2 无旧 flag 读取；package version=0.11.0、无 ./client export、无 dsh.client、files/exports 指向均存在、scripts 只保留 v2 套件（test/test:all/test:v2 列出同一组 6 个文件）；cordis.patch.yml 仍 insert team-agency/dsh-team-agency；旧 scripts 键不存在；help 不再称旧 0.10.1 机制/面板",
		indexSource.includes("applyV2") && !indexSource.includes("TEAM_AGENCY_V2") && !indexSource.includes("sessionReferenceResolver") && !indexSource.includes("policy-store") && !indexSource.includes("lifecycle")
			&& Buffer.byteLength(indexSource, "utf8") < 8000 && v2Source.split("TEAM_AGENCY_V2").length === 1
			&& pkg.version === "0.11.0" && pkg.main === "lib/index.js" && pkg.exports?.["./client"] === undefined && pkg.dsh?.client === undefined
			&& filesExist && exportsExist && !("dependencies" in pkg)
			&& JSON.stringify(testCommands) === JSON.stringify(expectedCommands) && oldScripts.length === 0
			&& JSON.stringify([...String(pkg.scripts?.test ?? "").matchAll(/node\s+([^\s&]+)/g)].map((m) => m[1])) === JSON.stringify(expectedCommands)
			&& JSON.stringify([...String(pkg.scripts?.["test:v2"] ?? "").matchAll(/node\s+([^\s&]+)/g)].map((m) => m[1])) === JSON.stringify(expectedCommands)
			&& cordis.includes("team-agency") && cordis.includes("dsh-team-agency")
			&& v2HelpText().includes("旧 0.10.1 工具/面板/路由已移除") && v2HelpText().includes("建队表单"));
}

const failed = checks.filter((entry) => !entry.ok);
for (const entry of failed) console.log(`FAIL: ${entry.label}`);
console.log(`V2 ENTRY TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
