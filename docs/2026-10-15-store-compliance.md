# 上架合规档 —— dsh-team-agency 0.11.0（DSH STORE 契约 · v2-only 现状）

> 本档最初为 DSH STORE 的自动检查要求（Node/DSH 兼容范围、依赖/权限/外部服务与失败边界、运行文件固定清单）而建，现按 **0.11.0 最终形态**更新：v2 运行时是唯一宿主实现，旧 0.10.1 模块/客户端/旧测试已从仓库删除；历史设计文档仍保留在 `docs/` 供追溯。
>
> 行号/字节按 **2027-01-02 的 0.11.0 工作树**（规范化 LF 字节实测）。
>
> **版本说明**：`0.10.2` 为开发期版本（从未发布），其全部改动与后置修复并入 **0.11.0**（首个 v2-only 正式版）；文中旧称 0.10.2 处均指该开发期版本。

## 一、兼容范围

| 项 | 声明 | 落点 |
| --- | --- | --- |
| Node.js | `>=22` | `package.json` `engines.node` |
| DSH（宿主） | `engines.dsh: ">=0.4.0-rc.1"`；peer：`@deepseek-ai/dsh-tools` 匹配 `^0.4.0-rc.1`（及旧候选范围），`@deepseek-ai/cordis ^4.0.1` | `package.json`；v2 使用 rc.1 的 `ctx.tools.register`、`ctx.effect`、`ctx.inject`、`ctx.systemPrompt.section()`、`sessionProjections.getProjections`、`sessionQuery.observeSession`、`userQuestions.ask` 等公开接口 |
| 模块形态 | ESM（`"type":"module"`），宿主入口 `lib/index.js`（`apply` / `inject` / `name`） | `package.json` `main` / `exports`：`.`、`./cordis.patch.yml`、`./package.json` |
| 浏览器半边 | **无**：`lib/client.js`、`./client` export、`dsh.client` 注入配置、旧面板/HTTP 路由全部移除 | `package.json`；`test/v2-entry.test.mjs` 静态检查 |
| 默认行为 | 不需要 `TEAM_AGENCY_V2`（flag 已移除）；`apply(ctx)` 直接 `applyV2(ctx)` | `lib/index.js` |

## 二、依赖与打包

| 类别 | 内容 |
| --- | --- |
| **运行时 npm 依赖** | **零**（`dependencies` 不存在；旧 `schemastery` 使用点随旧入口删除） |
| **宿主提供的包** | `@deepseek-ai/dsh-tools`（`defineTool`）、`@deepseek-ai/cordis`（插件框架）；不在本仓安装/打包 |
| **开发/测试依赖** | 零；6 个纯 Node 测试脚本（无测试框架、无 prepare/build 脚本、无构建产物） |
| **`files` 白名单** | `lib` · `cordis.patch.yml` · `LICENSE` · `LICENSE-MITNC` · `README.md` · `CHANGELOG.md` · `docs`（scripts/dsh-open.cmd/register-protocol.ps1 已删且不在清单） |
| **`cordis.patch.yml`** | 只 `insert` 本包一行：`id: team-agency` / `name: 'dsh-team-agency'`（`session-reference` 由桌面宿主自带，不重复插入） |
| **`scripts`** | `test` / `test:all` / `test:v2` 均列出同一组 6 个 v2 套件；另 `test:migration` / `test:form` / `test:entry` |

## 三、权限与外部服务

| 面 | 行为 | 证据 |
| --- | --- | --- |
| 网络 | **零**：无 `fetch`/`http`/`https`/`net`/WebSocket 导入，不发起任何请求 | `lib/index.js`、`lib/v2/*.js` 的导入面（仅 node 内置 + `@deepseek-ai/dsh-tools` + 相对 v2/shared） |
| 子进程 | **零**：无 `child_process`/`spawn`/`exec`；`scripts/` 旧 CLI 已删 | 同上 |
| 文件系统（写） | 只写新文件：`$DSH_HOME/team-agency/` 下 `teams-v2.json`、`auth-v2.json`、`duty-snapshots-v2.json`；`<teamRoot>/` 下 `tasks-v2.jsonl`、`handoff-v2.jsonl`、`handoff/`、`blocks-v2.json`（及各自 `.lock`/原子临时文件）。首次迁移只读旧 `policy.json` 并原子写 `teams-v2.json`；不写回旧 policy | `lib/v2/*.js`、`lib/v2/migrate.js` |
| 旧数据 | 旧 `policy.json` 仅在 `teams-v2.json` 不存在时被只读一次用于迁移；已有 `teams-v2.json` 时不再读。旧 `tasks.md`、`decisions.md`、`roster.md`、`handoff-*.md`、旧 `blocks/watchdogs` 一律不读不写不删；旧授权 pairs/trustedSenders/rememberTargets/blocks 不迁移（`auth-v2.json` 从空开始） | `lib/v2/migrate.js`、`test/v2-migration.test.mjs` |
| 宿主服务（可选，缺失降级） | `ctx.agents` / `ctx.sessionQuery`（必需注入）；`ctx.get("userQuestions")`（建队表单、删除确认、phone 授权：无服务即拒绝，不创建/不删除/不发送）、`ctx.get("compaction")?.config`（context watch 压缩策略，不可得用默认 0.9/32768）、`ctx.get("sessionProjections")` 或 `ctx.sessionProjections`（活动会话实时压力，回退 `observeSession`）、`ctx.get("systemPrompt")`（role duty 注入，缺失则仅存档）、`workspaceRegistry`/`agentPresets`/`agentDefaultModel`/`sessionTitle`（summon，缺失时报错不建会话） | `lib/v2/plugin.js`、`team-admin.js`、`duty.js`、`context-watch.js`、`summon.js` |
| 定时器 | 仅两个 runtime 内部轮询：task watchdog（默认每周期/轮询，`watchdogPollIntervalMs`，timer unref）与 context watch（`contextWatchPollIntervalMs` 默认 30000ms，unref）；`applyV2` 在 `ctx.effect` 启动、dispose 清理；无旧 lifecycle/forensics/watchdog-disarm 定时器 | `lib/v2/watchdog.js`、`context-watch.js`、`plugin.js` |

## 四、失败边界（摘要）

- 迁移写前校验：teamRoot 唯一性在 `<workspace>/team/<name>` 映射后检查（共享 workspace 不同队名映射到不同根可迁移；映射后同根 fail-closed）；coordinator 必须非空缺；在任角色必须恰有一条与 current 匹配的未关闭 history，vacant 不得有未关闭 history，current 不得为空白/未 trim；最终文档再过 v2 读取同款严格 shape 校验；失败→`invalid-legacy-team` 等且不写 `teams-v2.json`（不产毒化文件）。迁移发布用 **hard-link no-replace**（`linkSync(tmp, target)`；目标已存在→EEXIST：丢弃 tmp、返回 already-initialized、保留先提交者的 teams-v2 字节/UUID；无 exists→rename 覆盖窗口；并发回归 `v2-migrate-concurrent-no-replace`）。
- 存储损坏 fail-closed：`teams-v2.json`（`store-corrupt`）、`auth-v2.json`（`auth-v2-corrupt`）、`duty-snapshots-v2.json`、`tasks-v2.jsonl`（`tasks-v2-corrupt`）、`handoff-v2.jsonl`（`handoff-corrupt`）、`blocks-v2.json`（`blocks-v2-corrupt`）；解析器严格校验字段/时间戳/引用关系，不猜测。旧 `policy.json` 损坏时不写 `teams-v2.json`（`invalid-legacy-policy`/`invalid-legacy-team`）。
- 原子写：`teams-v2.json`/授权/快照经 tmp + fsync + rename；task/handoff 日志经“旧内容+新行 → 临时文件 wx → 单次 write 全字节校验（短写抛 `short-write`）→ fsync → close → rename”，失败只清理临时文件、原日志字节不变。handoff 正文文件同样校验短写。
- 删除：`team_agency_team delete` 经宿主 `userQuestions` 人工确认（`确认删除/取消`；独立超时/abort/迟到忽略），确认期任何团队变更→`team-changed` 零删除；teamRoot 旧文件不删。
- 建队表单：`team_agency_team create` 经宿主 `userQuestions` 三问（团队名/teamRoot/上下文模式；rc.1 自由文本题 + 模式选项）；取消/无确认服务/超时/abort/迟到/异常答卷 → `confirmation-denied`/`invalid-args`，零创建。
- 建队表单跳过/建议与 teamRoot 恒推荐（t-3）：留空/跳过某题（`selected=[]` 且 `custom` 空/缺失/纯空白）= 采用该题 coordinator 建议值（name/teamRoot/contextMode）；有非空手填或有效单选 → 用户答案覆盖建议；跳过且无建议 → `invalid-args` 零创建（name/teamRoot 必填；contextMode 不默认 compact）。三题 detail 含「留空/跳过则使用建议值；没有建议值请填写」。**teamRoot 题恒有推荐值**：args `teamRoot` 建议优先；否则由 caller live root agent `session.header.cwd`（须非空绝对路径）推导 `<cwd>/team/<团队名>`（手填团队名优先），root 题 detail 展示自动推导值与留空说明；无 cwd 且无 teamRoot 建议 → 弹表单前 `invalid-args`（不调用 askDialog、ask 0 次、不弹裸填 root 表单、零创建）。重复/未知/混入/矛盾仍拒绝，取消/超时/迟到/abort 零创建不变。
- 建队表单 mode 题 selected 严格（t-4）：`selected` 只允许空或恰一个有效选项（compact / handoff-alert）；多选（含重复）、未知标签或未知+有效混选一律 `invalid-args` 零创建，**即使同时手填 custom**（先校验 selected 再应用 custom 优先）；合法「单选+custom 覆盖」（单选项合法且 custom 合法则按 custom）保留，空 selected 的 custom/建议值路径不变。缺题是 `confirmation-denied` 且文案写「答卷必须包含该题；留空/跳过须以该项 selected=[] 提交，不能省略该题」（缺题≠跳过）；建队表单 detail/选项、plugin 工具描述与参数说明、status help 均不再出现「compact 默认 / 预填补齐」，统一为跳过=建议值、无建议 invalid-args、contextMode 不默认 compact。
- send 限速（t-5 调整）：per-sender 内存滑动窗口默认 **10 点/60s**（可配 `sendRateLimit {limit, windowMs}`）；单目标 send 扣 1 点，`roles[]` 逐目标各扣 1 点（超限目标 `refused(reason="rate-limited")`，路由层早于 verify/ensureLive，不唤醒不投递，其余合法目标继续）；**广播 `role:"*"` 一次调用固定扣 3 点**（不论目标角色多少）：发送前配额 <3 点 → 整次拒绝（顶层 `error.code="rate-limited"`、results 空、零投递零唤醒、不扣点、不部分发）；≥3 点 → 一次性扣 3 后照常按拓扑/现任投递（不再逐目标扣）；仅 send 受限，phone/task/handoff 不受限；时钟可注入。
- userQuestions 对话框绑定（t-187）：phone 授权、team create 建队表单、team delete 确认均把 `request.agent` 设为 `runtime.agents.get(callerSessionId)` 返回的精确 live root Agent（满足 rc.1 `assertLiveRoot`：`agents.get(agent.id)===agent` 且 origin 非 subagent），使宿主走 agent-scoped waterfall 供 Web UI answerer 接收；phone 绑定发送方而非目标，授权仍先于目标 ensureLive/resume；caller agent 不可得时回退原中性 ask（真实宿主无全局应答者 → phone auth-denied / create、delete confirmation-denied，零操作）。单问答卷严格恰一项（`answers.length===1`、id 匹配、无重复/未知/混入/矛盾）：phone 矛盾/重复/未知/混入 → auth-denied（零 grant/零唤醒/零投递）；delete 同类 → confirmation-denied（零删除）；question/选项/工具 description/help 明确发送方 caller（弹框）→ 目标会话，冷目标仅在授权通过后 resume。未改宿主。
- 上下文换班预警只提醒 coordinator（不自动换人）；task watchdog 不自动 done/abandon；send/phone 无确认门（phone 默认拒绝授权）；不自动删除会话。
- 测试临时目录：`DSH_TA_V2_TEST_ROOT` / `DSH_HOME` 指向临时目录；不触碰 live home/安装；测试不依赖网络。

## 五、体积达标（商城口径：单文件 ≤ 262,144 字节）

**最大单档 = `lib/v2/team-core.js` 43,623 B**（规范化 LF 实测；全仓 `lib/` 共 **24** 个 `.js`：顶层 3 档 + `lib/v2/` 21 档，均远低于上限）。

顶层 `lib/*.js`（3 档）：

| 档 | 字节 |
| --- | --- |
| `lib/index.js` | 1,638 |
| `lib/shared.js` | 33,026 |
| `lib/state-io.js` | 2,573 |

`lib/v2/`（21 档）：

| 档 | 字节 | 档 | 字节 |
| --- | --- | --- | --- |
| `team-core.js` | 43,623 | `task-tools.js` | 34,151 |
| `plugin.js` | 36,572 | `context-watch.js` | 30,634 |
| `team-admin.js` | 35,538 | `handoff-tools.js` | 29,053 |
| `status.js` | 26,125 | `handoff-store.js` | 24,315 |
| `watchdog.js` | 19,551 | `task-store.js` | 17,152 |
| `send.js` | 16,346 | `summon.js` | 13,978 |
| `phone.js` | 14,115 | `duty.js` | 11,373 |
| `roster.js` | 11,183 | `delivery.js` | 10,843 |
| `team-validate.js` | 8,871 | `block-store.js` | 8,751 |
| `auth-v2.js` | 7,253 | `migrate.js` | 9,418 |
| `rate-limit.js` | 3,501 | | |

## 六、0.11.0 清理说明（已删旧文件；均在本仓库内）

- **删除的旧宿主模块（`lib/` 顶层 39 个）**：`addressing.js` `block.js` `client.js` `forensics.js` `handover.js` `host-adapter.js` `ledger-io.js` `ledger.js` `legacy-import.js` `lifecycle-store.js` `lifecycle.js` `member-sync.js` `messaging.js` `policy-migration.js` `policy-store-lifecycle.js` `policy-store.js` `read-surface.js` `recover-shell.js` `recovery.js` `registration.js` `resident-team.js` `resident-tools.js` `revive-consents.js` `roster-write.js` `rotation.js` `sections-lifecycle.js` `sections.js` `status-compact.js` `summon-tools.js` `task-flow.js` `team-ledger-tools.js` `team-registration.js` `team-session-command.js` `team-session-creation.js` `team-session-surface.js` `team-tools.js` `watchdog-disarm.js` `watchdog-helpers.js` `watchdog.js`。
- **保留的顶层 helper**：`index.js`（只做 `applyV2` 入口）、`shared.js`（v2 实际引用的 `localStamp` / `preview` / `wellFormed` / `askDialog` 等自洽助手，无对已删模块的导入）、`state-io.js`（锁/原子写/错误工具）；`lib/v2/` 21 档全部保留。
- **删除的旧脚本/工具**：`scripts/import-legacy.mjs`、`scripts/migrate-policy.mjs`（及 scripts/ 目录）、`dsh-open.cmd`、`register-protocol.ps1`、`verify-D.mjs`。
- **删除的旧测试**：根 `host-half.test.mjs`、`client-half.test.mjs`；`test/` 下 `adaptation-030.test.mjs` `adaptation-040.test.mjs` `addressing.test.mjs` `agency-fork.test.mjs` `ledger-io.test.mjs` `lifecycle.test.mjs` `policy-migration.test.mjs` `release-0101.test.mjs` `security-fixes.test.mjs` `status-watch-f5.test.mjs` `summon-recover-shell.test.mjs` `task-flow.test.mjs`。
- **保留**：`docs/`（历史设计与本合规档、verification-log 追加历史）、`assets/`、`.github/`、`AGENTS.md`、`TODO.md`、`CHANGELOG.md`、`LICENSE*`、`cordis.patch.yml`。历史文档中的旧模块/旧测试描述为当时记录，不代表 0.11.0 仍存在这些文件。
- **理由**：v2 是唯一运行路径，旧模块/旧路由/旧面板不再注册或加载；删除遗留代码可消除死代码与误用面，同时保留一次性迁移仅需的旧 policy 只读解析（`normalizeLegacyPolicy` 在 `lib/v2/team-core.js`）。

## 七、现行验证（隔离 DSH_HOME）

`npm run test:all`（= `npm test` = `npm run test:v2`，6 个纯 Node 套件）：`test/v2-team-core.test.mjs` **31/31**、`test/v2-tools.test.mjs` **85/85**、`test/v2-task-handoff.test.mjs` **55/55**、`test/v2-migration.test.mjs` **13/13**、`test/v2-create-form.test.mjs` **5/5**、`test/v2-entry.test.mjs` **3/3** —— 共 **192** 项断言，全绿（pre/post commit 日志见 `D:\HarnessWorkspace\Team_Lanyi\t-187\tmp\` 与 `docs/verification-log.md`）。0.11.0 版本 `package.json` = `0.11.0`；未发布 npm、未打 tag、未装 live。
