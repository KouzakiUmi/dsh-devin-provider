# 更新记录

## 0.1.14

- 宿主兼容声明改为最低 DSH `0.2.3-alpha.2`、无版本上限。Core peer 保留开放下界，并覆盖普通 npm SemVer 所需的 0.3.0/0.4.0 已发布预发行版本组；新增宿主 0.4.0-alpha.1 所用 Cordis、Schemastery 预发行 peer。新版本是否运行正常仍需测试。

## 0.1.13

- 将模型及 Fusion 默认输出上限收敛为不超过 128K（`131072`，同时仍受自动压缩预算约束），避免上游声明 384K/1M 最大输出的模型默认预留过大而挤占 DSH `compaction-basic` 的压力预算；手工覆盖仍可在安全预算内按需调高。

## 0.1.12

- 补齐 DSH `0.3.0-alpha.1` 使用的 Cordis 与 Schemastery 预发布版本的 peer 声明，并扩展清单兼容性测试。

## 0.1.11

- 声明支持 DSH `0.3.0-alpha.1`：`engines.dsh` 追加 `>=0.3.0-alpha.1 <0.3.1-0`，0.2.3 档的声明保持不变。对照 `0.2.3-alpha.4 → 0.3.0-alpha.1` 升级指南，本插件使用的 `ctx.llm`、`ctx.credentials`、`ctx.launchEnvironment`、`dsh-typert-protocol` 与 `settings.section` 客户端槽均未改形状。

## 0.1.10

- 修正旧模型筛选误隐藏新模型的问题：只有明确旧代才隐藏，已识别厂商的更新版本和未知家族默认可见；补充 GPT-6.3 Astra、Amazon Ergo 1.0、SWE-2 Flash 与 DeepSeek V4 Pro 等当前分支。

## 0.1.9

- 修正 CLI 跟随登录、凭据引用与服务地址变更的绑定，使账号身份、目录、额度与模型调用保持一致。更换服务地址不再默默沿用旧记录或向新地址发送旧密钥。
- 区分账号真实目录、历史缓存、离线参考与不可确认的能力；支持按账号目录确认的 Adaptive 自动路由，保留精确 Fusion 组合。快速档按实际使用的变体估价，免费、缺价、未报告用量和真实零值分别处理；显示的美元估算不是账单。
- 增强 CLI 诊断与隔离，目录空、未登录和执行失败分开提示。Fusion 交接工具只在宿主和所选副模型均可用时提供，不另外实现一套子代理。增加[Devin Desktop 能力评估](docs/desktop-capabilities.md)。

## 0.1.8

- 恢复 DSH `0.2.3-alpha.3` 中 Fusion 会话的 Sidekick 委派入口。工具注册按会话当前路由和可用副模型判断，兼容 Alpha 2 的注册接口。

## 0.1.7

- 适配基准改为 DSH Core `0.2.3-alpha.2`：`engines.dsh` 与 Core peerDependencies 改为 `^0.2.3-alpha.2`。0.1.7 不再声明支持 0.2.1 / 0.2.2 宿主（含 0.2.2-rc.5，需先升级 DSH）；当前 Core 判定兼容。
- 修复大上下文模型的自动压缩失败：DSH `compaction-basic` 要求 `contextWindow - maxTokens - headroomTokens`（默认 65536）严格大于 0，Devin 目录中 1M 上下文的 Fusion/新代模型输出上限接近 1M，原样声明会让压力预算为 0。输出上限默认收敛到 `min(上下文 3/4, 上下文 - 65537)`，手工设置更大的值在有效调用时按该上限收敛并在设置页提示；200k 上下文 / 128k 输出的既有取值不受影响。
- 修复插件卸载与重载时的资源清理：Cordis 4.2 不再触发 `dispose` 事件，原清理逻辑自 0.1.1 起从未执行。改为 `ctx.effect` 清理，卸载时执行 `controller.dispose()`（停后台额度轮询、保活与在途请求）、清理思考签名缓存与 Gemini thought、释放旧适配器代际。
- 模型路由注册句柄改由插件 fiber 的 `ctx.effect` 持有，与 Core `LlmRuntime` 自身的注册方式一致；异步初始化晚于卸载时不再遗留注册（Core 以 `INACTIVE_EFFECT` 拒绝迟到注册）。
- 图片请求预算对齐 DSH `0.2.2-rc.5` 起的硬上限公式：pi 路由总预算 32 MiB、显式 20 份分摊，并直接声明内部字段 `maxImageBytes = 1 MiB`（直接构造 profile 时 `requestImageMaxBytes` 不会生效，此前依赖 Core 回退常量），保证每张请求图片上限稳定为 1 MiB。

## 0.1.6

- 默认仅显示各厂商已发布的最新代及同代分支，不再按 Devin 推荐标记过滤。若 Devin 尚未提供最新代（例如 GLM‑5.4），不会用旧款补位。
- 设置页、聊天模型列表和 Fusion 搭配使用同一规则。默认 Fusion 副模型改为 SWE‑2.1；关闭「仅显示最新代」可恢复完整账号目录。

## 0.1.5

- 同步 Devin CLI `3000.15.14`：内置 438 条 Fusion 组合，新增 Gemini 4 Neon 主模型与 SWE-2.1 副模型。设置页与聊天面板按主模型档位筛选副模型及其档位，只在当前搭配存在快速变体时显示 ⚡。
- Fusion 需要委派时，通过 DSH 启动副模型子会话。聊天先显示「正在交接给 Sidekick」，完成后显示实际副模型名称，报告交回 Lead 审查。
- SWE 系列的快速模式名称与当前 Devin 目录对齐为 Ultrafast，实际路由仍使用 `-lightning`。
- 修复额度后台身份同步与插件卸载交错时的状态锁竞争。

## 0.1.4

- 同步 Devin 最新模型目录（含 SWE-2.1、`claude-fable-5-2`、`gpt-6-2-astra`、`gemini-4-carbon`、`kimi-k3-1-pro` 等），更新 `CLI_VERSION` 至 `3000.14.30821`。
- 新增默认开启的「过滤老旧模型」开关：基于服务端 `GetCliModelConfigs` 原生推荐标记（`is_recommended`）自动过滤老旧模型，同步生效于插件设置页与聊天模型列表；关闭后可查看全部模型并标注「老旧」。
- 优化模型列表排序：已启用模型始终排在已停用模型前面（各自保持原有顺序），并在设置页搜索仅命中老旧模型时提供一键关闭过滤入口。

## 0.1.3

- 新增 Fusion 路由（`fusion`）：lead + sidekick 组合经 `AssignModel` 分配、服务端编排；设置页与聊天输入区均可调整搭配。
- 新增 Fusion 快速模式：lead 追加 `-fast`，GPT sidekick 追加 `-priority`；官方组合表不含快速变体时自动降级为标准组合。
- Fusion 搭配按官方 `devin models list` 组合表过滤：每个 lead 只列出允许的 sidekick，旧配置自动回退到合法组合；拉取模型目录时若 RPC 缺组合表，自动用 `devin models list` 补全。
- 模型列表隐藏 `-fast` / `-lightning` / `-priority` 变体，统一通过 ⚡ 快速模式按思考档位映射；快速模式按会话独立保存。
- 额度读取改为缓存快照：设置页立即显示缓存并后台刷新，不再阻塞等待上游。

## 0.1.2

- 修复：设置变更后，路由错误提示更新为最新具体原因。
- 修复：保存 API Key 时在线校验失败会标记凭据未验证，设置页显示对应提示。
- 修复：与模型路由无关的设置变更不再重建模型适配器。
- 修复：流式回复提前结束时会释放响应体读取锁。
- 优化：额度在设置页打开期间每 60 秒自动刷新，并显示最近更新时间。
- 优化：错误提示统一为中文，并保留服务端原始错误细节。
- 优化：自定义服务地址字段说明凭据会发送到该地址。
- 优化：模型家族混合免费/收费时显示「部分变体免费」或「价格不一」标记。
- 优化：声明 `engines.dsh`，安装器对不兼容 Core 拒绝安装。
- 文档：修正发布流程说明（Trusted Publisher `createPackage` 权限支持首次 OIDC 发布），补充 NOTICE。
- CI：检查任务改为先构建再检查，使构建产物边界检查在 CI 生效。

## 0.1.1

首个 npm 公开版本（`0.1.0` 仅为本地打包验证产物，未发布到 npm）。

- 四种账号接入：浏览器 PKCE 登录、本机 `devin` CLI 凭据只读导入、API Key / Session Token、DSH 凭据引用名。
- 订阅额度与重置倒计时、免费模型标注。
- 模型家族折叠、实时目录同步与逐模型参数覆盖（含 DSH `off` ↔ Devin `none` 档位映射）。
- 5 分钟提示词缓存保活（默认关闭，可配置保活间隔与最大续命次数）。

版本号、npm dist-tag 与 GitHub Release 的对应关系见[开发与发布](docs/development.md)。
