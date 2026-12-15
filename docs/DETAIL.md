# Team janitor

一句话：**只归档、不删除；可恢复；看得到子代理结束后的结果。**

适用于 DSH 0.3.0-rc.2+（`engines.dsh: "^0.3.0-rc.2"`），纯 Host ESM 模块（无浏览器部分）。从 npm 安装（`plugin_manager install_bundle @xian-yu-zhao/dsh-team-janitor`），或克隆本仓库后在 DSH 的 **Plugins → Add plugin** 选择文件夹（本地开发直接用 `link:D:\path\to\dsh-team-janitor`）。插件给调用方（树根或任意能派活的子代理）提供三个模型工具，全部只作用于**调用者自己的子树**：

| 工具 | 作用 |
|---|---|
| `team_overview` | 结果视图：每个成员一行「名字 + 状态 + 收尾原话」。状态为 `running` / `done` / `failed` / `refused` / `aborted` / `idle` / `closed` / `unknown`，另附 `closable`（调用者自己可关的后代，有结果的在前，运行中的不列）。`lastWords:false` 只给名字与结果 |
| `team_close` | 关闭指定后代（名字或 session id）：归档会话（可逆，不删任何东西）+ 请求停止其运行中的工作及其后代；整批只做一次结算轮询，逐条回报 `outcome`（`closed` / `already-closed` / `duplicate` / `unknown` / `refused` / `cancelled` / `failed`）与 `settled`（`true` 已释放 / `false` 仍驻留） |
| `team_restore` | 取消归档：恢复可见与可继续；可选 `prompt` 在恢复后立即投递（恢复并继续，冷目标会重新占槽）；一次性子代理不接受 `prompt` |

`team_sweep` 在 2.0.0 被移除（与 `team_close` 重复，且「先预览再执行」多一次模型往返）：原来 `team_sweep({ preview:false })` 的用法改为 `team_close({ agents: [...] })`，名字取自 `team_overview`；预览调用可以整段删掉，因为 `team_close` 本来就会逐条回报 outcome，打错名字只是多一行 `unknown`/`refused`。

## 结果视图：状态怎么投影

状态按以下优先级判定（先命中先返回）：

| 顺序 | 条件 | 状态 |
|---|---|---|
| 1 | 会话在归档集合 `archivedSessionIds` 里 | `closed`（仍带 `result:` 上次结果与收尾原话） |
| 2 | `ctx.agents.get(id).status === 'running'`（无 `agents` 时退回目录条目的 `activity === 'running'`） | `running`（隐藏上一次运行的旧原话） |
| 3 | 有 `subagent/end` 结果记录 | `done`（completed）/ `failed`（error、max-tokens）/ `refused`（refusal）/ `aborted`（aborted）；其它后端变体 → `unknown` |
| 4 | 无记录，但本进程见过该 id 的 `subagent/start`（在 1024 条有界启动记录里） | `idle`（看着它启动，还没记到结果） |
| 5 | 无记录（内存与磁盘都没有），且未见过启动（或启动记录已被挤出） | `unknown` |

**宁可报 `unknown`，不许把「没有记录」说成「已完成」。** 记录来自内存缓存与磁盘文件（见下节）：只要任一有记录，就按 `stopReason` 投影；两边都没有记录的成员，说明它结束在插件第一次看到它之前，如实报 `unknown`。

`idle` 的证据是进程内一份有界的**已见启动**记录：监听 `subagent/start`，把 `info.id` 记入 1024 条的 FIFO（与结果缓存同款 trimming）。DSH 0.3 的 `listDescendants` 行不再带 `createdAt`（被宿主显式剥掉），2.x 用「`createdAt` 晚于插件启动时刻」判断 `idle` 的做法已不可用，因此改为「亲眼见过启动」。`subagent/start` 对 one-shot / external 运行也会发，多记几个不参与花名册的 id 无害（有界）。`team_restore` 删除结果记录后，该成员若见过启动 → `idle`，否则 `unknown`。启动记录只活在进程内，重启后不会重建，无结果的成员回落为 `unknown`（不猜）。树根自己不是子代理运行，`team_overview` 对它单独取 `running` / `idle` / `closed`。

原始 `stopReason` 会保留在输出的 JSON 里；当状态本身说不清时，渲染文本里也会写出来，例如 `[failed: max-tokens]`、`[unknown: transport-broke]`。已知取值来自 `@deepseek-ai/dsh-subagent` 的 `SubagentStopReasonMap`：`completed` / `aborted` / `error` / `max-tokens` / `refusal`（该联合类型可被后端扩展，所以未识别的取值一律 `unknown`）。

## 结果缓存与落盘文件

监听只读事件 `subagent/end`，按其 `SubagentRunEndInfo`（`{ runId, provider, parentSessionId, id, local, stopReason, lastAssistantMessage? }`）记录 `{ stopReason, endedAt, excerpt, runId }`：

- 上限 256 条，FIFO 淘汰（长会话可能见上千次运行），内存与文件用同一份裁剪顺序；
- `excerpt` 取 `lastAssistantMessage` 的文本、压平空白、截断到 100 字（成本分摊到每次调用）；
- `team_restore` 成功后删除该成员的记录并**立即**写盘——上一次运行的结果不属于重开后的新回合；
- 缓存只为花名册服务，异常一律吞掉，绝不打断事件分发；
- 3.0.0 不改文件格式（仍 `version: 1`），2.x 留下的 `results.json` 无需迁移。

### 文件位置与格式

`<DSH 主目录>/team-janitor/results.json`，`<DSH 主目录>` 先看环境变量 `DSH_HOME`，没有就用 `os.homedir()/.dsh`（即默认 `~/.dsh/team-janitor/results.json`）；目录不存在时创建。

```json
{ "version": 1, "updatedAt": 1700000000000,
  "results": { "<成员 session id>": { "stopReason": "completed", "endedAt": 1700000000000, "excerpt": "…", "runId": "…" } } }
```

- **加载**：激活时读一次并并入内存缓存（同一成员以内存中新到的记录为准，因为合并进的是空 Map）；文件里读取时字段缺失/类型不对的记录直接丢弃，不阻断加载。
- **写盘**：每次 `subagent/end` 后标记脏，并把一波事件合并成一次约 500ms 的写；写盘是**原子**的（先写 `results.json.tmp` 再 `rename`），按同一 256 条顺序裁剪；定时器 `unref()`，绝不拖住宿主进程退出；插件卸载时把窗口里未落盘的记录刷一次。
- **损坏**：不是合法 JSON、`version` 不符、`results` 形状不对——把文件改名成 `results.json.corrupt`，打一条 warn，从空缓存开始。**激活不会因为坏文件失败。**
- **读写失败**（磁盘满、权限不足）：只打日志，内存缓存照常工作。

### 隐私

文件里保存每个成员最后一条回复的前 100 个字符（以及 `stopReason` / `endedAt` / `runId`）。**卸载插件不会自动删除这个文件**，介意的话手动删 `~/.dsh/team-janitor/results.json`。

### 开关 `persistResults`

默认 `true`。在插件 config 里设 `false` 即只用内存（不读也不写文件）：

```yaml
- insert:
    - id: team-janitor
      name: '@xian-yu-zhao/dsh-team-janitor'
      config:
        persistResults: false
```

插件**没有声明 `Config` schema**：声明它需要 `@deepseek-ai/schemastery`，而本插件的硬约束是零 `@deepseek-ai/*` 导入。DSH 的加载器在没有 schema 时把 patch 里的原始 config 对象原样传给 `apply(ctx, config)`（`resolveConfig` 无 schema 即「returns config unchanged」），所以这个值从 patch 能生效，但**插件管理界面不会有对应的表单字段**。

## 工具声明范围（per-agent `include`）

三个工具通过**一个**纯读源经 `tools.include(source)` 进入根工具注册表，不再有 `tools.register(definition, { when })`、`tools.definitions(agent)` 或 `canManageTeam` 探针。放行条件与 2.x 的 `when` 完全同义：

1. `subagents.rootOf(agent).id === agent.id` —— 它是这棵子代理树的根；或
2. `tools.getAll(agent)` 里存在以 `subagent` 开头（`subagent` / `subagent_fork` / 自定义 `subagent_*`）的工具 —— 它本身就能派活（取不到 agent 或探针抛错时**不放行**）。

可见性由按代理对象维护的名字集合决定：`WeakMap` 的键就是 **agent 对象本身**（`tools.get(name, scope)` 查询用的 scope 就是它），`evaluate(agent)` 把集合设为「全部三个名字」或「空集」，代理回收后随 `WeakMap` 自动清理。源只读集合、绝不读 `ctx.tools`（注册表有 inclusion-cycle 守卫），探针只在事件回调与加载时运行。只有 `scope === undefined` 的 unscoped 视图（供 restrict / 工具排序 / 目录提前点名）返回全部三个定义。

重估时机（全部 `try/catch` 包裹，监听器绝不向分发器抛错）：

| 时机 / 事件 | 动作 | 为什么 |
|---|---|---|
| 加载时 | 对 `agents.list()` 逐个求值 | 恢复 / 热重载时已经活着的代理 |
| `agent/created`（serial） | 求值 `payload.agent` | 新代理首步之前完成判定；抛错会让代理创建失败，故同步、无 await、吞异常 |
| `agent-preset/selected` | 求值 `agents.get(sessionId)` | 预设切换改变 delegation 可见性 |
| `subagent/start` | 求值 `agents.get(info.id)`，并记入已见启动集合 | 子代理此刻才完整入树；兼作 `idle` 判定 |
| `subagent/provider-added` / `subagent/provider-removed` | 对当前全部代理重估 | delegation 工具随 provider mount / unmount |
| `tools/change` | 对当前全部代理重估 | 根注册表选择 / 卸载 |

**默认隐藏（fail-closed）。** 从未求值过的代理、`rootOf` / 探针抛错（例如 `agents` 不可用、根注册表尚未就绪）都先不给声明；任一后续事件会重新求值自愈。普通子代理（既非树根、scope 里也没有 delegation 工具）永远拿不到声明，所以约 1.5k 字符的声明成本只由能派活的管理者承担。`tools.get(name, scope)` 会合并「注册 + 预设 restrict + 本插件的按代理集合」，因此预设 deny `team_*` 时工具与卫生提示一起消失；unscoped 视图返回全部定义，预设可以提前 allow / deny。

**与旧 `when` 的唯一语义差**：若某个 delegation 工具在没有任何上述事件的情况下中途出现（或 `ctx.tools` 在求值时尚未就绪），该代理的可见性延迟到下一个触发器——现实组合中 provider / preset / 根变化都会发事件，不存在这种路径。这同时是升级复检点。

**卫生提示**：`systemPrompt.section` 注册一个作用域段，名 `tool:team-janitor`，`order` 取 `systemPrompt.getSectionOrder('TOOL_SUBAGENT')`（取不到时兜底 60），`interpolate: false`。`text(context)` 只读 `context.scope`（基础类型承诺的字段，模型步与请求期 refresh 都携带），用 `tools.get(name, scope) === definition` 过滤出该 scope 真正可见的工具再拼句子；`scope` 缺失、一个都不可见或 `tools.get` 抛错时返回空串。它不再是运行时的 `context` 贡献，不依赖 `agent` / `toolSet`，请求期 refresh 与模型步行为一致——普通子代理与无 agent 装配都不会看到句子。`systemPrompt` 缺失时只是没有提示，工具照常。

**备选路线 B2（仅备查）**：若将来 `include` 的「每次查询读源」承诺失效，可退回全局 `tools.register()`（0.3 中 `guidance` 只在 `register()` 内接线）并给非管理者 `agent.ctx.tools.restrict({ deny: team_* })`。代价是依赖 `agent.ctx` 这个运行时字段与 scope 链继承假设，而且默认全可见、靠 deny 收窄（fail-open 窗口）。注意 **`include()` 不接 `guidance`**：走 include 路线就必须自己注册上面那个 scoped section；改走 B2 则删掉 section、改用定义上的 `guidance`，两条路互斥。

三个工具发给模型的定义（名称 + 描述 + 参数，`{type:'function',function:{…}}` 序列化）合计约 **1.5k 字符**，由 `test/smoke.mjs` 的断言兜住（≤1500）。PTC 根下三工具成为程序绑定，`execute` 仍要求 `exec.agent`；无 agent 的独立调用走 unscoped 视图可达工具，由现有的「requires a calling agent」错误兜住。

## 关闭的语义

关闭 = 停止 + 归档，全部通过 DSH 公共 API 完成：

1. `workspaceRegistry.archiveSession(childId, { stopActivity: true })` 写入持久归档；
2. 会话自身的运行回合被取消（等价用户点停止），运行中的后代被以父因取消；
3. 归档的会话从工作区视图消失；`team_restore`（或用户在界面取消归档）可恢复；
4. 后续模型步由 DSH 内置闸门拦截（3.0 基线 0.3 仍如此）：会话控制器拒绝「自身会话已归档」成员的新模型步，子代理运行时的归档准入还会检查托管祖先——插件不自建闸门；
5. 容量：正常完成的子代理由管理器自动结算并释放槽位，无需插件；归档改变的是活动与可见性，不改变结算保证——空闲成员的 inbox 若还停放着输入，归档后可能仍驻留占槽（DSH 没有公开的 dispose 或清空 inbox 的 API）；
6. 结算确认：整批归档后**只做一次**轮询（约 2 秒预算、200ms 步长、尊重取消）——目标离开注册表则如实回报 `settled`（只陈述观察到的事实：已不在代理注册表里；**不说「腾出了槽位」**，因为成员通常早在关闭前就已完成并释放了槽位），超时仍在则 `still resident — slot may be retained (parked inbox input)`，调用被取消则 `settlement not observed (call cancelled)`；没有 `agents` 服务时如实回报无法观测。

`team_restore` 让成员重新驻留并重新占槽，带 `prompt` 时恢复后立即投递（投递失败不回滚恢复，只在 detail 里说明）。子树判定严格排除调用者自身（不能关/恢复自己）与树根，且「自己 / 树根」检查在目录查找之前——树根不在自己的后代列表里，否则会被误报成 `unknown`。

关闭**不会删除历史**：不删会话目录、不改会话日志、不写墓碑、不删数据库记录。名字不释放（Harness 规则），`list_agents` 的目录条目也永久保留（已关闭成员仍以 `inactive` 出现）。

归档集合（`archivedSessionIds`）是**profile 全局**的：`team_overview` 回答的是「这个会话在本 profile 里是否已归档」；插件没有按对话独立的视图。

## 已知限制

- `list_agents` 只看驻留（`inactive` 不代表完成与否），且条目永久：判断「谁关闭了、谁成功了、谁失败、谁拒答」请用 `team_overview`。
- 结果落盘到 `<DSH_HOME>/team-janitor/results.json`，里面是每个成员最后一条回复的前 100 字（外加 `stopReason` / `endedAt` / `runId`）。**卸载插件不会删除它**；`persistResults: false` 可改为只留内存。文件损坏会被改名成 `results.json.corrupt` 并清空缓存（旧记录因此丢失，但插件不会崩）。
- 早于插件第一次运行就结束、且没有记录在案的成员只能显示 `unknown`——`list_agents` 和会话目录都不提供历史结果，插件不读会话日志。`idle` 只给本进程见过 `subagent/start`、还没看到结果的成员；启动记录被 1024 条上限挤出或进程重启后，这类无结果成员同样回落为 `unknown`（有落盘结果的成员不受影响）。
- 归档不强制释放容量：空闲成员若 inbox 里有停放输入，关闭后可能仍驻留占槽；`team_close` 只说 `settled`，不再声称腾出槽位。
- 关闭不释放名字；会话历史不会被删除（这是设计，不是缺陷）。
- 需要 `subagents`（含 `rootOf` / `listDescendants` / `resolveName`）与 `tools`；`workspaceRegistry` 缺失时插件照常加载，但关闭/恢复工具返回明确的「服务不可用」错误、不碰任何会话。
- `agents` 缺失时 `running` 退回目录条目的 `activity`，且无法观测结算；`systemPrompt` 缺失时只是没有卫生提示。
- 声明条件只能按「本步能否派活 / 是否树根」收窄；达到 `maxDepth` 上限的子代理仍然能看到工具（上限只在调用 `subagent` 时报错），插件拿不到这个信息。
- 事件覆盖边界（3.0 新增）：按代理的声明只在上面那张表列出的时机重算；若某个 delegation 工具在没有触发事件的路径上中途出现（或求值时 `ctx.tools` 尚未就绪），可见性延迟到下一个触发器才恢复；期间默认隐藏、不泄漏。

## 自检

仓库自带零依赖自检，不需要装 DSH：

```sh
npm run check   # lib/index.js 语法检查
npm test        # 断言套件，跑在假的 Cordis context 上
npm run verify  # 两者都跑
```

`test/smoke.mjs` 覆盖：工具声明（`tools.include` 恰好一次、unscoped 源视图 = 三个定义、源纯读不触 `ctx.tools`）、按代理的放行与拒绝（树根 / 能派活 / 纯子代理 / 空上下文；`agent/created`、`agent-preset/selected`、`provider-added` / `provider-removed`、`tools/change` 翻转可见性；探针抛错 → 默认隐藏且后续事件自愈；`agent/created` 监听器在服务抛错时也不抛）、每种 status 投影（done / failed / refused / aborted / closed 带历史结果 / idle 由 `subagent/start` 判定 / 无 start 的 unknown / 未知后端变体 / 无 `agents` 时退回 `activity`）、`closable` 范围与排序、结算结论、去重、拒绝路径、取消、恢复并继续、恢复后旧结果失效且 idle/unknown 两分支正确、1024 条启动集合的修剪与有界性、卫生提示（`section` 文本只传 `{ scope }`：root / delegating 有句子，plain 为空串，受限集合只宣传可见工具）、声明预算 ≤1500 字符、以及打包不变量（版本 3.0.0、`engines.dsh === '^0.3.0-rc.2'`、无 `dsh.client`、无 `./client` export、`client.js` 不存在、lib 无 `@deepseek-ai` 导入、patch 行 id 不变、宿主端只写一个原子文件且不碰会话日志）。

落盘相关用例：一次合并写盘并校验文件格式（v1）；模拟重启后新实例从文件读回（`done` / `aborted` / `refused` 都正确投影，无记录者仍是 `unknown`）；坏 JSON 与错版本都被改名成 `.corrupt` 且激活不失败；`team_restore` 立即把记录从文件删除；文件里同样是 256 条上限；`persistResults: false` 完全不写盘。**所有用例的 `DSH_HOME` 都指向系统临时目录**，绝不碰真实的 `~/.dsh/team-janitor/`。CI 在 Node 20 / 22 上跑同一套。
