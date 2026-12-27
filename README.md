<p align="center">
  <img src="https://img.shields.io/npm/v/dsh-session-telecom?style=for-the-badge&color=4f46e5" alt="npm version">
  <img src="https://img.shields.io/badge/DSH-0.2.x%20%7C%200.3.x%20%7C%200.4.x-0ea5e9?style=for-the-badge" alt="DSH 0.2.x / 0.3.x / 0.4.x">
  <img src="https://img.shields.io/badge/license-MIT-22c55e?style=for-the-badge" alt="MIT">
</p>

<h1 align="center">dsh-session-telecom</h1>

<p align="center"><b>跨目录、跨项目，两条 DSH 会话直接通话。</b><br>
不用切窗口，不用复制粘贴——把「内置通话」装进任意 workspace。</p>

> 你的前端会话在 A 目录，后端会话在 B 目录。现在它们可以像同一个团队一样互发消息、来回多轮。

---

## 📂 为什么需要它

DSH 0.4 可以全文搜索历史会话，也可以用 `@` 引用其他会话。已知目标 ID、只需发送普通文本时，可以启用官方工具 `session_send_message`。

要先对比多个项目的活动状态和用量，再决定发给谁，可以从会话右键菜单打开本插件。模型还可以通过 `session_telecom` 按目录或标题查找会话，读取最新回答和最近用户指令。查看历史不会启动目标会话。

## ✨ 它能做什么

- **📂 跨目录 / 跨项目通话** —— 项目 A 的会话 ↔ 项目 B 的会话，A→B→A→B 来回多轮；不用把上下文搬来搬去，也不用人工复制消息。
- **🗣 与内置 `send_message` 同一条规则** —— 目标正在运行 → 消息在它的**下一个 step** 领取；目标空闲 → 直接为它**开一轮新 turn**；平等会话，没有谁是谁的爸爸。
- **⚡ 工具级唤醒** —— 目标在执行长任务时，可用 `wake:"tool"` 请求取消当前工具调用，让目标在下一个步骤读取消息。默认不打断。响应速度取决于工具如何处理取消信号。
- **👀 只读查看，不吵醒对方** —— 会话清单（标题 / cwd / 最近活动 / 在线回答摘要 / token 与缓存命中）+ 只读 transcript（`summary` / `tail` / `raw`）。不唤醒目标、不占它的上下文。
- **💬 回信不迷路** —— `expectReply` 自动附上可直接复制的回信通道，多轮对话也知道该回给谁。
- **🧹 不给菜单添乱** —— 右键菜单里只留一行「发送消息到会话…」；「复制会话 ID」交给宿主官方菜单。

## 🎬 30 秒上手

```sh
dsh plugin --profile desktop add dsh-session-telecom
```

装好后重启宿主。之后：

- 右键任意会话 → **发送消息到会话…**（带会话清单与用量）
- 或让模型直接调用工具 `session_telecom`

```json
{"action":"list","limit":20}
{"action":"read","sessionId":"目标会话完整 ID","last":5,"mode":"summary"}
{"action":"send","targetSessionId":"目标会话完整 ID","text":"请继续这项工作"}
{"action":"send","targetSessionId":"目标会话完整 ID","text":"先把结论给我","wake":"tool"}
```

**典型场景**：前端会话 ↔ 后端会话联调；调研会话 ↔ 实现会话交接；A 项目的 agent 把结论直接甩给 B 项目的 agent——跨目录、跨项目，一条工具调用搞定。

## 重启桌面后继续原会话

在 Windows 打包版 DSH Desktop 中，模型先根据本轮实际进度写好重启后的第一条消息，再调用 `session_telecom_restart`。必填的 `text` 最多 8192 个 UTF-8 字节。插件保存原文，重启后用它主动开启原会话的下一轮。

```json
{"text":"安装包已校验。先读取桌面实际加载的插件版本，再重跑上次失败的启动测试，把版本和测试结果记入本次验收。"}
```

宿主的 `plugin_manager` 报告 `restart-required`，或其他工具通过 `presentationMeta.dshRestart` 请求重启并续接时，插件提示模型编写消息并调用专用工具。其他工具提供的 `text` 只作为编写提示。对当前桌面或 Host 的已识别 Shell 停止命令会被拦截，包括 Windows `pwsh` 中用本段脚本赋值的 PID 调用 `Stop-Process`。

若离线安装程序会在桌面退出后替换文件并重新打开桌面，模型应同时传入实际安装工作进程的 `installerPid`。该进程须在安装命令成功、安装结果通过核验后才以 0 退出。重启助手会在关闭桌面前持有该进程的 Windows 句柄，把实际退出码写入本次请求专属的回执。即使另一个程序提前打开 DSH，原会话也会等到本次安装成功后再收到模型预写的原文。普通重启省略该参数，由插件拉起桌面。

**其他会话正在工作时，桌面会弹出确认框**，列出受影响的会话。默认聚焦「本次不重启」。选择「仍然重启」只对本次列出的会话生效。关闭、按 Esc、两分钟未回答或弹窗不可用都会取消。要更改默认按钮，可在 **设置 → 通用 → 有其他活动会话时重启 DSH** 中选择。每次冲突都需要用户作答。

活动包括正在生成回复、等待下一步或下一轮的消息，以及会话拥有的运行中或停止中的后台作业。发起请求的会话会先收尾，未归属会话的后台作业也会等到结束。插件在退出前再次检查新增的活动会话，保存发起会话后，由进程外助手通过 Windows Restart Manager 请求退出。普通重启会等旧桌面和 Host 都退出，再按原启动参数拉起桌面。

新 Host 核对原会话、分组、模型和推理等级后，用同一个请求 ID 开启下一轮。恢复消息进入原会话并落盘后，插件清除待办。每个桌面 profile 同时受理一次重启。

交接记录位于当前桌面 profile 的 `state/dsh-session-telecom/`。等待安装期间会保留 `pending.json`，关闭再打开桌面也会继续等待。投递遇到临时故障时沿用同一请求 ID 重试。安装进程返回非零退出码、助手退出却没有有效回执、旧版本交接缺少安装凭据、会话已删除或模型选择改变时，插件会将原因和原文保存在 `last-failure.json`。外部助手遇到退出或启动错误时写入 `supervisor-error.txt`。

## 崩溃后继续工作

在 Windows 打包版桌面的 **设置 → 通用 → 崩溃后继续工作** 中，可以关闭或开启此功能。默认开启。桌面异常退出后，下次启动会向符合条件的会话发送一次继续请求，产生模型调用。恢复时会提示模型先核对已有工作和未完成操作的结果。

- 插件只跟踪启用后开始的普通会话回合。记录位于当前 profile 的 `state/dsh-session-telecom/interrupted/`，只保存会话和回合标识、模型选择及去重信息。正常结束、用户取消、正常退出时会清理相应标记。
- 恢复前核对会话、回合、分组、模型和推理等级。已归档、有新回合或有排队消息的会话会跳过。恢复回合本身再次崩溃时暂停自动续跑，避免反复调用模型。
- 启用[官方「会话续跑」](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/experimental/session-auto-resume/README.zh.md)后，意外中断由官方策略处理。插件不会更改官方开关、代替用户确认或再发送一次继续请求。
- 主动重启仍使用预写原文。若同一会话已有重启交接，崩溃恢复不会绕过安装回执。若退出发生在交接回合结束之前且官方已接管，插件会跳过额外投递并在 `last-failure.json` 保留原文。

## DSH 0.4.0-rc.1 的官方功能与插件分工

| 需求 | 官方可以做什么 | 插件保留的能力 |
| --- | --- | --- |
| 找会话、查历史 | [侧栏全文搜索](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)可搜正文和工具活动。[模型查询工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/experimental/tool-session-query/README.zh.md)还可追踪事件关系，跨会话访问要求工作目录完全相同 | `list` 按目录、标题或 ID 跨项目定位，`read` 按需读取摘要、事件尾部或原始记录 |
| 引用另一会话 | [会话引用](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/context/session-reference/README.zh.md)将当时的只读快照附到上下文 | 再次读取可看到后续进展，摘要将引用快照和运行时提示排除在用户指令之外 |
| 对比用量 | [统计页](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/experimental/client-ui-stats/README.zh.md)提供单会话各轮次和步骤的耗时、速度和缓存数据 | 发信窗口在同一份清单中展示多个会话的用量、缓存命中率和总量 |
| 发消息 | 父子代理和同队成员用 `send_message`。已知目标 ID 的普通消息优先用[官方 `session_send_message`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/user/session-control.md)，默认关闭 | 右键选择目标、指定下一轮投递。模型工具另支持 `expectReply` 回信指引和 `wake:"tool"` |
| 异常退出后续跑 | [官方会话续跑](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/experimental/session-auto-resume/README.zh.md)提供恢复卡片、并发上限和重复崩溃后的询问策略 | 官方服务未启用时，Windows 插件可核对原会话、回合、模型和推理等级后续跑。服务启用后尊重官方自动、询问或关闭策略 |
| 主动重启 | [桌面更新](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)会提示受影响的会话和后台任务 | Windows 的 `session_telecom_restart` 可配合外部安装进程，检查成功回执并把预写原文投给原会话 |

用量清单以非缓存输入加输出估算计费量。缓存命中率按缓存读取量除以非缓存输入与缓存读取之和计算，分母不含缓存写入，可能与官方统计页不同。实际费用以账单为准。

插件沿用宿主的 `sessionController.prompt` 投递消息，保留官方工具的启用状态。两者可共存，同一条消息只选一个工具发送。插件不会再调用官方发信工具补发。

## 🛡 边界与安全

- 仅限**同一宿主**可见的会话（不支持跨主机远程通话）；子代理 / teammate 会话由内核统一拒收（`session/agent-busy`），不越界；
- `wake:"tool"` 只向工具调用发送取消信号，不中止整轮。工具执行结果由宿主记录，已经发生的副作用不会自动撤销。
- 拿不到目标 inbox 投影时**绝不**打断（宁可晚到也不误杀）；目标空闲 / 冷会话 / 自己发给自己时不登记；
- 投递失败返回结构化错误，不自动重试、不重复投递；
- 会话之间是**平等的**，插件不会替任何一方做决定。

## 🧪 兼容与开发

- 兼容范围为 `^0.2.0-rc.2 || ^0.3.0-rc.1 || ^0.4.0-rc.1`。升级旧插件时请替换安装包，再完整重启桌面。无需开启版本豁免。
- 桌面重启与原会话续接在 Windows 打包版 DSH Desktop 0.2.2-rc.5 上验收。
- 运行 `npm ci` 和 `npm test` 可执行回归测试及内核契约对照。
- 在 Windows 上将 `DSH_NODE_EXECUTABLE` 和 `DSH_TEST_RUNTIME` 分别指向桌面可执行文件和 `resources/app.asar/dsh`，运行 `node scripts/recovery-smoke.mjs`。测试使用临时 profile 和本地模拟模型，覆盖插件独立恢复、官方自动续跑、询问、关闭和主动交接。每种场景启动三个独立 Host 验证中断、恢复和再次启动。
- `scripts/host-smoke.cjs` 使用单独的测试目录 `DSH_TEST_HOME` 和其中的 `profiles/probe`（设为 `DSH_TEST_PROFILE`）。测试 profile 需加载 `dsh-base`、`dsh-web-app` 与本插件，在 `agent-default-model` 中指定提供商 `telecom-regression` 和模型 `fixture`，禁用 `session-title-llm`。脚本在两个不同工作目录中验证列表、冷会话只读查询和一次带回信指引的发信。
- 构建客户端：`npm run build:client`

## 📝 更新日志

- **1.8.2** 适配 DSH 0.4.0-rc.1，修复重启工具因宿主移除提示词排序项而注册失败的问题，保留官方重启原因。摘要不再把会话引用和运行时提示列为用户指令。补充用量估算说明，完善冷会话恢复时的模型选择。
- **1.8.1** 发布适配 DSH 0.3 的版本，更新插件简介和认证说明。Windows 默认启用崩溃恢复，可在「通用设置」关闭。启用官方会话续跑时，插件会将意外中断的会话交给官方处理。
- **1.8.0** 新增 Windows 桌面崩溃恢复和通用设置开关。识别官方会话续跑、已入队的恢复消息及新回合，避免同一会话重复唤醒。
- **1.7.0** 适配 DSH 0.3.0-rc.1 的插件版本检查、请求认证、会话投影和工具注册，修复菜单语言服务缺失。支持读取新版收件箱中的消息 ID，等待宿主确认保存后再报告已落盘。保留 0.2 兼容路径。
- **1.6.1** 离线安装须取得本次安装进程的成功回执才会续接。其他进程提前打开桌面时会等待，安装失败时保留原因和预写原文。
- **1.6.0** 重启前由模型编写唤醒消息，启动后按原文投递。识别 Windows PowerShell 工具中的 Host 终止命令，支持与负责重新打开桌面的离线安装程序交接。
- **1.5.0** 将桌面重启续接扩展到任意任务，增加活动会话确认弹窗、按桌面 profile 保存的默认按钮，以及结构化重启请求与 Shell 拦截。
- **1.4.0** 增加 `session_telecom_restart`，支持外部拉起 Windows 桌面并在发起会话自动继续验收。
- **1.3.2** —— 文案更新：强调**跨目录 / 跨项目的会话内置通话**；无代码变更。
- **1.3.1** —— 移除「复制会话 ID」右键菜单行（宿主官方菜单已自带）；客户端减重。
- **1.3.0** —— 新增 `wake:"tool"` 工具级唤醒：目标卡在长工具里也能立刻送达。
- **1.2.0** —— 默认投递方式改为 `steer`：运行中下一步领取、空闲直接开新轮，不再排到下一轮。
- **1.1.0** —— 新增 `read` / `peek` 只读查看与 `expectReply` 回信通道。
- **1.0.0** —— 首个公开版本：会话清单、跨会话投递、用量展示。

## License

MIT
