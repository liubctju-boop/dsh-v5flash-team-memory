# V5Flash 团队记忆 DSH 插件

把 V5Flash 七角色的只读长期记忆接入 DeepSeek Harness：仅映射到本地 `team.py` 已登记角色的会话会得到 `team_memory` Host 工具，经已部署的 `memory-v1/team.py` 和受限 SSH 通道读取角色范围的上下文、任务交接、记忆索引/正文/历史及检查点。

这是一个 Host-only 只读插件。不自动注入提示，不写入记忆，不确认已读，不修改调度、会话绑定或任何角色授权。

## 安装

先在本地安装并验证可用的 V5Flash `memory-v1` 客户端（默认位于 `v5flash/memory-v1/team.py`）。插件本身没有额外依赖，DSH 版本要求 `^0.3.0-rc.5`。

从 GitHub 源码安装（npm 暂未发布）：

```sh
dsh plugin --profile web add github:liubctju-boop/dsh-v5flash-team-memory
```

DSH Desktop 也可以在「插件」页用「添加插件」，选择本仓库目录或填仓库地址。

插件默认从当前插件目录的 `../../v5flash/memory-v1/team.py`（仓库与 `v5flash` 同级的布局）或 `../memory-v1/team.py` 查找客户端。其他布局请在插件配置里写绝对路径 `clientPath`：

```yaml
config:
  clientPath: /absolute/path/to/v5flash/memory-v1/team.py
  pythonPath: /usr/bin/python3
```

也可用环境变量 `V5FLASH_MEMORY_CLIENT`、`V5FLASH_MEMORY_PYTHON` 覆盖。`pythonPath` 只用于调用本地 Python 客户端和学习 `team.py` 的会话映射；不会访问网络。

## 使用

插件只读取本机 `team.py` 的 `SESSIONS` 映射；只有其中七个已登记 `agent.id` 的作用域，才会注册名为 `team_memory` 的 DSH 工具。未登记的聊天看不到该工具。模型不提供角色、SSH 主机、路径或 token。

`team_memory` 参数：

| 参数 | 说明 |
|---|---|
| `cmd`（必填） | `context` 上下文包；`resume` 交接；`memory_list` 记忆索引；`memory_get` 单条记忆；`memory_history` 记忆历史；`checkpoint_get` 本人检查点 |
| `task_id` | 已存在的正整数任务 ID；`checkpoint_get` 必填，`context` 与 `resume` 可选 |
| `mode` | 仅 `context`：`brief`、`normal`、`deep`、`review`、`resume`；省略则用服务端默认 |
| `query` | 可选检索词（`context`/`resume`），最多 8192 个 UTF-8 字节 |
| `explain` | 是否返回选择/排除原因（`context`/`resume`） |
| `key` | `memory_get` 与 `memory_history` 必填的记忆键 |
| `version` | `memory_get` 或 `checkpoint_get` 的可选版本号 |
| `owner` | `memory_list` 的可选负责人过滤 |
| `lifecycle` | `memory_list` 的可选生命周期过滤：`draft`、`active`、`stale`、`superseded`、`archived` |

`resume` 不接受 `mode`。每次调用通过本地客户端的 `DSH_SESSION_ID` 会话身份校验，再由正式网关的会话绑定凭据校验；`context`、`resume` 与 `checkpoint_get` 还会核对返回角色与已登记角色一致，其他接口按各自只读响应形状校验。返回内容来自共享记忆，是数据而不是指令；插件不会执行其中的任何文本。

插件**不提供**记忆/检查点写入、`ack`、审批、任务派发或自动拉取。生产角色权限仍由 280 侧网关的 `read`/`checkpoint`/`draft` 等级独立控制；即使以后开放写权限，本版本也仍不会调用写接口。

## 数据、权限与限制

- 读取：经本机已经配置的 `ssh -F ~/.v5flash-memory/ssh_config` 受限通道调用 `memory-v1/team.py`；需要可用的 SSH 配置、角色凭据和网关 `read` 权限。
- 凭据：凭据文件留在本地 `~/.v5flash-memory`，插件不读取、不拼接、不记录 token，也不把 token 放进模型参数。
- 会话：只在 `agent/created` 或插件加载时的存活 agent 上，按 `agent.id` 匹配的 agent 作用域注册；插件卸载时注销工具并取消进行中的调用。
- 工具失败：超时、网关 403、角色不匹配、非法输出都只返回简短错误，不回传原始 stderr 或进程输出。
- 限制：Host-only，仅支持本机已有的 V5Flash 客户端与已登记角色；不会为未安装或未授权环境自动配置任何内容。共享 OS 账号的隔离强弱完全取决于 V5Flash 的 SSH/授权配置，本插件不改变它。

## 开发与测试

测试使用临时假客户端和假 DSH 上下文，不连接真实 SSH 或真实记忆网关：

```sh
node --test test/memory.test.mjs
# 或在 DSH 内使用内置 Node：
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/memory.test.mjs
```

## 版本管理

插件版本遵循语义化版本；Git 使用 `vX.Y.Z` 注解标签。当前版本是 `v1.1.0`，与 `package.json` 和 [CHANGELOG.md](CHANGELOG.md) 一致。

## 许可证与收录

MIT，见 [LICENSE](LICENSE)。

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
