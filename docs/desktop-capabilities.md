# Devin Desktop 的额外能力：Provider 能接哪一层？

**建议先做两件事：在用户指定的目录找代码，在用户选定的差异上做独立审查。** 两者可复用 DSH 的工具，不必先上传仓库或购买额外服务。Devin Provider 接入的是[订阅模型、工具调用和图片输入](../README.md#主要功能)，不是把桌面 IDE 或云虚拟机装进 DSH。下面的“近似”指能完成相似任务，不代表调用了 Cognition 的专用产品。

**核验于 2026-12-09。** [Desktop 3.16.16](https://docs.devin.ai/desktop/releases) 的 Linux amd64 包已通过[官方安装说明](https://docs.devin.ai/desktop/getting-started)所列仓库的签名及包哈希校验。**包内实证**：随包程序和手册均标识 CLI `3000.16.16 (37875ab7ce1e)`；Devin Local 的启动配置选用该程序和 `acp` 参数，`devin-desktop` 则是编辑器启动器。Cloud Session 和 SSH 也有各自的内置扩展。**下表的桌面行为、资格和计量来自官方文档**，未启动 GUI、登录账号或发起专用服务调用。DSH 对照基于 `0.2.3-alpha.4`；可用工具取决于预设、权限及启用的插件。

| 你想做的事 | Devin Desktop 的做法 | DSH / Provider 的选择 |
|---|---|---|
| 在大仓库找到相关代码 | [Fast Context](https://docs.devin.ai/desktop/context-awareness/fast-context) 在 Devin Local 需要搜索时自动用 SWE-grep 系列并行找文件和代码段；[工作区索引](https://docs.devin.ai/desktop/context-awareness/windsurf-overview)是另一条路径，[DeepWiki](https://docs.devin.ai/desktop/deepwiki)则在 IDE 解释选中符号。 | **优先复用宿主。** 用 `glob`、`grep`、`read` 查指定目录，只把相关片段交给模型，按文件和行号返回。不是官方索引、SWE-grep 或符号悬浮窗，不承诺同等召回率或速度。 |
| 提交前找出改动的问题 | [Quick Review](https://docs.devin.ai/desktop/quick-review) 用独立代理审本地 diff，在编辑器显示反馈。官方列出 SWE-check 对符合条件的付费计划和试用不收费；高级审查模型按用量计费，管理员可限制。 | **优先复用宿主。** 用户选 diff、选模型，开只读子会话，输出文件、行号、原因；不改代码、不自动发 PR 评论。它是普通模型审查，不享有 SWE-check 的免费承诺；额外调用先提示。 |
| 先计划、隔离修改、管理多个会话 | [Plan](https://docs.devin.ai/desktop/devin-local/modes) 只读探索，在仓库外写计划，获准后才实施；[Worktree](https://docs.devin.ai/desktop/devin-local/worktrees) 在新建会话时选新/已有工作树，可在 IDE 合并。[Agent Command Center](https://docs.devin.ai/desktop/agent-command-center) 集中管理 Local/Cloud，可切回 IDE。 | **宿主近似。** DSH 会话、任务树、只读权限和 Git 工作树可完成本地分工；计划记录本身不强制只读，合并仍需授权。不是 Cognition 的会话列表、IDE 或云会话同步。 |
| 把本地计划交给云端，或在远程仓库工作 | [Cloud 委派](https://docs.devin.ai/desktop/devin) 把计划送到独立 VM，合上本机也可继续；[Remote SSH](https://docs.devin.ai/desktop/advanced#ssh-support) 是连接指定 Linux 主机，不是开云机。 | **另做自愿开启的连接器。** 先从只读打开已有会话做起；创建 Cloud 会话前确认组织、仓库、发出的计划和可能费用。SSH 单独选择主机和权限。两者都不是换聊天模型，也不能拿本地子代理冒充。 |
| 使用其他代理、规则与工具 | [ACP](https://docs.devin.ai/desktop/acp) 接的是完整代理，外部代理由其供应商计费；[Rules / Skills / MCP / Hooks](https://docs.devin.ai/desktop/devin-local/customizations) 则分别提供指令、流程、工具与生命周期操作。 | **复用 DSH 已授权的项目指令、技能和 MCP**，不是解析全部 Devin 配置。若需原生 `devin acp`，另做启动/取消/审批桥；不自动执行仓库 hooks、不复制凭据，不代替第三方授权。 |
| 看图、口述需求 | [桌面发行说明](https://docs.devin.ai/desktop/changelog)记录了 Devin Local 对部分图片格式的转换、无视觉能力模型的提示，以及组织可禁用语音转写。 | **Provider 可直接用：** 用户主动附图，交给支持视觉的模型，受宿主图片预算限制；不承诺复刻桌面转码。**宿主近似：** 语音输入先由用户选择的转写服务变成文本，不代表模型能直接接收原始音频。 |
| 随写随补，或指着网页改样式 | [Tab](https://docs.devin.ai/desktop/tab/overview) 在光标前后建议修改、跳转和导入；剪贴板需主动开启。[Browser](https://docs.devin.ai/desktop/browser) 保留独立 Cookie，可选元素/区域；[远程预览](https://docs.devin.ai/desktop/previews)和 [Design Mode](https://docs.devin.ai/work-with-devin/visual-editing) 可将元素、截图及样式差异送入对话。 | **编辑器/浏览器集成，不是模型参数。** 眼下可手选代码、截图或错误文本；不等价于 Tab 或可交互页面。确需点选才做独立插件，先支持用户指定的本地页面、发送前预览；不读取系统浏览器 Cookie、剪贴板或未保存缓冲区。 |

**排期。** 先用一个查代码任务和一份真实 diff，比对命中/误报、耗时和额外调用，再决定是否加快捷入口。需要关机后继续工作才评估 Cloud，需要外部代理或网页点选才评估 ACP 或浏览器连接器；没有编辑器事件和专用模型接口前，不仿制 Tab。

**授权与费用。** 默认不建远程索引、不上传整仓或会话历史；新增传输先列目的地、文件/截图范围和取消方式。[排除索引](https://docs.devin.ai/desktop/context-awareness/devin-ignore)不是拒绝文件访问。Cloud 可消耗共享配额和额外余额；[企业计量](https://docs.devin.ai/desktop/accounts/usage)还可含 VM/计算。审查、外部 ACP、转写不能一概按普通聊天计价，未核到账号权益就标“未知”。
