# dsh-team-agency

> **a team full of agent**

本仓库 `dsh-team-agency` fork 自 [`shenhuanageshei/dsh-team-link`](https://github.com/shenhuanageshei/dsh-team-link) **v0.9.0**（commit `14c6a36a56ac1937249b327f78109cfb40a5f9ea`）。`dsh-team-link` 自身早年继承自 [`PwnKY/dsh-session-link`](https://github.com/PwnKY/dsh-session-link)：深链复制、`/s/<id>` 打开器与深链上下文注入随上游 `dsh-team-link` 保留。本 fork 在其上继续演进多会话协作层。

**双许可**：**fork additions/modifications**（本 fork 新增与修改部分）按 **MITNC-1.0**（MIT + No Claude，target Anthropic）授权，全文与版权署名见 [`LICENSE-MITNC`](LICENSE-MITNC)（`Copyright (c) 2026 KX99Ex`）；**upstream `dsh-team-link` parts** 仍按上游 **MIT** 授权，见 [`LICENSE`](LICENSE)。上游归属与版权声明保留不变。MITNC-1.0 正文取自 `the-shop/mitnc` 的 `versions/MITNC-1.0/LICENSE`，除版权行外保留原文。

[![version](https://img.shields.io/badge/version-0.10.1-blue)](package.json)
[![upstream license: MIT](https://img.shields.io/badge/upstream%20license-MIT-green)](LICENSE)
[![fork additions license: MITNC-1.0](https://img.shields.io/badge/fork%20additions-MITNC--1.0-orange)](LICENSE-MITNC)

## 这是什么

`dsh-team-agency` 是 DeepSeek Harness（DSH）的**跨会话、平级团队协作**插件：让同一个 DSH 实例里多个各自独立的根会话拥有名册、角色、黑板、跨会话消息、信任/审批、换届交接与恢复能力。团队身份不挂在某个会话身上，成员可以来自不同会话、跨进程协作。

核心能力：

- **团队与名册**：团队 → 角色 → 当前会话 + 版本史；`coordinator` 负责管理/协调/评审/决策，worker 角色按团队约定实施与核验；支持 `sessions`（多会话，默认）与 `agent-team`（单会话子代理兜底）两种团队形态。`team_agency_roster` 同时是编制/成员管理入口：`get` 只读查询团队/角色/现任/各队提醒参数（不弹窗）；`assign`/`unassign` 把已有 active resident 或普通会话加入/移出本队角色（**强制仅该队现任 coordinator，policy.writer=any 也不绕过**；普通会话必须真实存在；role 须空缺；一个 resident 同时只能占一个团队角色；按 name 解析含 retired/pending，非 active 指路 resident-resume；入参同 set-role 校验）；`resident-list`/`resident-get`/`resident-retire`/`resident-resume`/`resident-remove` 管理 resident 生命周期（`remove` 只清生命周期登记、不删 session 文件）；`workspaces` 发现工作区；`sessions` 只读列会话（**默认只列当前工作区真实归属的会话**：调用者有团队归属时取所属 team 的 `workspace`，否则取调用者工作区绑定，cwd 只作无归属回退；同 cwd 的多个 workspace 不自动合并；跨工作区/跨 team 需 `scope=profile`+确认，确认后仍严格按目标 workspace 真实归属过滤；可按 `workspaceId`/`team` 筛，输出 id/live|cwd/team-role 绑定，多队按查询 team 标注）。
- **团队黑板**（`<workspace>/team/<name>/`）：`decisions.md` 只追加裁决账本、`tasks.md` 只追加任务台账、`discipline.md` 整文件替换纪律条款；任务可派发、认领、汇报完成/卡住/存疑/撤回；旧行可显式归档（只搬不删，任务号/序号不回卷）；`team_agency_team_read` 同时给收件视图与派发后的派生回执。
- **跨会话消息**：`team_agency_send` 单目标或 fan-out（最多 8 个目标表达式，如 `team:<name>/<role>`、`team:<name>/*`、`resident:<name>`、`id:<字面id>`）；支持 `meta` 信封（`type`/`pri`/`ref`）；普通发送零台账副作用。可选 `task` 显式台账：`assign` / `claim` / `done` / `block` / `finish` / `notify`（幂等 key、journal、未知送达不重投、显式 notify 补发）。目标无活动代理时返回以 `❌ 未投递` 开头的结果并列出存活会话。
- **审批与配对**：`receiveMode` 为 `ask`（默认）/`accept`/`reject`；支持手工配对（`pairs`，双向免确认）、`trustedSenders`、`rememberTargets`、`blockedSenders` 与配对屏蔽 `blocks`；换届可迁移域内信任，退役者对称吊销。审批/配对流程没有确认服务时 fail-closed。
- **换届与恢复**：`team_agency_rotate` 提供 `prepare` / `prepare-batch` / `claim` 两阶段交接（一次性令牌、信任迁移、退役者吊销）；`team_agency_recover` 提供 `revive` / `reappoint` 窄恢复路径。revive 保留“**对此会话不再询问**”的 per-session 免问逻辑：首次由人确认并记住后，同一 team+role+session 后续自动跳过确认框，仍执行写前复检、模型/preset 继承、resume 与审计；consent 失效或缺失时仍 fail-closed。
- **看门狗**：`team_agency_watch` 手工 `register`/`update`/`mute`/`unmute`/`list`/`clear` 盯人；被盯会话失联且观察者空闲时向观察者投固定文案提醒。`arm-team` 由现任协调者显式补挂工作台；`disarm-team` 关闭本队自动注册并持久化（rearm 不会复挂）；`mute`/`unmute` 只暂停投递。任务级提醒设置由 `team_agency_roster action=alerting` 读写。
- **常驻 resident（summon 只招人，管理归 roster）**：`team_agency_summon` 只有一个动作 `action=create`，用于新建独立常驻 resident 会话。`create` 需要现有 `workspaceId` 与 `name`（可选 `preset` 或完整 `provider+model`，`workspaceId` 可先经 `team_agency_roster action=workspaces` 查询；拒绝 `cwd`/`path`/`sessionId` 等），经人类确认；可选 `team`/`role`（`role` 默认等于 `name`）在创建后直接经受控名册路径入队，不指定 `team` = 无队；指定 `team` 时必须已存在团队且调用者是该队现任 coordinator（**强制仅该队现任 coordinator，policy.writer=any 也不绕过**）、`role` 空缺；区分**本次新建**与**复用既有 resident**（生命周期 `createResident` 同名幂等返回既有记录）：预检按既有 resident id 查绑定，同座位重试幂等成功、已绑别处直接拒绝；确认返回后在事务内再核对团队仍存在（`createdAt` 未变）、caller 仍为现任 coordinator、role 仍空缺；只对**本次新建**的 resident 做失败回滚（retire+remove），复用既有 resident 失败只报「未入队/未回滚」，绝不注销既有 resident。resident 仍保持独立记忆/身份，入队不迁移 pairs/信任。resident 可经 `resident:<name>` 寻址。查询/管理 resident、解绑、工作区与会话请用 `team_agency_roster`（`summon` 没有 list/get/retire/resume/remove/assign/unassign/workspaces）。
- **团队面板 / 导出 / 深链**：`/team-agency/panel` 只读面板载荷、`/team-agency/export` 会话全量导出（md/json/both）、`/team-agency/alerting` 提醒设置写路由；支持 `dsh://session/<id>` 与 `/s/<id>` 深链打开、复制与只读快照注入。面板轮询对冷会话缓存 5 分钟、live 会话缓存 20 秒（按插件 ctx 隔离）。名册段**只显示当前会话所属的 team**，按 team 分组、每队单独汇总：本队成员数（本队角色现任去重 session）、已读正常/读数不可得/告警/待你确认换届，并显示本队自己的提醒参数（`silentMinutes`/`nearRatio`/`remindEveryMinutes`/`muted`/`hiddenMembers`），不再跨队合计；成员活性读数按**每位成员的 session id 单独读取**（跨 cwd、包含当前会话自己），真取不到才标 unknown；`unknownCount` 按 team 内 session 去重。

### 团队形态与团队删除

- **`sessions`（默认，多会话档）**：团队成员是各自独立的根会话，可跨会话、跨进程协作；本插件提供名册/信任/黑板/看板能力。
- **`agent-team`（单会话兜底档）**：成员是当前会话内部的子代理；本插件只保留名册与指路，跨会话投递/看门狗/换届等能力不可用。用 `team_agency_roster action=set-mode team=<name> mode=sessions|agent-team [leadSessionId=<session-id>]` 切换（writer gate + 人类确认框双重门；缺一即零写入）。
- **删除团队**：`team_agency_roster action=delete team=<name>` 需要人类确认框；只从名册删除，不改黑板文件、不动 pairs/trustedSenders/rememberTargets 等信任数据。
- **每队提醒设置**：`team_agency_roster action=alerting team=<name>` 省略可写字段为读取，给出 `silentMinutes`/`nearRatio`/`remindEveryMinutes`/`muted`/`hiddenMembers` 任一为写入；团队面板与工具读写同一份 `teams[].alerting`。

**本 fork 当前默认/差异（使用前先看）**：

- **新标识**：包名 `dsh-team-agency`，版本 `0.10.1`；loader id `team-agency`；13 个工具统一 `team_agency_*`；路由 `/team-agency/*`；新会话前缀 `team-agency-<team>-<role>-<uuid8>`；数据目录 `DSH_HOME/team-agency`；settings 命名空间 `team-agency`；客户端 loader id / export name 为 `dsh-team-agency`（DSH 契约要求与包名一致），CSS/dataset/locale/slot 使用 `team-agency`。
- **旧数据自动导入**：首次启动自动从旧 `DSH_HOME/team-link/{policy.json,revive-consents.json,forensics}` 只读导入到 `DSH_HOME/team-agency/`，写 `legacy-import.json` marker，幂等，旧文件不删；导入时丢弃旧 `watchdogs`、并将 `sections.resources` 与 `autoWatchdog` 置为 `false`。导入的旧会话保留 `team-link-` 前缀并被新代码识别；新会话只铸造 `team-agency-` 前缀。
- **`autoWatchdog=false`（默认）**：自动工作台看门狗不自动注册/续期/巡逻，工作台摘要与 `[workbench]`、`[idle-unassigned]`、`[pressure-warn]` 告警通道仅在显式 opt-in `autoWatchdog=true` 或手动 `team_agency_watch action=arm-team` 后生效；**手工 `action=register` 不受影响**（仍按自身 TTL）。`/team_session` 建队成功后的工作台自动挂载同样遵守此开关：关闭时不注册、不挂定时器，回报如实说未开启并提示由本队现任执行 `team_agency_watch action=arm-team` 或设 `autoWatchdog=true` 开启。关闭时存量 `origin=auto` 且非显式挂出的行（无 `armedBy:"explicit"` 标记，含升级前旧行）保留数据但不再被调度/续期/巡逻投递摘要与告警/换届移交；显式 `arm-team` 挂出的行（持久标记 `armedBy:"explicit"`）照常；`autoWatchdog=true` 时两种 auto 行都照旧。**运行时切换语义（policy store 不订阅宿主设置变更）**：外部仅把 `autoWatchdog` 由 `false` 改为 `true` 不会自动触发 rearm/ensure——若只有旧 inert auto 行且无其他 watchdog timer，它们会保持休眠；请重载插件/重新 attach（onAttach 链会 rearm + ensure）、由本队现任执行 `team_agency_watch action=arm-team`（原地接管旧行并挂表），或触发一次 rearm（如清除一个注册等）后恢复。运行中 `true→false` 时旧行上的 timer 在下一次 rearm 时被停掉（此前 patrolOne 已按 inert 跳过续期/清理/投递/告警）；仅剩 inert 行（无活跃注册）时 forensics 兜底心跳照常 arm。**升级提示**：旧版本（行上无 `armedBy` 标记）曾用 `arm-team` 显式挂出的 auto 行升级后在 `autoWatchdog=false` 下与旧自动行不可区分，会按非显式 inert 处理——请重新执行一次 `team_agency_watch action=arm-team`（或设 `autoWatchdog=true` 后重载/attach）恢复。
- **`sections.resources=false`（默认）**：不注册动态运行时上下文通道，不再每回合向会话历史注入变化资源行；`team_agency_status` 的第 ⑧ 资源/预算段仍**始终按需可读**，不受该开关影响；仅显式 `sections.resources=true` 才走动态上下文注入。
- **DSH 兼容**：当前版本 `0.10.1`（待发布；npm latest 仍为 `0.10.0`，2026-12-31 发布），真机验证 **DSH 0.4.0-rc.1**；`engines.dsh` 为 `>=0.2.0-rc.1`，7 条 `@deepseek-ai/dsh-*` peer 区间包含 `^0.3.0-rc.1 || ^0.4.0-rc.1`（完整区间见下文）。旧宿主请使用上游 `dsh-team-link` 对应版本，或自行测试本 fork。

## 安装与迁移

- **运行要求**：Node.js **>=22**；当前版本真机验证：**DSH 0.4.0-rc.1**（rc1 runtime evaluator 对当前 manifest 直接 PASS，无需 exemption）。`engines.dsh: ">=0.2.0-rc.1"`；7 条 `@deepseek-ai/dsh-*` peer 完整区间为 `^0.1.0-rc.6 || ^0.1.5-rc.1 || ^0.2.0-rc.1 || ^0.3.0-rc.1 || ^0.4.0-rc.1`；`@deepseek-ai/cordis` 为 `^4.0.1`。
- **发布状态**：`0.10.1` 待发布（本批只改新分支/版本号与文档，未打 tag、未 publish）；npm latest 仍为 `0.10.0`（2026-12-31，annotated tag `v0.10.0`）；上一发布为 `0.9.0-agency.3`。
- **先卸载/禁用原 `dsh-team-link`**：两者**不能并行启用**（功能重叠；同一 profile 只应启用一个团队插件），旧 `DSH_HOME/team-link` 数据目录保留不要删除。
- **推荐安装**：当前已发布版本 `dsh plugin --profile web add dsh-team-agency@0.10.0`；本分支版本 `0.10.1` 待发布，发布后为 `dsh plugin --profile web add dsh-team-agency@0.10.1`（未发布前请勿当作 npm 上已有）。
- **手动 profile 配置**：在 profile `package.json` 的 `dependencies` 写 `"dsh-team-agency": "0.10.0"`（或本地包 `"file:vendor/dsh-team-agency-0.10.0.tgz"`），在 `dsh.profile.bundles` 加入 `"dsh-team-agency"`，并移除 `dsh-team-link`；按 DSH 常规安装/重启生效。
- **npm 24h 规则**：npm 上新发布未满 24h 的版本建议显式指定版本号（如 `@0.10.0`）。
- **备选下载**：GitHub Release `dsh-team-agency-0.10.0.tgz`；包内含 `LICENSE`、`LICENSE-MITNC`、`README.md` 与 `scripts/import-legacy.mjs`。
- **首次启动自动导入**：读取 `DSH_HOME/team-link` 旧数据并写入 `DSH_HOME/team-agency`；旧目录只读、不删除。安装前也可手动查看导入计划：
  ```powershell
  node scripts/import-legacy.mjs --dry-run
  node scripts/import-legacy.mjs
  ```
  `--dry-run` 零写入，报告将导入的 policy、consents、forensics 以及丢弃的 watchdogs/资源开关调整；重复执行幂等（`legacy-import.json`）。
- **回滚**：旧 `team-link` 数据目录与旧 `dsh-team-link` 包均保留；恢复旧 profile 依赖/bundle 与旧锁/包并重启即可，新 `team-agency` 目录可保留作留档。

### 旧数据导入规则

- **来源与目标**：只读来源 `DSH_HOME/team-link/{policy.json,revive-consents.json,forensics}`；目标 `DSH_HOME/team-agency/`。旧目录不写、不删。
- **自动与手动**：首次启动自动执行一次；也可手动运行 `node scripts/import-legacy.mjs --dry-run` 预览、去掉 `--dry-run` 执行。`--source` / `--target` 可指定其他目录（目标目录名必须是 `team-agency`）。
- **幂等与保护**：成功后写 `team-agency/legacy-import.json`；再次运行返回 `already-imported`，不改任何文件。目标已有数据但无 marker 时返回 `target-in-use` 并拒绝覆盖/合并；旧 policy 损坏时返回 `error` 且零写入。
- **policy 转换**：保留 `teams`/角色/版本史/`pairs`/`trustedSenders`/`blocks`/`rememberTargets`/`pendingCreates`/`antiDrift` 等；`watchdogs` 清空并报告丢弃数量；`sections.role` 保留、`sections.resources` 强制 `false`；`autoWatchdog` 强制 `false`。
- **会话前缀兼容**：导入的旧 `team-link-<team>-<role>-<uuid8>` 会话 id 原样保留并被识别；新会话只铸造 `team-agency-<team>-<role>-<uuid8>`。
- **consents / forensics**：`revive-consents.json` 原字节复制；`forensics/` 递归复制（跳过 symlink 并报告），旧文件不删除。

## 快速上手与常用用法

### 1. 建队、协调者与角色分工

建队有三条路，先选对（`team_agency_roster` 的工具说明顶部也写了这三条）：

**① 批量建 worker 根会话（唯一自动建 worker 会话的入口）**——由人/主会话执行：

```
/team_session team=night-shift roles=worker-a,worker-b task=复核第 3 节
```

`/team_session` 唯一自动完成：建 worker 根会话 + 登记 roster + 建 pairs + 挂看门狗；`n=` 指定会话数（1..8）；`roles=` 显式声明角色；`task=` 或正文作为启动任务；省略团队名时按工作区目录名 + 日期生成，省略角色时创建一个 `worker-1`。团队名须匹配 `[a-z0-9-]+`。

**② 只把已有普通会话登记为角色**（不新建会话）：

```
team_agency_roster action=upsert-team team=night-shift
team_agency_roster action=set-role team=night-shift role=builder session=<普通会话-id>
team_agency_roster action=get team=night-shift
```

`upsert-team` 把**调用会话**播种为 `coordinator` 现任（创建即认领；已有团队不会重新播种）；`set-role` 只用于已有**普通**会话换任/新增角色。`team-agency-resident-*` 是独立 resident，**不能**手动 `set-role` 入队（会报 `resident-independent`）；resident 入队只能走下面 ③。

**③ resident 入队**：新建 resident 时用 `team_agency_summon action=create name=<resident> workspaceId=<ws> team=night-shift role=<角色>` 直接入队（不指定 `team` = 无队；`role` 默认等于 `name`）；已有 active resident 用 `team_agency_roster action=assign name=<resident> team=night-shift role=<角色>` 入队，解绑用 `team_agency_roster action=unassign name=<resident> team=night-shift role=<角色>`。调用者必须是该队现任 coordinator（**强制仅现任 coordinator，policy.writer=any 也不绕过**；resident 会话不能调用 roster 写动作），`role` 须空缺；普通会话必须真实存在（活动 agents 或 `sessionQuery.listSessions` 可查），不存在拒绝并指路 `roster action=sessions`；一个 resident 同时只能占一个团队角色，已绑别处先 `unassign`；按 name 对 retired/非 active resident 指派会提示先 `team_agency_roster action=resident-resume`；入队不自动迁移 pairs/信任，resident 仍保持独立记忆/身份。

**团队工作区（`workspace`）**：`upsert-team` 可带可选 `workspace=<已有绝对目录>`（创建时指定，或由该队现任 coordinator 对已有队更新；校验必须是现有目录，更新会写 `decisions.md` 审计 `workspace | caller | old → new` 并重写 `roster.md`）。**黑板/任务文件按 `team.workspace` 落盘**（`<team.workspace>/team/<team>/`）；在哪个工作区建队/写入，协调者会话的 cwd 应与目标 `team.workspace` 一致，否则请显式传 `workspace`（不传时创建才从执行会话 `agentCwd` 捕获，已有队仅在 `workspace` 为空时补记）。

**查询入口分工**：找团队/角色/成员/现任 session id/各队提醒参数用 `team_agency_roster action=get`（只读、不弹窗）；查会话用 `team_agency_roster action=sessions`（**默认只列当前工作区真实归属的会话**：调用者有团队归属时取所属 team 的 `workspace`（多队不同目录各有唯一映射时=全部当前；同一目录映射多个 workspace id 时才以调用者自身工作区绑定消歧；team.workspace 目录未注册/映射 0 个 id 且无自身绑定时回退调用者 cwd 映射，唯一才用、多个→不猜/ambiguous；多队任一即当前），否则取调用者工作区绑定，cwd 只作无归属回退；若 cwd 对应多个 workspace 且调用者无归属/未指定 → 不猜，要求显式 `workspaceId` 或 `team` 或 `scope=profile`；传 `workspaceId`/`team` 与当前不同或 `scope=profile` 需人类确认，确认后仍严格按目标 workspace 真实归属过滤，不混同 cwd 的别 workspace；可按 `workspaceId`/`team` 筛，输出 id/live|cwd/team-role 绑定；同一会话属多队时按查询 team 返回对应绑定，不筛 team 时列多绑定）；查工作区用 `team_agency_roster action=workspaces`；查 resident 用 `team_agency_roster action=resident-list`/`resident-get`（默认当前工作区；`scope=profile` 需确认；显式 `workspaceId` 仅当属于当前工作区时免确认，**跨工作区 workspaceId 同样会弹确认框**；给错 workspaceId 按该 workspace 直接 not-found/拒绝且不泄露真实 workspace ID/记录；`scope=profile`+`workspaceId=A` 确认后也只过滤 A，B 的记录返回 not-found/0 条）。`team_agency_summon` 只负责招人（新建 resident 会话），不是团队成员查询入口。

协调者负责派活、评审与裁决；成员在各自会话执行并把结果写入黑板。角色与团队名会进入协调者/成员的角色段与宪章。

### 2. 跨会话消息与 meta 信封

```
team_agency_send targetSessionId="<session-id>" message="请复核第 3 节" meta={type:"report",pri:"P1",ref:"t-7"}
team_agency_send targets=["team:night-shift/worker-a","team:night-shift/worker-b"] message="请回报进度"
team_agency_send targets=["team:night-shift/*"] message="全体注意" meta={type:"ruling",pri:"P1"}
```

- 单目标 `targetSessionId` 与广播 `targets`（≤8，二者互斥）；**寻址串**（`resident:<name>` / `team:<队>/<角色>` / `team:<队>/*` / `id:<id>` / 裸 session id）必须放在 `targetSessionId` 或 `targets` 数组里；**没有 `target` 参数**，传了 `target` 会报错并提示改用 `targetSessionId`。
- `team:<name>/*` 仅该队现任协调者可用；角色空缺时返回 no-holder（不算失败）；团队不存在则拒绝。
- `meta` 只接受 `type`（ruling/receipt/report/ask）、`pri`（P0/P1/P2）与 `ref`（≤16 字符）；非法键/值直接拒绝。
- 部分目标未投递时，回执首行是 `❌ N 个目标未投递`；目标空闲时自动唤醒为新回合。
- 显式台账：`team_agency_send targetSessionId="team:night-shift/worker-a" message="修复导入" task={op:"assign",team:"night-shift",key:"import-7",summary:"修复导入"}`；被指派者向当前协调者 `claim`/`done`/`block`/`finish`；`task={op:"notify",team,id,key?}` 显式补发旧任务号。`assign` 仅现任协调者且必须带 key；`finish` 由被指派者同时 `claim+done`。

### 3. 团队黑板

先用 `team_agency_team_read team=night-shift` 查看名册、decisions/tasks 末 20 条、discipline、派生回执、收件视图与 baseHash；再写入：

```
team_agency_team_append team=night-shift file=decisions line="确认采用方案 A"
team_agency_team_append team=night-shift file=tasks kind=plan line="复核第 3 节"
team_agency_team_append team=night-shift file=tasks kind=claim task=t-7 line="我接"
team_agency_team_append team=night-shift file=discipline baseHash=<baseHash> line="第一版纪律"
team_agency_team_archive team=night-shift file=tasks keepTail=200
```

- `decisions` 只追加；`discipline` 整文件替换且必须带当前 `baseHash`（乐观锁）；`tasks` 用 `kind=plan|claim|done|block|dispute|retract`（`plan` 分配 `t-<n>`，其余必须带已登记的 `task`）。
- 每行上限 2000 字符（按码点）；`kind`/`task` 误用于 decisions/discipline 会拒绝且零写入。
- `team_agency_team_archive` 只搬旧行到 `archive/`，不删除，序号/任务号不回卷。

### 4. 状态、会话列表与导出

```
team_agency_status team=night-shift
team_agency_status view=compact team=night-shift limit=8 cursor=0
team_agency_status action=help
team_agency_status team=night-shift action=forensics
team_agency_list_sessions
team_agency_list_sessions offset=12
team_agency_export sessionId=<session-id> format=both
```

- `status` 默认给八段状态卡（含第 ⑧ 资源/预算与反面预警注记）；`view=compact` 给纯读短卡（默认 ≤8 行，`limit`/`cursor` 分页，不写盘、不扫会话历史；任务摘要只读活跃 `tasks.md` 的有界尾部（最近 500 行），读失败标未索引）；`action=help` 看工具速查；`action=forensics` 读崩溃前心跳现场。`status` 只支持 `action=forensics|help`，`action=gc-preview` 未实现（t-81 遗留）。
- `list_sessions` 默认只读前 12 行的活性；窗口外用 `readIds` 点名或 `offset` 分页（单次 ≤12 次面读）。`includeOtherProjects=true` 可跨项目列表。
- `export` 的 `format` 支持 `md`/`json`/`both`（默认 `both`），可指定 `outputDir`。

### 5. 换届、恢复与免问

```
team_agency_rotate action=prepare team=night-shift role=builder successor=auto handoff="..."
team_agency_rotate action=claim team=night-shift role=builder token=<token>
team_agency_rotate action=prepare-batch team=night-shift
team_agency_recover action=revive team=night-shift role=builder
team_agency_recover action=revive-batch team=night-shift mode=resume
team_agency_recover action=reappoint team=night-shift role=builder
```

- `rotate prepare` 发一次性令牌（30 分钟有效）并广播冻结；继任者用 `claim` 认领；`prepare-batch` 只能由该队现任协调者发起，整批令牌 2 小时有效。
- `recover revive` **只用于「现任无活动代理（dead/unloaded）」**：复活当前现任会话本身（仅插件自建且符合 `team-agency-...`（或导入的 `team-link-...`）id 规则，身份不变、roster 不动）；**现任还有活动代理时拒绝**——它本来就不需要恢复，**换人请走 `team_agency_rotate action=prepare`**（或 `team_agency_recover action=reappoint`）。首次弹窗提供“执行恢复 / 对此会话不再询问 / 取消”，选免问并成功后写入 `revive-consents.json`，同 team+role+session 后续自动跳过确认框。
- `recover revive-batch` 只批量恢复本队 dead 现任。**roster 是团队成员事实源**：先取本队 roster 当前角色现任（`team.roles[].current`）∩ **全量 lifecycle 记录**（`listResidents()` resident 池 + `listMembers()` 成员行，均不按 team 过滤）按 session id 匹配，role 取自 roster 角色；再做**存储 seat 判型**（镜像 `lifecycle.js` `seat(row)`）：resident 的 `team` 缺失/空串 → 无 seat、可恢复；非空 `team` 的 resident 与所有 lifecycle member 行必须仍匹配当前有效 roster seat（team=roster 团队、role=roster 角色、`slot.current===id`、`mode==='sessions'`、无 `provisional`、team 无 `pending`，且记录带 `incarnation` 时必须等于当前 incarnation）；无法证明有效的行**不计入候选**，单列为 `staleSeatCurrent` / `unrecoverable`（原因「seat 已变，不可由 revive-batch 恢复」）。普通会话现任（如 coordinator，不在生命周期池）单列非生命周期、不可由生命周期恢复；**批量入口要求调用方为该队正式现任成员（`current===调用方 && !provisional`，与 lifecycle `seat(row,operator)` 同规则）**：仅 provisional 现任调用 `revive-batch` 按只读候选处理（0 确认、0 恢复、不调用 lifecycle），同一 session 若另有非 provisional 的正式现任角色仍有效；`auto` 的 enable/disable 同样只允许正式现任成员（provisional 返回 `permission-denied`）。dead 判定沿用 `isDeadCandidate`（`live-external` 视为活、`deleted`/`retired`/`removed` 不入选）。`mode=resume|auto`：resident 候选经 `lifecycle.resumeResident({sessionId})` 立即恢复（`desired=active` 的 resident 本就带启动恢复授权 `autoRevive=true`）；可恢复 member 行用**记录存储的 team/role**（等于当前 roster seat）+ sessionId，按 `mode` 走 `resumeMember` 或 `setMemberAuto(enabled:true)`。非现任成员只读候选、不弹框不恢复；`mode` 在 readOnly / 0 候选 / 成功结果都带回（`auto` 零候选显示 `auto 批次：0 项`）。结果保留逐项 `results`（ok/error），并给 `recovered`/`succeeded`/`failed`（`partial=failed>0`）；**0 候选** message 开头为「没有可恢复候选（没有符合条件的 dead 现任成员）」并分列：`roster 现任 N 人；生命周期内现任 M 条（resident 池 X 条、成员行 Y 条；已活 / dead 现任 / 其它非活非 dead）；seat 已变不可恢复 D 条（不计入候选）；非生命周期现任（普通会话，不可由生命周期恢复）E 人；最终候选 C 人`。
- 没有确认服务、超时、取消、模型/preset 组装不全或写前复检失败时全部 fail-closed；`reappoint` 必须由人类确认。

### 6. 招 resident 与名册 / resident 管理

```
team_agency_roster action=workspaces
team_agency_summon action=create name=lushi-1 workspaceId=<ws> preset=standard
team_agency_summon action=create name=lushi-2 workspaceId=<ws> team=night-shift role=builder
team_agency_roster action=assign name=lushi-1 team=night-shift role=worker-a
team_agency_roster action=unassign name=lushi-1 team=night-shift role=worker-a
team_agency_roster action=resident-list
team_agency_roster action=resident-get name=lushi-1
team_agency_roster action=resident-retire name=lushi-1
team_agency_roster action=resident-resume name=lushi-1
team_agency_roster action=resident-remove name=lushi-1
team_agency_roster action=sessions team=night-shift
team_agency_roster action=sessions scope=profile workspaceId=<other-ws> team=night-shift
```

- `team_agency_summon` **只有 `action=create`**（招人/新建 resident 会话）：`name` + 现有 `workspaceId`（可先经 roster `workspaces` 查询；不接受 `cwd`/`path`），可选 `preset` 或完整 `provider+model`，可选 `team`/`role`（`role` 默认=`name`；`role` 不能脱离 `team`）；需人类确认；成功后允许创建者向该 resident 发送一条首发消息（一次性；不建立配对/长期信任）。指定 `team` 要求调用者是该队**现任 coordinator**（强制，`policy.writer=any` 不绕过）；确认期间若 coordinator 换任或团队删队重建（`createdAt` 变），事务内复检失败、拒绝落座。仅**本次新建**的 resident 在名册写失败时回滚（retire+remove）或明确报「已建但未入队」；同名既有 resident 被 `createResident` 幂等复用时：已绑目标 role 则幂等成功返回，已绑别处则 `already-member` 拒绝（零写入、零注销），入队失败报「未回滚/未注销既有 resident」。
- `team_agency_roster action=resident-list`：默认只列**当前工作区**（按真实归属解析）resident 及其绑定 `team`/`role`；当前工作区无 resident 时明确说「当前工作区 X 无 resident」，并提示：找团队成员用 `team_agency_roster action=get`（只读不弹窗），其它工作区可用 `scope=profile`（会弹确认框）或指定 `workspaceId`。**显式 `workspaceId` 只在属于当前工作区时免确认；不等于当前工作区（或无法解析当前工作区）时与 `scope=profile` 一样弹确认框**；取消返回 `confirmation-denied` 且不返回内容。`resident-get` 同规则：`scope=profile` 或跨区 `workspaceId` 均需确认；**给错 `workspaceId`（例如查 ws-a 但 resident 实际在 ws-b）直接按 ws-a 返回 not-found/拒绝，不弹确认框、不泄露真实 workspace ID 或记录**；`scope=profile`+`workspaceId=A` 确认后仍严格过滤 A（B 的记录返回 not-found/0 条）；`scope=workspace` 且不带 workspaceId 查别区返回 `scope-denied`（文案不点名真实所在工作区）并给可操作提示。
- `team_agency_roster action=sessions`：默认 `scope=workspace` 只按**当前工作区真实归属**列出会话。当前工作区逐目录解析：调用者有团队/角色归属时取所属 team 的 `workspace` 目录并映射 workspace id（多队不同目录各有唯一映射时=全部当前；同一目录映射到多个 id 时，只有调用者自身 `registry.resolveBySession` 绑定能唯一确定其中一个才采用该 id；无法唯一确定 → ambiguous 拒绝，不把多个 id 全算当前；team 目录映射 0 个 id 且无自身绑定时回退调用者 cwd 映射，唯一才用、多个→ambiguous）；无团队归属时取调用者工作区绑定，cwd 只作无归属回退；若 cwd 对应多个 workspace 且无归属/未指定 → 不猜，要求显式 `workspaceId`/`team` 或 `scope=profile`。目标会话归属先 `registry.resolveBySession`；无绑定会话只有 cwd 唯一映射到一个 workspace id 且属于过滤目标时才纳入；**无绑定且 cwd 映射到多个 workspace 的会话不归入任一 workspace，从所有 sessions 视图（默认 A、确认后的 B、以及 `scope=profile` 无过滤视图）排除，不会在 A/B 重复出现**。跨工作区/跨 team 查询需 `scope=profile`+确认，`scope=workspace` 下跨区 `workspaceId`/跨区 team 报 `scope-denied`；确认后严格按目标 workspace 真实归属过滤并可按 team 过滤；输出会话列表（id/`live`/`offline`/cwd/绑定）；同一会话属多队时按查询 team 只标注该 team 绑定，不筛 team 时列多绑定。
- `team_agency_roster action=assign`：把已有 active resident **或已有普通会话**加入本队指定 role（resident 的 `role` 默认=name；普通会话必须显式给 `role`）；**强制仅该队现任 coordinator 可调用（`policy.writer=any` 也不绕过；resident 会话不能调用 roster 写动作）**；`role` 须空缺（按 `readRoleName` 校验，`*`/控制字符/超长拒绝）；`session`/`sessionId`/`name` 按 `readSessionId` 校验（拒绝换行/`|`）；普通会话必须真实存在（活动 agents 或 `sessionQuery.listSessions`；不存在拒绝并指路 `action=sessions`）；一个 resident 同时只能占一个团队角色，已绑别处先 `unassign`（`already-member` 指路）；resident 必须 `desired=active`（按 name 解析含 retired/pending，非 active 统一指路 `team_agency_roster action=resident-resume`）。`unassign` 同样仅 coordinator；按 `team+role` 精确定位绑定（不是全局第一个绑定），支持多角色/多队普通会话；清现任+关闭版本史（vacant），不动 session/resident 本身、不迁移 pairs/信任；写事务内复检 `writerGate` 与团队 `createdAt`（确认/写入期间换任或删队重建则拒绝）。
- `resident-retire` / `resident-remove` 若 resident 仍是某团队角色现任会拒绝（`still-member`），先 `unassign` 或退役该角色；`resident-remove` 只移除生命周期登记（保留拒达墓碑），**不删除会话/消息文件**。`resident-retire`/`resident-resume`/`resident-remove` 需人类确认；`retire` 角色动作仍只清现任+history、不动 session。

### 7. 手工看门狗与提醒设置

```
team_agency_watch action=register targets=["<session-id>"] silentMinutes=10 intervalMinutes=5 ttlHours=12
team_agency_watch action=update id=<watch-id> intervalMinutes=10 ttlHours=6
team_agency_watch action=mute id=<watch-id> hours=12
team_agency_watch action=unmute id=<watch-id>
team_agency_watch action=list
team_agency_watch action=clear id=<watch-id>
team_agency_watch action=arm-team team=night-shift
team_agency_watch action=disarm-team team=night-shift
```

- 手工 `register` 只能给自己注册，`targets` 不能含自己；单会话最多 3 条手工注册；`silentMinutes>=10`、`intervalMinutes>=5`、`ttlHours<=24`。
- `update` 就地调参并从现在起续租；`mute`/`unmute` 临时静音投递（默认 12h、上限 24h）；`clear` 只清自己手工注册，`origin=auto` 的全队工作台注册清不掉。
- 自动工作台默认不注册（`autoWatchdog=false`）；显式 `arm-team` 或 policy 设 `autoWatchdog=true` 才走自动注册/续期/巡逻/摘要/告警。`disarm-team` 记 per-team 明确关闭并移除该队 auto 注册，之后 `arm-team`/自动 ensure 都不复挂；`mute`/`unmute` 不改变该开关。`autoWatchdog=false` 时存量非显式 auto 行静默保留但不调度/不续期/不投递/不移交，显式 `arm-team` 行带 `armedBy:"explicit"` 照常。团队提醒设置用 `team_agency_roster action=alerting team=night-shift` 读写。

### 8. 团队面板、路由与深链

- 只读面板：`GET /team-agency/panel`（浏览器面板与面板两段活动使用；认证由路由自行裁决，未认证返回 401）。
- 名册面板按当前会话所属 team 分组（多队多组）：每队单独汇总本队成员数（本队角色现任按 session 去重）、已读正常/读数不可得/告警/待你确认换届，并显示本队自己的提醒参数（`silentMinutes`/`nearRatio`/`remindEveryMinutes`/`muted`/`hiddenMembers`），不再跨队合计。汇总措辞：无告警且 k=0 →「全员正常（m 人）」；无告警且 k>0 →「已读 {m−k} 人正常 · {k} 人读数不可得」（m−k=0 时「全员读数不可得（m 人）」）；有告警 →「{n} 人需关注（另 {m−n−k} 人已读正常）· {k} 人读数不可得」，保证 m≥n+k。成员活性读数按每位成员的 session id 单独读取（跨 cwd、包含当前会话自己），真取不到才 unknown；`unknownCount` 按 team 内 session 去重。
- 导出：`GET /team-agency/export?session=<id>&format=both`。
- 提醒设置：`POST /team-agency/alerting?session=<id>`（与工具写同一份数据，每次成功追加 decisions 留痕）。
- 深链：`dsh://session/<id>` 与 `/s/<id>` 可复制/打开，粘贴到会话会注入目标会话的只读快照；协议注册与打开脚本为 `register-protocol.ps1` / `dsh-open.cmd`。

## 运行数据与文件

- `$DSH_HOME/team-agency/policy.json`：当前状态（文件后端）；settings 服务在场时使用命名空间 `team-agency`，不再写文件。
- `$DSH_HOME/team-agency/revive-consents.json`：revive 的 per-session 免问授权（schema 1，精确匹配 team+role+session）。
- `$DSH_HOME/team-agency/legacy-import.json`：一次性导入 marker 与报告（来源、丢弃的 watchdogs、保留旧会话数、consents/forensics 统计）。
- `$DSH_HOME/team-agency/forensics/<bootId>/heartbeat.json`：崩溃现场心跳（启动时另写本次 boot；保留最近 10 份）。
- `<team.workspace>/team/<team>/`：黑板与镜像，包含 `decisions.md`、`tasks.md`、`discipline.md`、`roster.md` 与 `archive/`；落盘根目录由各团队自己的 `team.workspace` 决定（`upsert-team` 可选 `workspace` 指定/更新，更新写 `decisions.md` 审计）。
- 旧 `$DSH_HOME/team-link/` 目录在导入后保留，不自动删除；导入的旧会话 id 同样保留为 `team-link-...`。

## 13 个工具一览（当前名 `team_agency_*`）

| 工具 | 主要 action / 参数 | 用途 |
|---|---|---|
| `team_agency_status` | `team?`、`tasksTail?`（1..20）、`view?=compact`、`limit?`、`cursor?`、`action?=forensics|help`、`topic?`（含 `create-team`、`send`、`roster`、`summon`、`recover` 等） | 只读八段状态卡；`view=compact` 纯读短卡（≤8 行+分页）；`forensics` 读崩溃前心跳现场；`help [topic]` 工具速查（`topic=create-team` 给三条建队路径与 resident 不能手动 set-role） |
| `team_agency_list_sessions` | `readIds?` 或 `offset?`（互斥）、`includeOtherProjects?` | 列同工作区其他会话 + 活性信号；默认读前 12 行，单次面读 ≤12 |
| `team_agency_export` | `sessionId?`、`format?=md|json|both`、`outputDir?` | 全量导出任意会话（md + 无损 JSON） |
| `team_agency_send` | `targetSessionId?` 或 `targets?`（≤8，互斥）、`message`、`meta?`、`task?` | 跨会话投递 / fan-out 广播；**寻址串（`resident:<name>`/`team:<队>/<角色>`/`team:<队>/*`/`id:<id>`/裸 session id）放 `targetSessionId` 或 `targets`，没有 `target` 参数**（传了报错提示改用 `targetSessionId`）；`meta` 信封；`task` 显式台账（assign/claim/done/block/finish/notify） |
| `team_agency_watch` | `action`: register/update/mute/unmute/list/clear/arm-team/disarm-team；`targets`、`silentMinutes`、`intervalMinutes`、`ttlHours`、`wake`、`hours`、`id`、`team` | 手工看门狗；`arm-team`/`disarm-team` 管本队自动注册；手工注册不受 `autoWatchdog=false` 影响 |
| `team_agency_block` | `action`: list/unblock/clear-legacy；`a`/`b` 或 `sender` | 查看/解除配对屏蔽（仅发起方解）；按发送方清旧格式全局名单记录 |
| `team_agency_roster` | `action`: get/upsert-team/set-role/retire/set-mode/delete/alerting/assign/unassign/resident-list/resident-get/resident-retire/resident-resume/resident-remove/workspaces/sessions；`team`、`workspace`、`role`、`session`、`name`、`sessionId`、`scope`、`workspaceId`、`note`、`mode`、`leadSessionId`、`limit`、`cursor` + 提醒字段 | 名册/编制查询（`get` 只读不弹窗，含各队参数）＋ resident 成员管理（`assign`/`unassign` 已有 active resident 或普通会话入队/解绑；`resident-*` 生命周期，`remove` 只清登记不删 session）＋ 工作区/全部会话查询；`upsert-team` 可选 `workspace`；`set-role` 仅普通会话（resident 报 resident-independent） |
| `team_agency_team_read` | `team`、`readIds?` | 一次读齐 roster、decisions/tasks 末 20 条、discipline、派生回执、收件视图与三个 baseHash |
| `team_agency_team_append` | `team`、`file=decisions|discipline|tasks`、`line`、`baseHash?`、`kind?`、`task?` | 写黑板：decisions 只追加；discipline 整文件替换带乐观锁；tasks 追加任务主张 |
| `team_agency_team_archive` | `team`、`file=decisions|tasks`、`keepTail?`（默认 200） | 显式归档旧行到 `archive/`（只搬不删，号不回卷） |
| `team_agency_rotate` | `action=prepare|prepare-batch|claim`；`team`、`role`、`successor`、`handoff`、`token`、`note` | 两阶段换届：一次性令牌 + 信任迁移/吊销；批量仅现任协调者 |
| `team_agency_recover` | `action=revive|reappoint|revive-batch|auto|gc`；`team`、`role`、`roles`、`mode`、`scope`、`expectedRevision`、`sessionId` | `revive` **只用于现任无活动代理（dead/unloaded）**；现任有活动代理时拒绝，换人走 `team_agency_rotate action=prepare`（或 `reappoint`）。批量恢复 dead 现任：roster 当前角色现任 ∩ 全量 lifecycle 记录（`listResidents` resident 池 + `listMembers` 成员行，均不按 team 过滤）按 session id 匹配；候选前判型——无/空 team 的 resident 可恢复，非空 team 的 resident 与所有 member 行须存储 team/role 匹配当前有效 roster seat（`slot.current===id`、`mode=sessions`、无 provisional/pending、incarnation 一致），否则单列 `staleSeatCurrent` 不计入候选；普通会话现任（coordinator 等）不算候选；resident 经 `resumeResident`、可恢复 member 行按 mode 以存储 team/role 走 `resumeMember`/`setMemberAuto`；`mode` 全分支带回、auto 零候选显示 `auto 批次：0 项`；**0 候选**返回「没有可恢复候选」与分列计数（生命周期内现任 M=resident X+成员行 Y；已活/dead/其它；seat 已变不可恢复 D；非生命周期 E；最终候选 C）；结果给 `recovered`/`succeeded`/`failed`；`gc` 未实现（GC 后端尚未接线，仅返回 unsupported，列为 t-81 遗留项） |
| `team_agency_summon` | `action=create`（唯一动作）；`name`、`workspaceId`、`preset`、`provider`、`model`、`team?`、`role?` | 招人（新建 resident 会话）：新建后可选 `team`/`role` 直接入队（`role` 默认=`name`；不指定 `team`=无队；指定 `team` 须已存在、调用者=该队现任 coordinator、role 须空缺）；不迁移 pairs/信任，名册写失败回滚/明确报未入队；查询/管理 resident、assign/unassign、workspaces/sessions 全部在 `team_agency_roster` |

## 配置

**策略落点**：优先使用宿主 settings 服务的命名空间 **`team-agency`**；没有 settings 时同一份状态原子写到 **`$DSH_HOME/team-agency/policy.json`**（未设置 `DSH_HOME` 时 `~/.dsh/team-agency/policy.json`）。任何时刻只写一处（不双写）。`team_agency_roster action=get` 与 `team_agency_status` 的首行会说明当前落点（设置服务 / 文件路径 / 仅内存）。手工编辑 `policy.json` 后需重启 DSH 生效（进程启动时读取一次）。

**当前默认**：`receiveMode="ask"`，`sections={role:true,resources:false}`，**`autoWatchdog=false`**，`antiDrift.ledgerTransitionGate=false`；其余数组默认空。

默认 `policy` 对象示例（`policy.json` 外层为 `{schema, savedAt, foldedAt, policy}`）：

```json
{
  "receiveMode": "ask",
  "trustedSenders": [],
  "blockedSenders": [],
  "blocks": [],
  "rememberTargets": [],
  "pairs": [],
  "watchdogs": [],
  "teams": [],
  "pendingCreates": [],
  "sections": { "role": true, "resources": false },
  "autoWatchdog": false,
  "antiDrift": { "ledgerTransitionGate": false }
}
```

| 键 | 类型 / 默认 | 说明 |
|---|---|---|
| `receiveMode` | `"ask"`（默认）/`accept`/`reject` | 入站消息审批策略：逐条确认、自动接受或拒绝 |
| `trustedSenders` | `string[]`，默认 `[]` | 免确认接收的发送方会话 id |
| `blockedSenders` | `string[]`，默认 `[]` | 旧格式全局屏蔽（仍生效、与 `blocks` 并集判定，不再新增；可用 `team_agency_block clear-legacy` 清） |
| `blocks` | `{a,b,by,since}[]`，默认 `[]` | 配对屏蔽（双向；`by` 是发起方/唯一解除方） |
| `rememberTargets` | `string[]`，默认 `[]` | 当前发送方已记住免确认的目标会话 |
| `pairs` | `{a,b,createdAt,provisional,expiresAt}[]`，默认 `[]` | 双向免确认配对；`provisional=true` 可设到期回退 |
| `watchdogs` | 数组，默认 `[]` | 看门狗注册（手工与可选 auto 行）；每行含 watcher/targets/间隔/到期等 |
| `teams` | 数组，默认 `[]` | 团队行：名字、workspace、policy.writer、角色/版本史、形态、换届备份、`alerting` 等 |
| `pendingCreates` | 数组，默认 `[]` | 建会话前的孤儿守卫意图；启动清扫用于收养/报告残留 |
| `sections` | `{role:true, resources:false}`（默认） | `role=false` 不注册角色/宪章段；`resources=true` 才 opt-in 动态运行时上下文资源行（默认 false 不注册；状态卡第 ⑧ 段始终可读） |
| `autoWatchdog` | `false`（默认） | `true` 才 opt-in 自动工作台注册/续期/巡逻/摘要/告警；手工 `register` 与显式 `arm-team` 不受影响 |
| `antiDrift` | `{ledgerTransitionGate:false}` | 任务台账写门开关（`done` 需先 `claim`、`retract` 需有效指针；默认关） |

## 兼容与安全要点

- **宿主兼容**：`engines.dsh: ">=0.2.0-rc.1"` 覆盖 DSH 0.4.0-rc.1；7 条 `@deepseek-ai/dsh-*` peer 含 `^0.3.0-rc.1 || ^0.4.0-rc.1`，`evaluatePluginCompatibility` 对当前 manifest 返回 `undefined`（直接 PASS，无豁免）。本 fork 当前版本 `0.10.1`（待发布；npm latest `0.10.0`，2026-12-31 发布；上一发布 `0.9.0-agency.3`）；旧宿主（0.3.x/0.2.x/0.1.x）请使用上游 `dsh-team-link` 对应版本或自测。
- **安全纪律**：审批/配对/恢复/换届在确认服务缺席或超时时 fail-closed；工具只接受封闭枚举/白名单路径，不提供 shell/网络执行；消息与黑板文本统一经过 `wellFormed()` 处理（修复孤立代理项等不安全 Unicode）；令牌在回执中掩码；路由做鉴权且只读面板不写状态；默认不注册动态资源上下文，避免不必要的每回合快照增长。
- **深链权限**：`dsh://session/<id>` 深链只注入目标会话的只读快照；协议注册脚本为 `register-protocol.ps1`，打开器为 `dsh-open.cmd`。

## 测试与开发

```powershell
node host-half.test.mjs                 # 宿主半边
node client-half.test.mjs               # 浏览器半边
node test/adaptation-030.test.mjs       # 0.3 适配定向测试
node test/adaptation-040.test.mjs       # 0.4 适配定向测试
node test/agency-fork.test.mjs          # fork 专项：导入/改名/前缀/consent/watchdog/resources
node test/ledger-io.test.mjs            # F2 台账快照/写锁/并发/归档
node test/addressing.test.mjs           # F3 统一寻址（单/数组、team/resident/id:）
node test/task-flow.test.mjs            # F4 send.task 显式台账/幂等/预检前置
node test/status-watch-f5.test.mjs      # F5 compact status/help/disarm-team + t-85 R2-2/R2-3 残留
node test/summon-recover-shell.test.mjs # F6 summon 壳层 + recover lifecycle 外壳（桩注入；含 t-87 非法参数/列表输出）
node test/security-fixes.test.mjs       # t-85 B2/B3/S1 + R2：B3-R 地址任期绑定、幂等重试、权威快照
node test/lifecycle.test.mjs            # A2 lifecycle 引擎（隔离 profile 桩）
node test/policy-migration.test.mjs     # A1 单写策略/离线迁移
node test/release-0101.test.mjs         # t-171/t-173/t-175/t-176 0.10.1：名册/招人/面板读数/文本与复核修复 + revive-batch 回归（48 条）
node test/v2-team-core.test.mjs         # 0.10.2 第一步：团队结构/核心函数/旧 policy 归一化契约（31 条；独立新存储，不触旧工具/旧数据）
node test/v2-tools.test.mjs             # 0.10.2 第二/三步 2a/2c/3a/3b：v2 投递层 + send/phone/roster/team/summon/status 契约 + role duty 字段/快照注入/失败零写 + 发送限速/临时禁言/状态读数/apply 生命周期 + 复核修复（send block 竞态、duration 最小 1ms 归一、严格 ISO blocks/duty）+ 上下文换班预警 3b（阈值/压缩策略/配置校验/越线提醒去重与再报/冷会话跳过/投递失败重试/status/timer dispose/竞态）（80 条；真实 v2 store 落盘 + stub 宿主，不碰 live）
node test/v2-task-handoff.test.mjs       # 0.10.2 第二/三步 2b/2c/3a：v2 task（含 activity/任务看门狗周期/重启宽限/投递失败重试/竞态与代次/瞬时读失败保留去重状态）+ handoff AGC（六项证据硬节/头部事实/模板升级/日志原子提交/no-clobber/日志与正文短写校验）+ inFlightTasks + status 在飞任务契约（55 条；真实新文件存储 + stub 宿主）
npm run test:refactor                   # 仅以上新增重构定向测试
npm run test:lifecycle                  # lifecycle + policy-migration
npm run test:all                        # 以上全部套件依次运行
npm run test:fork                       # 仅 fork 专项
npm run test:release                    # 仅 0.10.1 回归套件
```

> **0.10.2 第二步 2a v2（尚未替换旧工具；feature flag 默认关）**：团队数据走独立 `$DSH_HOME/team-agency/teams-v2.json`（`teamsV2FilePath`），授权走 `auth-v2.json`；旧 `policy.json` 新版不读不写不改不删，第三步迁移才只读抽取一次。v2 锁文件为 `<dataFile>.lock` 与 `<dataFile>.team-<teamId>.lock`，进程崩溃/被强杀后可能残留，需确认无持锁进程后按字面量路径手工清理；锁**不可重入**，持锁回调内不得再调用 core 写方法（否则 busy 重试至超时报错）。团队指令只能由人工 `core.human.setTeamInstructions` 修改（需确认）；`createTeam` 不接受 `instructions`。**开关**：`TEAM_AGENCY_V2=1`（精确值 `1`）时 `apply` 走独立 v2 运行时，只注册 v2 六个工具（`team_agency_send`/`team_agency_phone`/`team_agency_roster`/`team_agency_team`/`team_agency_summon`/`team_agency_status`），整段跳过旧 import/policy/lifecycle/watchdogs/旧工具；未设该环境变量时旧 0.10.1 路径与旧套件逐字不变。v2 投递层提供冷会话按 id resume（E1 参数：`agentPreset` + `modelSelection.lastUsed`，按 sessionId single-flight；`SessionAlreadyOwnedError` 且已活则直接投；恢复后重验现任/拓扑；失败只报错不换人；running→steer、idle→followup），供 send/phone 复用；phone 授权只写 `auth-v2.json`（允许本次/始终允许记住发送方/配对双向免确认/拒绝；默认拒绝、无屏蔽、不读旧 policy 授权字段）；block-member/unblock-member、任务看门狗与上下文水位仍留第三步。投递层在 ensureLive/resume 前校验目标会话 cwd 为存在目录（live 取 agent.session.header.cwd、冷目标取 observeSession 的 header.cwd；缺失/非目录→refused workspace-unavailable，不 resume 不唤醒不投递）；phone 先在无 agent 的中性 userQuestions 对话框完成授权，拒绝/超时/abort/未识别绝不唤醒冷目标，授权后才 ensureLive；phone/delete 答卷严验 question id 与恰为单一选项，超时或 exec.signal.abort 后的迟到答案一律拒绝（auth-denied / confirmation-denied 零执行）；send 每个目标在 resume 前与 resume 后均复核现任/资格（被撤下者不唤醒），结果按 resultIndex 写回；summon 用 core.claimVacantRole 锁内 vacant 条件绑定（并发恰一成功，另一方 created-unbound 不覆盖现任）。

> **0.10.2 第二步 2b v2（flag 内新增 task/handoff；工具 6→8，仍默认关）**：v2 注册 8 工具（send/phone/roster/team/summon/status/task/handoff）。**task**：新 `teamRoot/tasks-v2.jsonl` append-only JSONL（每事件一行、确定性转义；新编号 t-1 起；旧 `tasks.md` 不读不写不删）；`start`/`done`/`abandon`/`get`；start 仅 coordinator、assigneeRole 不得为 coordinator、同角色最多 1 条 open、按角色现任投递任务书（含目标/输入/产出验收/请回执“收到 t-N”），投递失败落账 delivery refused 并系统 abandoned 回滚释放锁、返回 `delivery-failed`（不换人、不伪装失联）；done 仅绑定 `assigneeSessionId`、同结果重复 done 幂等 no-op、不同结果/已 abandoned 拒绝、done 后经 delivery 通知 coordinator（失败不重开）；abandon 仅 coordinator 且须宿主核实绑定会话不存在/不可恢复/读取错误（冷但可读/慢/no-reply/单次工具报错不算），记录 reason/evidence、不计 done；open 任务经 `inFlightTasks` 阻止该角色 set-role/clear-role/remove-role 与删队，done/abandon 后放行；任务记录 `{team,taskId,assigneeRole,assigneeSessionId,startedAt,status,brief,result?,doneAt?,abandonedAt?}`。**handoff**：新 `teamRoot/reference/handoff-template.md`（5 硬节 mission/in-flight/commitments/unknowns/task-and-goal + 3 软节 first-actions/team-map/conventions）；`teamRoot/handoff/handoff-v2.jsonl` 元数据 + `handoff-h-N-vV.md` 内容；submit 仅该角色现任、校验 5 硬节存在且非空（空/仅注释不算）、同 team/role 复用 handoffId 且 version 递增、返回 handoffId+version+digest；deliver 仅 coordinator、校验目标为团队现任成员/角色现任、绑定最新版本并记录、经 delivery 通知目标阅读；read 仅被 deliver 绑定的目标新成员可读（coordinator/原作者/其他成员不可读，除非自身也是绑定目标），返回绑定版本正文+元数据并校验 sha256，记录 ack（版本/时间），软门只证明读取版本；旧 `handoff-*.md` 不读不动；元数据/内容损坏 fail-closed（handoff-corrupt）。**status**：完整卡与 compact 显示 open 任务（taskId/assignee/绑定会话/开始时间）；help 更新为 8 工具。（注：2c 起 handoff 模板/硬节/头部事实/通知已改为 AGC，见下方 2c 段与 interfaces §6.3。）

> **第二轮复核修订（teamId 隔离 / 竞态 / abandon / handoff 身份）**：v2 task/handoff 事件与记录均带 `teamId=team.id`，解析强校验；所有操作、status 在飞任务与 `inFlightTasks` 只按同一 `teamId` 过滤/校验——删旧队后同名同 teamRoot 重建的新 team（新 UUID）看不到/不能操作旧 task/handoff（task-not-found/handoff-not-found），旧记录留盘带旧 teamId 不受影响。**编号口径**：taskId/seq 与 handoffId/seq 都是各自文件（每 teamRoot 一份）内的全局高水位——`tasks-v2.jsonl` 的 taskId 全局递增 `t-1,t-2,...`（同 teamRoot 重建的新队不复用旧号也不可见旧号）；**`handoffId` 按 teamRoot 的 `handoff-v2.jsonl` 全局递增 `h-1,h-2,...`（跨角色/跨同名重建不重置），同一 `(teamId, role)` 再次 submit 复用该 handoffId 并递增 `version`**，旧版本内容文件保留。**并发**：core `setRole`/`claimVacantRole` 在锁内 `sessionExists` await 后、写前复检 `hasInFlight`（setRole 卡在 listSessions 时 task.start 成功 → setRole 以 in-flight-task 零写拒绝；二者不可同时成功）。**start 投递竞态**：任务落账即 open，assignee 可在任务书投递完成前 done（统一口径接受）；投递失败仅对仍 open 的任务追加系统 `abandon(delivery-failed)` 并返回 delivery-failed；若已 done/abandoned 则保持终态、不追加第二终态、不报 corrupt，start 返回真实 status（done → ok:true/status done/task done/delivery refused）；投递 delivered 但已 abandoned → ok:false task-abandoned/status abandoned。**abandon 资格**：有成功 `delivery(assign,delivered)` 记录的才走宿主核实——live 且 workspace 可用→不合格 assignee-live；live 或冷但 header.cwd 缺失/非目录→eligible `assignee-workspace-unavailable`；冷可读且 workspace 可用→不合格 assignee-exists；observeSession 仅 NotFound→eligible assignee-missing、Corruption→eligible assignee-unrecoverable，其它读取错误→cannot-verify；listSessions 回退仅真实数组不含 id→eligible missing，数组含该会话按 workspace 可用/缺失判 exists/workspace-unavailable，null/非数组/抛错→cannot-verify；缺宿主能力/agents.get 抛错→cannot-verify。**没有成功 delivery(assign,delivered) 记录的 open 任务**（start 第二次 update 失败/崩溃残留/投递未知）→ coordinator 可直接 abandon（verification.reason=`no-delivery-record`/code=`delivery-unknown`）释放角色锁。**handoff**：deliver 期间/之后复核目标身份（targetRole 现任仍=targetSessionId）；身份失效→不写 deliver 事件、零 binding、返回 target-changed/team-changed（失位者与替换者均不可 read）；只有身份有效且仅通知失败才记录 binding outcome=refused 并返回 delivery-failed（目标仍可 read，软门设计允许）。read 再次复核 reader 仍是绑定 targetRole 现任，被撤下→target-changed 拒绝、不返回正文、不追加 ack。

> **第三轮小修（t-180 start 的 abandon 窗口；handoff 微窗为已知可接受）**：delivery 层 `enqueue` 增加可选同步 `beforeEnqueue` 校验回调（send/phone 不传，行为不变）；task start 在 `ensureLive` 完成后于 task 锁内重读任务状态并执行入队（`beforeEnqueue` 在 steer/followup 前复核 open）：若任务已非 open（abandoned/done）→ 不入队、不唤醒投递、记录 `delivery(assign)` refused（reason `task-abandoned`/`task-done`）、无 delivered 记录；abandoned → start 返回 `ok:false task-abandoned`/status abandoned，done → `ok:true status done`（不追加第二终态、不报 corrupt）；abandon 的 `no-delivery-record` 门在锁内复检，若核实期间已出现成功 `delivery(assign,delivered)` → 拒绝 `abandon-not-eligible`（对称竞态闭合）。**handoff deliver 已知可接受微窗**：通知后身份复核完成、等待 handoff 日志锁期间目标被撤下 → 仍会追加 deliver 事件并返回 ok（极窄）；`read` 每次重验 reader 仍是绑定 `targetRole` 现任，被撤下者一律 `target-changed` 拒读、不返回正文、不追加 ack，作为兜底（协调者裁定可接受，不硬修）。测试 35 条。

> **0.10.2 第二步 2c（role duty 快照注入 + handoff AGC）**：**role duty**：Role 增 `duty`（字符串、可为空；`add-role` 可带 duty、`set-role-duty` 仅 coordinator 可改、roster get 显示职责）；纯指导文本，不参与权限/拓扑/授权/禁言判定。注入点：DSH 0.4.0-rc.1 `ctx.systemPrompt.section()`（插件级段 `team-agency:role-duty`，order=TEAM_POLICY+1=601，`interpolate:false`，按 `context.agent.id`/`context.session.id` 读取 `$DSH_HOME/team-agency/duty-snapshots-v2.json` 的按 session 绑定快照）；`set-role` 与 `claimVacantRole`（summon 绑定）那一刻快照；之后改 duty / `clear-role` / `remove-role` 都不回头改已绑会话 prompt；下一次 `set-role`（含同一现任重申）重新快照；绑定到无 duty 角色 → 空快照并撤回旧指令。注入失败（快照落盘失败）→ `set-role` 返回 `duty-inject-failed` 且零名册变更/绑定未写入（roster 写失败时尽力回滚快照）。宿主无 systemPrompt 服务时 duty 仅存档不注入（`applyV2` 在服务可用时经 `ctx.inject` 补注册）；coordinator 角色不可 `set-role`（其 duty 仅名册存档）。**handoff = AGC**：模板改为六项证据硬节 `Changed / Verified / Not verified / Open questions / Repository / Next action`（+可选 `Notes`；旧 mission 五节不再接受）；submit 支持可选 `notes` 参数；插件自动生成文档头部事实（team/id、role、Previous 前任、Current 作者、Submitted at、Version、Open tasks 来自 roster 与 `tasks-v2.jsonl`；并注明“头部事实由插件生成，作者不要手改”）；存储文档 = 头部事实 + 作者正文，digest=sha256(存储全文)；既有旧内置模板自动原地升级为 AGC（templateStatus=upgraded），自定义/已修改模板不覆盖（templateStatus=custom-kept + warning）；deliver 通知加“对照 Repository 与任务记录核验，发现不一致先报告”；read 返回头部事实+正文+ack（软门、sha256、teamId 隔离、read 重验现任不变）。测试：v2-tools **62**（duty 字段/工具/快照/权限无关/注入失败/绑定竞态/0 字节快照/发送限速/临时禁言/状态读数/apply 生命周期）、v2-task-handoff **48**（AGC 六节/头部事实/notes/模板升级与自定义保留/核验通知/提交锁内事实/日志原子提交/log 与正文短写校验/no-clobber/activity 事件/watchdog 周期·重启宽限·投递失败重试）、v2-core **31**。 **宿主补丁依赖（真机 rc.1 隔离宿主实测）**：`ctx.systemPrompt.section` 本身是 rc.1 公开能力（未加补丁的 stock 组装器也会按 `context.agent` 输出正确段文本）；但 wire 上的“原地更新/撤回”依赖已部署的 `system-prompt-rebuild-in-place` 补丁——匹配补丁组本地 LlmAdapter 实收 system 标志序列 **A/A/B/B/B/C/空**（`{{cwd}}` 字面保留，hook.log 记 PID+SHA）；未加补丁的 stock rc.1 组组装段文本同样正确，但 wire 末轮历史 system 仍含旧 A、B、C。故**不能把完整撤回推广为 stock rc.1 能力**；未装该补丁的环境下快照/组装文本正确，但历史 system 块不会自动清理。 **复核加固（verifier duty.log / agc.log / templates.log 后修复）**：duty 快照 `binder.commit` 在写名册前再复检一次 in-flight（role 过滤），被拒则 rollback 快照并抛 `in-flight-task`、零名册写入（快照异步写期间 `task.start` 成功 open 与换人不可同时成功）；现存 `duty-snapshots-v2.json` 为 0 字节/截断/重复 sessionId/错误 schema 一律 fail-closed（`duty-snapshots-corrupt` → set-role 返回 `duty-inject-failed`、名册/快照文件原样；只有文件缺失才当空库）。handoff `submit` 在取得 handoff 日志锁后重读现役/角色/tasks，生成头部事实（失位→`not-role-incumbent` 零写入；放行后头部为新鲜值）；模板仅在日志校验通过且 submit 落账成功后、对旧内置 2b 模板**逐字精确匹配**（仅归一 CRLF→LF，不 trim）才原地升级——损坏日志/追加失败不改模板、不覆盖修改版（4 空格前缀也算 custom-kept）；内容文件写成功但日志 append 失败时清理本次新建内容文件（无孤儿、版本不跳号）。 **后段加固（fsync EIO / 同名遗留）**：handoff 日志提交改为「完整下一份日志写临时文件 + fsync + 原子 rename 覆盖」——write/fsync/close/rename 任一步失败原日志字节原样、仅清理临时文件，submit 仅清理本次新建且内容仍与本次文档一致的正文；失败提交不推进版本，重试同一版本，deliver/read 不会 handoff-corrupt。内容文件最终名 **no-clobber**：目标版本名已存在未登记遗留/孤儿文件时拒绝 `handoff-content-exists`（不覆盖不删除，零写入）；清理绝不删非本次新建文件。

> **handoff 内容文件 no-clobber 与崩溃残留人工恢复**：`writeContent` 对最终文件名 no-clobber（写前与 rename 前 `lstatSync` 检查）。若 `submit` 返回 `handoff-content-exists`，表示 `teamRoot/handoff/handoff-<id>-v<N>.md` 已存在但 `handoff-v2.jsonl` 无对应 submit 事件（未登记遗留/孤儿/自定义文件）；插件**不会覆盖或删除**它。人工恢复：① 查看该文件与 `handoff-v2.jsonl` 末条 submit/version，确认是否旧版遗留或上次崩溃残留；② 若要保留，把它移出 handoff 目录（如移到 `teamRoot/handoff-originals/` 或 `teamRoot/reference/` 并自行命名），日志不会引用它；③ 若确认是崩溃残留且不需要，按删除规矩用**字面量绝对路径**手工删除（本插件不自动删未知/遗留文件）；④ 再次 `submit`，版本号仍按日志最新 version+1（不跳号、不因遗留文件改变）；⑤ 崩溃可能留下 `*.tmp-*`（如 `handoff-v2.jsonl.tmp-*`、`handoff-h-*-v*.md.tmp-*`），它们不会被读取，确认位于该 `teamRoot/handoff/` 下且为崩溃残留后手工清理；⑥ 若日志本身 `handoff-corrupt`，保留现场交人工核对（校验失败的提交不会升级模板、改日志或删既有正文）。

> **0.10.2 第三步 3a（任务看门狗 + 发送限速 + coordinator 临时禁言）**：**任务看门狗**：open 任务从 `start` 起计时，`lastActiveAt` 初始=startedAt 并持久化于 `teamRoot/tasks-v2.jsonl`（新增严格校验的 `activity` 事件）；**只认 assignee 自己发出的有效队内 `send`（发给谁都算，含被拒目标/被限速的投递尝试；被禁言者被路由拒绝的 send 不算）刷新**；coordinator probe/他人消息/session 非 idle/step/工具活动不算。每 N 分钟一个对齐周期（`lastActiveAt + k*N`；默认 10 分钟，`createV2Runtime` 选项 `watchdogMinutes` 可配），周期内无活跃且未 done/abandoned → 经公共投递层提醒该队 coordinator（taskId、角色、绑定 session、已持续、距上次活跃、提醒次数、session 读数：存活/运行态/最近活动/上下文水位若可得）；**每周期最多提醒一次**，递送失败记录 `lastError` 不崩溃、下轮轮询重试（不计数、不把任务当 done/abandoned）；不自动戳 assignee、不自动 done/abandon；任务 done/abandoned 后停。看门狗由 `applyV2` 在 `ctx.effect` 内启动（runtime internal timer，`unref`），卸载/dispose 清理；`createV2Runtime` 不自动 start。重启恢复：`start()` 重扫 open 任务+`lastActiveAt`；对已超时任务先等启动宽限（默认 5000ms，选项 `watchdogGraceMs` 可配），宽限到期只补一次当前周期提醒，之后回到对齐周期边界；提醒计数/lastReminderAt 为 runtime 内存状态（重启归零），lastActiveAt 持久。**发送限速（仅 send）**：按发送方 session 内存滑动窗口，默认 30 目标/60,000ms（`createV2Runtime` 选项 `sendRateLimit:{limit,windowMs}` 可配；时钟可注入 `now`/`rateLimiter`）；逐目标扣费（roles[]/广播每目标 1 次），超限目标 `refused(reason=rate-limited)` 且不投递不唤醒（路由检查早于 ensureLive/resume），其余合法目标继续；1 对 1 超限同样拒绝；重启计数清零；phone/task/handoff 不受限。**临时禁言**：`team_agency_team` 新增 `block-member`（team, role, durationMinutes? 默认 30、上限 1440，reason?）与 `unblock-member`（team, role），仅该队现任 coordinator；角色须存在且非 coordinator；持久写入新文件 `<teamRoot>/blocks-v2.json`（严格 schema/字段/未知字段/重复校验，损坏 `blocks-v2-corrupt` fail-closed；按 teamId 隔离，同名同 teamRoot 重建不继承；重复 block 更新 until；到期按时间自动失效（读时忽略、下次写清理）；unblock 幂等）。效果：**路由层**拒绝被禁言角色现任的队内 send（单发/多选/广播；顶层 `ok:false error.code=member-blocked`，results 为空，不投递不唤醒任何目标）；其他成员发消息给被禁言者仍可达；task.done / handoff.submit / 名册变更不受影响；block 结果明确写清角色禁言至 ISO、原因与“请 coordinator 自行向用户报告”。**status**：full/compact 显示 open 任务 lastActiveAt/提醒次数/下次提醒/上次提醒失败（compact 含 `lastActive=`/`reminders=`/`next=`）及被禁言角色与到期（compact 行 `team/block:<role> until=...`）；任务看门狗占位已替换为读数（上下文水位仍占位）；`help` 更新为 3a 口径。测试：v2-tools **65**、v2-task-handoff **55**、v2-core **31**。
> **0.10.2 第三步 3a 复核修复（verifier race/edge/recover）**：**watchdog 并发**：`deliverReminder` 每个 await（读团队/现任/ensureLive 等）后检查运行代次（`generation`/`isActive`），`dispose()` 递增代次并清状态；最终 enqueue 前重读 `taskStore.listOpen(team)` 重验任务仍 open 且 lastActiveAt 未变（assignee 已 send 刷活或任务已 done → 放弃旧提醒、不入队；活动刷新则重置提醒周期，任务关闭则清读数）；投递成功才更新 reminderCount/lastReminderAt；dispose 后不写回 states/readings（不复活）。某队 `listOpen` 瞬时读失败时保留该队旧 states/readings（`lastRemindedCycle` 不丢，同周期恢复不重复提醒），下周期正常。`collect` 的 stale 分支与 `tickInternal` 同样按代次保护。**status 以最新账本为准**：`describe(team, openTasks)` 发现账本 `lastActiveAt` 与缓存不一致时重建读数（lastActiveAt=账本值、nextRemindAt=lastActiveAt+period、启动宽限内用 graceUntil、保留 reminderCount），send 刷活后立即 status 显示最新。**send 禁言竞态**：`verifyTargetNow` 在每次复核（pre-verify 与 post-ensureLive）重查 `blockStore.listActive`，ensureLive 等待期间 block-member 成功 → 该目标 refused(member-blocked) 不投递不唤醒。**任务日志原子 append**：`task-store.js` 的 `appendLineSync` 改为与 handoff 相同的原子提交（旧日志+新行→tmp 文件 wx→单次 write 校验 `written===buf.length`（短写抛 `short-write`）→fsync→close→rename；失败只 unlink tmp、原日志字节不变），可注入 `writeSync/fsyncSync/closeSync/renameSync` 钩子；activity 写失败仍被 send 降级为 advisory（send 仍 delivered），之后 done/看门狗照常。**禁言时长精度**：`block()` 将 `durationMs` 归一为 `Math.max(1, Math.round(durationMinutes*60_000))`（1e-6 分钟→1ms，不再因舍入 0 报 blocks-v2-corrupt）；`team-admin.js` 仅 `durationMinutes===undefined` 用默认 30（`null` 走 invalid-args）。**严格 ISO 时间戳**：`team-validate.js` 导出 `isStrictIsoTimestamp`（`YYYY-MM-DDTHH:mm:ss(.fraction)?(Z|±HH:MM)` 且 Date.parse 有效），task-store/block-store/handoff-store/duty/team-core（createdAt、history from/until）统一使用；`'1/1/2099'`、缺时区、空格格式均被拒（tasks-v2-corrupt / blocks-v2-corrupt / handoff-corrupt / duty-snapshots-corrupt / store-corrupt）。测试：v2-tools **65**（+`v2-send-block-race`、`v2-block-duration-precision`、`v2-strict-iso-blocks-duty`）、v2-task-handoff **55**（+`v2-watchdog-race-activity`、`v2-watchdog-race-done`、`v2-watchdog-race-dispose`、`v2-watchdog-status-fresh-ledger`、`v2-task-activity-shortwrite-safe`、`v2-watchdog-transient-list-error`、`v2-strict-iso-task-handoff`）、v2-core **31**。
> **0.10.2 第三步 3b（上下文换班预警 · handoff-alert）**：**模式/配置**：team `contextMode: compact | handoff-alert`（compact 不监控）；handoff-alert 团队带 `contextWatch={thresholdPercent: 70 默认（整数 1–99）, roles?: 角色名数组（省略 = 所有非 coordinator 现任角色；coordinator 永不入 scope）}`；`team` create 可带 contextWatch，新增 `set-context-watch`（coordinator only，team, thresholdPercent?, roles?）修改阈值/范围；显式 roles 须已存在且非 coordinator（role-not-found / reserved-role）；仅改阈值时已删角色忽略，全部不存在要求显式重设 roles；compact 团队设置→invalid-context-watch；旧 handoff-alert 档缺 contextWatch 读取归一默认 70/all；未知字段/非整数百分比/空 roles → invalid-args / invalid-context-watch。**校验**：W=contextPressure.contextWindow；A=ceil(W×p/100)；T=floor(min(W×r, W−H))（默认 r=0.9、H=32768，从 dsh-compaction-basic 的 resolved config/modelPolicies 可读即用——`ctx.get("compaction")?.config` 或 runtime `getCompactionConfig` 注入，E3 真实 preset isolate 未解时用默认）；要求 0<A 且 100A+5W<100T（5 个百分点余量）；设置/修改时对当前活动可见窗口校验，违反→invalid-threshold 零写入；无可校验窗口可先存，运行时窗口/策略不合法→不报警并在 status 标配置不合法。**读数**：仅活动会话（agents.get 存在）；优先 `sessionProjections.getProjections(agent.session,["contextPressure","modelSelection"])`，否则 `sessionQuery.observeSession(id,{projectionMode:"all"})` 的实时投影；冷会话跳过（observeSession 历史快照绝不作为实时）；失败 turn 只有 `{surfaceTokens}` 时视为无读数、不当 0%。**提醒**：pressureTokens≥A → 经公共 delivery 提醒该队 coordinator（角色/会话/tokens/W/百分比/阈值 A/T/档位/已提醒次数；建议 handoff + 与用户确认后 set-role；不自动换人）；同档只提醒一次；回落低于 A 重置、降到较低档后再升、上涨到更高档（阈值之上每 5%·W 一档）、角色换人或 contextWatch 配置变更后可再提醒；投递失败不抛、记 lastError、下轮重试；await 后检查 generation/dispose，最终 enqueue 前重验团队/模式/签名/现任/coordinator 并重读压力（回落则放弃）。监控器 `lib/v2/context-watch.js`：`createContextWatcher({core,agents,sessionQuery,sessionProjections,delivery,get,getCompactionConfig,now,pollIntervalMs=30000,setTimer,clearTimer,logger})`；`applyV2` 在 `ctx.effect` 启动（disposer label `team-agency-v2: context-watch`）、dispose 清 timer/状态；与 task watchdog 独立并存；runtime 选项 `contextWatchPollIntervalMs`、`contextWatcher`（注入/`null` 关闭）、`sessionProjections`、`getCompactionConfig`。**status**：handoff-alert 团队 full/compact 显示 scope 内活动会话 tokens/W/percent/阈值 A/压缩点 T/是否越线/档位/提醒次数/上次失败，配置不合法与无读数单列；compact 团队标注 compact 模式不监控；冷会话跳过单列；base 增 contextWatcher.{pollMs,lastTickAt,lastTickError}；help 3b。**3b 复核修复（verifier race.log:6–10 / dip.log:1–3）**：deliverAlert 成功返回实际投递档位 `outcome.tier`（enqueue 前重读压力所得），collect 写回 `state.tier` 与 `readings` 用 `outcome.tier`（不再用旧的 `row.tier`）——等待 `ensureLive` 期间升档/降档后按实际投递档位记录，下一 tick 不重复报、真正升档不漏报；**无读数**（仅 `{surfaceTokens}`/失败 turn）与窗口/策略不合法不再清 tier、不视为回落（保持原档位/去重状态，仅 lastError 记录 invalid-threshold）；冷会话/暂时空缺的 in-scope 角色也保留去重状态（再活动同档不重复提醒、alertCount 保持）；只有真实可读 pressure 低于 A（或降到较低档）才重置/降档。**stale 压力回落采纳最终读数**：等待 `ensureLive` 期间真实压力回落（低于 A→档位 0，或降到较低档）导致旧提醒取消（`stale pressure-dropped`）时，deliverAlert 返回最终重读的实时读数/档位/阈值，collect 将其写回 state/readings（tier 重置或降到实际档位、读数字段用最终值、alertCount/lastAlertAt 保留）——下次真正重新越线能再提醒（不被旧的高档位吞掉）。测试：v2-tools **80**（+15，含 `v2-context-watch-tier-drift`、`v2-context-watch-no-reading-keeps-tier`、`v2-context-watch-dip-adopts-final`）、v2-task-handoff **55**、v2-core **31**。

当前读数（2027-01-01，`dsh-team-agency@0.10.1`，隔离 `DSH_HOME` 下跑 `npm run test:all`，exit 0）：host 半边 **1878/0**、client 半边 **379/0**、`adaptation-030` **8/8**、`adaptation-040` **5/5**、`agency-fork` **30/30**、`ledger-io` **10/10**、`addressing` **7/7**、`task-flow` **9/9**、`status-watch-f5` **13/13**、`summon-recover-shell` **13/13**、`security-fixes` **44/44**、`lifecycle` **22/22**、`policy-migration` **15/15**、`release-0101` **48/48**，全部 exit 0。测试运行依赖宿主提供 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-session-reference` 等，并从本地/node_modules 解析 `schemastery`；不要用 `node --test`（沙箱下 spawn 受限），按上面的直接 `node ...` 命令运行。字号/体积检查按规范化 LF 字节统计。

历史套件口径：`4efede8` 原版 `release-0101` 44 条在其自身代码上 44/44；同一原版文件原样跑在 `e0da271` 新代码上为 **42/44**（失败恰为两条 t173 旧断言：旧 `team=""`/旧 team member 恢复期望与新 stale 判型冲突、旧 0 项文案断言与新分列文案冲突——这两条旧断言已按新规则改写为 **预期 supersede，不是回归**）。`aec9938` 原版 42 条在 `e0da271` 上 42/42。

## License & Credits

- **Fork additions/modifications**：**MITNC-1.0**（MIT + No Claude，target Anthropic）— 见 [`LICENSE-MITNC`](LICENSE-MITNC)，`Copyright (c) 2026 KX99Ex`。
- **Upstream `dsh-team-link` parts**：**MIT** — 见 [`LICENSE`](LICENSE)，上游版权声明原样保留。
- **Credits**：本仓库 `dsh-team-agency` fork 自 [`shenhuanageshei/dsh-team-link`](https://github.com/shenhuanageshei/dsh-team-link) v0.9.0；`dsh-team-link` 自身早年继承自 [`PwnKY/dsh-session-link`](https://github.com/PwnKY/dsh-session-link)，深链复制、`/s/<id>` 打开器与深链上下文注入随上游保留。感谢上游工作。

历史设计文档见 [docs/](docs/)。
