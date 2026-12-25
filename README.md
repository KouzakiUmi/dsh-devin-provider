<div align="center">

# Devin Provider

**在 DeepSeek Harness 中接入 Devin 订阅账号。**

浏览器 PKCE / CLI / API Key 登录、额度与重置倒计时、模型家族折叠与逐模型参数覆盖，集中在一个设置页面。

[![npm](https://img.shields.io/npm/v/dsh-devin-provider?color=3b82f6)](https://www.npmjs.com/package/dsh-devin-provider)
[![CI](https://github.com/KouzakiUmi/dsh-devin-provider/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KouzakiUmi/dsh-devin-provider/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-64748b)](LICENSE)

[快速开始](#快速开始) · [主要功能](#主要功能) · [与 Devin Desktop 的能力区别](docs/desktop-capabilities.md) · [开发与发布](docs/development.md) · [更新记录](CHANGELOG.md)

</div>

## 快速开始

安装最新版本（`web` 是示例 Profile，请替换为实际目标；Desktop 使用桌面壳集成的 DSH CLI）：

```console
dsh plugin --profile web add dsh-devin-provider
```

更新已安装版本：

```console
dsh plugin --profile web update dsh-devin-provider@latest
```

也可从 [GitHub Releases](https://github.com/KouzakiUmi/dsh-devin-provider/releases) 下载 `dsh-devin-provider-<version>.tgz`，用下载文件的绝对路径安装：

```console
dsh plugin --profile web add "<tarball 的绝对路径>"
```

1. 打开 **设置 → Devin Provider**，新增账号并选择接入方式（浏览器 PKCE 登录、导入本机 `devin` CLI 登录、API Key / Session Token 或 DSH 凭据引用名）。
2. 首次接入后在账号卡片刷新模型目录与额度；模型卡片按需调整上下文长度、输出上限、温度、图片输入、工具调用与思考档位。
3. 在 DSH 模型选择器中选择 `devin` 路由，开始使用。

在 DSH 插件管理器中更新后，以结果为准：已应用则无需重启，提示重启时再重启。npm 徽章显示已发布版本，本地构建不等于发布到 npm。

## 主要功能

1. **多种账号接入方式**
   - **浏览器 PKCE 登录**：生成官方 `app.devin.ai/auth/cli/continue` 授权链接，通过本机 `127.0.0.1` 临时回调交换 `sessionToken`（经 `ExchangeDevinCLIPKCECode`）。
   - **跟随本机 CLI 登录**：只读当前 `devin` 的登录，切换 CLI 登录不是在插件内保存了第二套独立凭据。要长期并列使用工作号和个人号，应分别进行浏览器登录或配置独立凭据。
   - **API Key / Session Token（`cog_…` / `devin-session-token$…`）**：保存至 DSH 凭据存储或受保护的回退文件，不写入账号元数据。更换服务地址必须重新确认绑定，不会把旧密钥静默发给新服务。
   - **DSH 凭据引用名**：引用环境变量或 `.credentials.yaml` 中的键名（如 `DEVIN_API_KEY`）。
2. **订阅额度与重置倒计时**
   - 调用 `GetUserStatus` 展示每日（24 小时）与每周（7 天）配额剩余比例、周期 ACU 用量、超额余额与周期结束时间，并对有效重置时间提供本地实时倒计时。有关账号级 GPT 分摊和 Fast/Priority 不适用等条件，参见[Devin 官方账务说明](https://docs.devin.ai/admin/billing/chatgpt)；插件不会替你更改付款来源。
   - 区分账号目录明确标识的免费档与价格未知。没有返回读数时只显示已知的上限或重置时间，不推算为“用完”或“充足”。最近一次模型请求的美元估算不是官方账单；账号额度、ACU 与美元不是同一个单位。
3. **模型家族折叠与逐模型参数覆盖**
   - 按模型家族折叠展示（如 `swe-2`、`claude-opus-5-5`、`gpt-6-sol`），保留 `-fast`/`-priority` 等加速档位与无思考变体，并由 DSH 思考档位自动映射到对应变体 ID（含 DSH `off` ↔ Devin `none` 映射）。
   - 支持从 `GetCliModelConfigs`（及 `devin models list` 补全/回退）同步账号模型目录。内置参考清单不证明有权限、免费或某项能力不存在。
   - **Adaptive**：在当前账号目录明确列出时可选，由 Devin 逐次分配实际模型，不是 DSH 子代理。部分账号的 RPC 目录不包含该项，此时须在宿主提供官方 CLI（PATH 或插件配置 `devinCliPath` 的可执行文件绝对路径），再刷新目录。Desktop 用户可选随包的 **`devin` 编码代理**，不是 `devin-desktop` 编辑器启动器。选中后分配失败会报错，不会静默改用另一个模型。按底层模型的单价无法反推出 Adaptive 的结算价。
   - 默认「仅显示最新代」：按插件随版本提供的厂商代际与版本阈值筛选，保留已核实的同代分支。只有明确旧代会被隐藏；新发布版本和未知家族默认可见，避免清单滞后误杀。关闭开关可显示完整账号目录。筛选同时应用于聊天模型和 Fusion 搭配。
   - 支持逐模型启用/停用，以及覆盖 `contextWindow`、`maxTokens`、`temperature`、`imageInput`、`toolsEnabled`、`reasoningEfforts` 与 `defaultReasoning`，并支持一键恢复默认。输出上限默认不超过上下文的 3/4，为大上下文模型保留 DSH 自动压缩所需的压力预算；手工设置更大的值会在有效调用时按该上限收敛并提示。
   - **Fusion**：从官方组合中选择 Lead 和 Sidekick。Lead 需要委派时，聊天显示交接卡片，并可打开 Sidekick 子会话查看工作过程；完成后 Lead 收到报告。交接需要 DSH 的本地 `spawn` 子代理后端，且副模型须在当前模型列表启用。
4. **5 分钟提示词缓存保活（默认关闭）**
   - 可在「设置 → Devin Provider」开启或调整保活间隔（30–299 秒，默认 285 秒）和单次对话最大保活次数（1–50 次，默认 6 次）。
   - 每次有效缓存命中/写入后按周期发送 `max_tokens=1` 的 `continue` 续命请求，遇新请求、401/402/429、连续 2 次缓存未命中或达到最大次数自动停止。

**运行边界：** 本插件调用 Devin 模型并将工具调用交还 DSH，不托管 Devin Desktop 的编辑器、远程 VM 或账号级支付开关。官方快速检索、差异审查、Tab、Browser/Design、原生 ACP、Cloud 等能力如何处理，以及哪些可能另收费，见[桌面能力评估](docs/desktop-capabilities.md)。

## 目录结构

- `src/index.mjs`：Host 插件入口（注册 `devin` 路由、Typert `devinProvider` RPC 与 `credentials` 集成）
- `src/devin-adapter.mjs`：基于 `PiAiAdapter` 的模型适配器包装与请求级隔离控制
- `src/devin-wire.mjs`：pi-ai `Context` ↔ Devin Connect+Proto `GetChatMessage` 协议转换与流式解码
- `src/pb.mjs`：手写 Protobuf 编解码、Connect 帧封装（>8 KiB 自动 gzip）与错误映射
- `src/keepalive.mjs`：5 分钟提示词缓存保活调度器
- `src/catalog.mjs` / `src/catalog-snapshot.json`：模型家族折叠、能力快照与逐模型覆盖解析
- `src/fusion-routes.mjs` / `src/fusion-handoff.mjs`：精确 Fusion 组合索引与 DSH Sidekick 交接工具
- `src/state.mjs`：带文件锁与 revision 校验的状态持久化（仅存非密钥元数据）
- `src/manager.mjs` / `src/oauth.mjs` / `src/quota.mjs` / `src/cli.mjs`：控制器、PKCE 登录、额度解析与 CLI 读取
- `src/client.js`：DSH 设置页（`settings.section` / `devin-provider`）
- `scripts/` 与 `.github/workflows/`：构建、检查、打包校验与发布工作流，说明见[开发与发布](docs/development.md)

## 使用条件

- **DSH Core**：最低 `0.2.3-alpha.2`（无宿主版本上限；新 Core 仍需运行时回归验证）；`@earendil-works/pi-ai`：`>=1.1.0 <2.0.0`。兼容性以目标进程实际加载的 Core 及其导出类型为准。
- **Node.js**：`>=22.19.0`（DSH 0.2.3 自身要求 Node 24.22.3 或 26.13.1）。
- **账号**：可用的 Devin 订阅；`cli` 方式需本机已用 `devin auth login` 登录。
- 工作区验证覆盖静态检查、构建产物校验、单元测试与 Core 兼容性探针；在线推理与浏览器界面操作不在仓库 CI 覆盖范围内。

## 构建与验证

```sh
node scripts/check.mjs
node scripts/build.mjs
node --test test/*.test.mjs
python -m unittest discover -s test -p 'test_*.py'
python scripts/pack.py --output-dir release-artifacts
python scripts/verify-package.py release-artifacts
```

`lib/` 为构建产物，不提交到仓库；CI 在打包前构建。打包产出 `.tgz` 与同名 `.tgz.sha256`，归档内容与 `package.json` 的 `files` 一致。

## 反馈与许可

[提交 Issue](https://github.com/KouzakiUmi/dsh-devin-provider/issues) · [GitHub Releases](https://github.com/KouzakiUmi/dsh-devin-provider/releases)

[MIT](LICENSE) · 第三方参考说明见 [NOTICE](NOTICE)。
