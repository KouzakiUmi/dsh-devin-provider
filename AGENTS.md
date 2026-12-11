# Devin Provider：项目设计与维护

## 项目目的

为 DeepSeek Harness 提供 Devin 订阅接入（`devin` 路由），参考本机 Magpie 已安装的 `@magpie-community/opencode-devin-auth` 协议与家族折叠实现，并参考 `dsh-volcengine-provider` 提供完整的 DSH 设置页与逐模型参数管理。

### 0.1.9 维护约定（后续说明优先于旧版行为描述）
- 账号凭据、服务、已确认目录与最近用量须归属同一绑定；切换绑定不复用旧结果。静态目录与上次成功缓存不代表这次已核验权益；缺价、无用量或无明显额度字段均不可补成“免费”或“充足”。
- 官方 CLI 与 Desktop 3.16.16 内置的 Agent 均为 CLI 3000.16.16。Adaptive 须使用账号目录的路由 UID 经 `AssignModel` 获取实际 UID 和授权后再对话，不能按底层模型美元费率冒充 Adaptive 账单。本地估算和服务端订阅用量须分开。
- 不复制 Desktop 的编辑器、云 VM、自动索引或支付切换。桌面功能分类与核验边界见 [桌面能力评估](docs/desktop-capabilities.md)。真实账号测试应由用户授权；仅用必要的合成输入，屏蔽账号名、凭据、授权 JWT、原始服务响应。CI 仍不得使用账号。

## 固定标识

| 用途 | 固定名称 |
|---|---|
| 用户可见名称、设置页标题 | **Devin Provider** |
| npm 包名、插件导出名 | `dsh-devin-provider` |
| RPC 服务 / namespace | `devinProvider` |
| 设置分区 ID | `devin-provider` |
| 模型路由 ID | `devin` |

## 设计要点与实现边界

- **协议桥接**：Host 通过 `PiAiAdapter` 接入 DSH 的附件、图片预算/卸载、文件句柄投影、工具更新与回放状态，并在自定义 `piProvider` 中调用 `streamDevinChat` 将 pi-ai `Context` 转为 Windsurf/Devin 的 Connect+Proto `GetChatMessage` 请求（> 8 KiB 自动 gzip 压缩）；Claude 思考签名经 `thinkingSignature` 与 `sigTypes` 往返透传，非 Claude 模型保留无签名思考以维持多轮工具思考连贯性。
- **家族折叠与思考档位映射**：沿用 `opencode-devin-auth` 的家族折叠策略，将 Devin `none` 档位对齐 DSH Core 的 `off`（`thinkingLevelMap.off = 'none'`），缺失档位显式置 `null` 以便 `dsh-llm-pi-ai` 的 `getSupportedThinkingLevels` 准确过滤；`variantFor` 在调用时将 DSH 选定档位解析为精确的 Devin 变体 ID。
- **凭据安全边界**：`state.json` 仅保存非密钥账号元数据、模型目录缓存、逐模型覆盖与保活配置；浏览器 PKCE 与手动输入的 API Key/Token 写入 `ctx.credentials.modifyRecord(credentialKey('dsh-devin-provider', accountId), ...)`（无 `credentials` 服务时回退到受限目录 `0o600` 文件）；`cli` 模式只读 `devin` CLI 的 `credentials.toml`；`reference` 模式通过 `ctx.credentials.resolve` / `launchEnvironmentOf` 按次解析。
- **Client 隔离**：`src/client.js` 与 `src/remote.mjs` 构建合并为浏览器 `window.__ModuleLoader__.load` 工厂，禁止任何 Node 内置模块依赖；样式使用 `.ddp-*` 前缀并随实例销毁回收。
- **验证边界**：在工作区内通过静态语法与导入闭包检查、构建产物校验、单元测试（Protobuf/Connect 帧、家族折叠与覆盖、缓存保活、状态锁与控制器、PKCE 回调、Client 替身冒烟）以及运行时 Core 兼容性探针；真实在线 `server.codeium.com` 端到端推理与浏览器人工界面操作需在安装到 DSH Profile 后由用户实测。

## 仓库、CI 与发布

- 仓库：`KouzakiUmi/dsh-devin-provider`，`main` 分支；`lib/` 为生成产物不提交，`.gitignore` 排除构建产物、缓存与本地 tarball。
- CI：`ci.yml` 为检查（Ubuntu/Windows × Node 22.19.0/24）→ 打包校验 → npm 发布 → GitHub Release 四段；标签发布复用同一次运行已验证的归档。详细流程见[开发与发布](docs/development.md)。
- 打包：`scripts/pack.py` 按 `package.json` 的 `files` 生成 tarball 与 SHA256；`scripts/verify-package.py` 校验身份、校验和、必要文件、manifest 入口与归档内 `lib/*.mjs` 相对导入闭包。
- 发布：npm Trusted Publisher 绑定在 `ci.yml`（owner `KouzakiUmi`、workflow 文件名 `ci.yml`、environment 留空、允许直接发布）。npm 12 的 `createPackage` 权限允许为尚不存在的包绑定信任并完成首次 OIDC 发布，`0.1.1` 与 `0.1.2` 均由 CI 发布；普通版本用 `latest`，预发行版本用 `next`。
- 参考实现与许可：协议与家族折叠策略参考 `@magpie-community/opencode-devin-auth`（MIT），设置页与发布结构参考 `dsh-volcengine-provider`，说明见 `NOTICE`。
- 提交使用账号已验证的 SSH 签名；发布前核验 GitHub 的 Verified 判定。

## 0.1.1 发布前审查修复

独立只读审查未发现阻断发布问题（关键 DSH 契约已对照宿主 Core 核实，`lib/client.js` 与源码合并结果逐字节一致）。发布前修复：

- 凭据回退目录的账号 ID 在任何读写前经 `assertAccountId` 校验，避免路径穿越；`saveAccount` 中 `server` 先经 `normalizeServerUrl` 再写入凭据，读取已存 grant 时也做安全规范化。
- 设置变更后 `onChange()` 失败不再让已保存的操作误报失败；路由刷新异常保留原始错误为 `cause`，且不覆盖已有路由错误。
- 流式消费提前结束时关闭底层帧生成器，释放 `ReadableStream` reader 锁。
- 卸载时清理思考签名与 Gemini thought 模块级缓存；PKCE 令牌交换的超时与取消信号联动；CLI `api_server_url` 未经校验的值回退默认服务地址。
- `scripts/check.mjs` 的 Client 边界检查覆盖 `src/remote.mjs` 与构建产物 `lib/client.js`。

## 0.1.2 变更

- 保存 API Key 时弱校验结果（网络失败无法在线核验）记录为 `identityVerified: false`，设置页显示「凭据未验证」提示。
- `refreshAdapters` 用模型路由指纹比较，无关设置变更不再重建适配器；路由错误文案更新为最新具体原因。
- 设置页额度每 60 秒自动刷新；错误提示中文化；自定义服务地址字段说明凭据会发送到该地址；混合免费/收费的模型家族显示对应标记。
- 声明 `engines.dsh`，安装器对不兼容 Core 拒绝安装；CI 检查任务改为先构建再检查；`verify-package.py` 开发机路径校验覆盖无尾分隔符形式。
- 文档修正首次发布说明（`createPackage` + OIDC），README 与开发文档改为事实陈述。

## Fusion 支持与读缓存中间层

### Fusion（lead + sidekick 路由家族）
- **协议（Devin CLI 3000.15.14）**：Lead 用 `AssignModel` field 2=组合 UID、3=cascadeId、5=用户轮，`GetChatMessage` 用 field 21=分配模型、16=cascadeId、26=assignmentJwt。CLI 通过本地工具触发 Sidekick：为子会话重新分配，`AssignModel` fields 2/6 均为组合 UID，子会话 `GetChatMessage` 用独立 cascadeId 和返回的精确副模型 UID，不复制 Lead 的 JWT。
- **交接**：`fusion-handoff.mjs` 注册仅向 Fusion Lead 开放的 `devin_sidekick`。用 DSH 本地 `spawn` 启动独立会话，遵循子代理深度与现有工具权限，阻塞等待报告交给 Lead；工具卡、子会话与报告由 DSH 展示。插件不模拟 CLI 的后台交接和历史子会话续跑；Sidekick 绑定只在本次交接期间存在。
- **目录**：`fusion-routes.mjs` 以四元组索引标准 UID 和快速 UID，禁止合成未列出的路由；`catalog.mjs` 将其投影为 `fusion.{config,options,perAccount}` 的配置及选项。`profileFor` 仅在有合法组合时暴露 Fusion，描述符随标准 Lead 变体；适配器按已应用的账号和组合固化一代路由，会话快速开关仍实时读取。默认搭配 Opus 5.5 Medium + SWE-2.1 Medium。
- **缓存**：`op:'models'` 优先 `GetCliModelConfigs`，再用 `devin models list` 补组合。新版缓存按协议版本及服务地址校验，暂时拉不到时复用同版本、同服务的上次结果。没有匹配缓存时，官方服务使用内置的 438 条组合（255 标准、183 快速）与账号目录交集；自定义服务使用自身组合。
- **UI**：设置页与聊天药丸共用依赖式选择器；副模型及档位按当前主模型档位过滤，快速模式只对精确搭配显示。两侧分别产生用量，实际结算取决于套餐、已关联订阅和变体；不要把目录估算当成账号账单。

### 读缓存中间层（解耦上游拉取与 Client 读取）
- **读路径**：`op:'quota'` 即时返回缓存快照（附 `refreshing`/`stale`），绝不阻塞等上游；无缓存时返回 `state:'loading'` 占位。
- **刷新路径**：`startQuotaRefresh()` 后台拉上游回填缓存（inflight 去重）；`startBackgroundRefresh()` 每 30s 检查活跃账号缓存 TTL（ok 60s / 其它 15s）按需保暖，`dispose` 清理定时器。
- **Client**：`pullQuota` 即时显示缓存，`refreshing` 时 800ms 廉价重读（30s 上限）；60s 轮询改为读缓存不强制上游；`QuotaWindows` 增 loading/刷新中指示。
- Fusion 验收覆盖目录全量精确 UID、档位联动、CLI 补全、Sidekick 分配、子会话报告和取消清理；在线协议与 DSH Core 分别验证。

### 插件审查结论（全模块）
- pb/wire/adapter/index/catalog/state/manager/quota/keepalive/lease/defaults/oauth/cli/client 均已审查：凭据脱敏、accountId/路径穿越防护、PKCE state 校验、回调仅绑 127.0.0.1、HTML 转义、CLI spawn 无注入 + 隔离 home、状态锁 + 原子写齐全，未发现关键缺陷。
- 先前两项疑似问题已定性：Claude「思考+摘要进 CoT」为 Devin 服务端多轮工具上下文行为（签名覆盖整段思考，须原样回放，不可拆分）；SWE-2 schema 写错为 magpie 插件侧问题，本插件目录/参数处理与参考实现一致。

## 旧代模型筛选与已启用置顶

- **代际规则**：`src/model-generations.mjs` 是默认可见性的规则源。按厂商发布证据维护当前代及同代分支，并用厂商版本阈值识别更晚版本；只有明确属于旧代的家族才标记 `legacy`。未知家族和新发布版本默认可见，不再因白名单滞后被误隐藏，也不从 Devin 的推荐标记或账号目录最高版本推断代际。
- **设置与作用域**：沿用 `hideLegacyModels`（默认 `true`）与 `setHideLegacyModels`，不迁移账号偏好。普通模型设置页、路由注册和参数默认值使用 `getModelRows()` 发出的 `legacy` 标记；Fusion 在建索引前用同一清单筛选两侧实际存在的变体。关闭开关恢复完整目录。
- **已启用模型置顶**：设置页稳定排序；非当前代只在完整目录展示，并可从筛选空态直接切换到完整目录。

## 0.1.7 适配 DSH 0.2.3-alpha.2

- **适配基准**：宿主由桌面壳 2.0.24-next（DSH `0.2.2-rc.5`）升级到 2.0.25-next（DSH `0.2.3-alpha.2`，Electron 44.11.5 / Node 24.22.3）。`engines.dsh` 与五个 Core peer 依赖改为 `^0.2.3-alpha.2`，不再声明支持 0.2.1 / 0.2.2 宿主（旧范围对 0.2.3-alpha.2 本就返回兼容，改动是收窄声明而非修复拒绝）；`@earendil-works/pi-ai` 仍为 `>=1.1.0 <2.0.0`（宿主实际 `1.3.0`），`@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 范围未动（既有选择，严格 peer 解析下不覆盖宿主 prerelease）。
- **自动压缩压力预算**：DSH `compaction-basic` 要求 `contextWindow - maxTokens - headroomTokens`（默认 65536）严格大于 0，否则判定目标模型没有压力预算。Devin 1M 上下文的 Fusion/新代模型输出上限接近 1M，原样声明必然触发；`catalog.mjs` 的 `completionBudgetTokens` 取 `min(上下文 3/4, 上下文 - 65537)`（1M → 786432，262144 → 196607），`modelDefaults` / `effectiveModel` / `fusionDescriptor` 共用，手工覆盖超限时按上限收敛并在设置页提示。规则源在 `src/catalog.mjs`。
- **已知限制（既有行为，非本次回归）**：Core 默认压缩策略还有 `threshold > retain`（0.8 / 0.16）约束，需要消息预算约大于 78019 token；当前代以外的 200k 上下文 / 128k 输出型号（`glm-5.2`、`claude-opus-4.6`、`claude-sonnet-4.6`、`swe-1.6` 等，默认被「仅显示最新代」隐藏）在 Core 默认策略下仍无法自动压缩。是否进一步收紧输出上限取决于用户配置的压缩策略，插件不做全局强制。
- **卸载与重载清理**：Cordis 4.2 不再提供 `dispose` 事件，`ctx.on('dispose', ...)` 永不执行——0.1.1 起的清理逻辑（停后台额度轮询/保活/在途请求、清缓存、释放适配器代际）此前实际未运行。0.1.7 改为 `ctx.effect` 清理，并在生命周期测试中统计定时器创建/回收来验证 `controller.dispose()` 真正执行。
- **模型路由注册生命周期**：注册句柄改由 `ctx.effect` 持有，与 Core `LlmRuntime` 自身一致；异步初始化晚于卸载时 Core 以 `INACTIVE_EFFECT` 拒绝迟到注册。宿主启动时日志出现的 `no adapter registered for provider "devin"`（09:51:22 enable → 09:51:28 失败）真实时序未复现，原因仍未定，不作为本版已修复项。
- **图片请求预算**：DSH `0.2.2-rc.5` 起硬上限 = `min(3 × floor(maxRequestImageBytes / (4 × requestImageBudgetCount)), profile.maxImageBytes ?? catalogBytes ?? 1048576)`。直接构造 pi profile 时 `requestImageMaxBytes` 不生效，需声明内部字段 `maxImageBytes`；0.1.7 同时声明总预算 32 MiB、20 份分摊与 `maxImageBytes: 1048576`，并由真实 Core 用例断言 `imageRequestTarget().maxImageBytes`。
- **验证**：57 个测试在宿主 Electron 运行时（`ELECTRON_RUN_AS_NODE=1` + `DSH_INSTALL_DIR`）全部通过，含真实 Core 集成、`evaluatePluginCompatibility` 对 `0.2.3-alpha.2` 的判定、图片目标断言，以及生命周期用例（真实 `Context` + `LlmRuntime` 上启用 → 卸载 → 重新启用：断言 devin 路由注册/释放、后台定时器被回收）。CI 使用普通 Node，不执行 Core 相关用例（`hasDshRuntime` 为 false 时跳过），这是既有取舍；真实在线推理与浏览器界面操作仍需安装后人工实测。
- **宿主侧观察（非本插件范围）**：同一次启动日志中 `dsh-unified-router` 报 `cannot get property "root" without inject`（Cordis 4.2 用 `ctx[Context.root]` 取代 `ctx.root` 的破坏性改动），并有会话 `system/message` 事件非 JSON 可序列化导致轮次失败的错误；`dsh-kiro-provider@0.1.4` 因 `engines.dsh: 0.2.2-rc.5` 被宿主拒绝加载。排查其它插件干扰时从这三条入手。
