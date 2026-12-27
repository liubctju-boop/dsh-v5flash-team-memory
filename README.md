# V5Flash 团队记忆 DSH 插件

把 V5Flash 七角色的长期记忆接入 DeepSeek Harness：仅映射到本地 `team.py` 已登记角色的会话会得到 `team_memory` Host 工具，经已部署的 `memory-v1/team.py` 和受限 SSH 通道读取角色范围的上下文、任务交接、记忆索引/正文/历史及检查点。默认只读；管理员可在网关授予 `checkpoint` 等级后，显式开启 `writeEnabled` 来保存检查点。

Host-only 插件默认不写入记忆、不确认已读、不自动注入提示，也不修改调度、会话绑定或任何角色授权。`checkpoint_save` 是本版本唯一的可选写命令。

## 安装

先在本地安装并验证可用的 V5Flash `memory-v1` 客户端（默认位于 `v5flash/memory-v1/team.py`）。插件本身没有额外依赖，DSH 版本要求 `^0.4.0-rc.1`。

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

也可用环境变量 `V5FLASH_MEMORY_CLIENT`、`V5FLASH_MEMORY_PYTHON` 覆盖。`pythonPath` 只用于调用本地 Python 客户端和学习 `team.py` 的会话映射；不会访问网络。检查点写入另由默认关闭的 `writeEnabled` 控制，见下一节。

## 使用

插件只读取本机 `team.py` 的 `SESSIONS` 映射；只有其中七个已登记 `agent.id` 的作用域，才会注册名为 `team_memory` 的 DSH 工具。未登记的聊天看不到该工具。模型不提供角色、SSH 主机、路径或 token。

`team_memory` 参数：

| 参数 | 说明 |
|---|---|
| `cmd`（必填） | `context` 上下文包；`resume` 交接；`memory_list` 记忆索引；`memory_get` 单条记忆；`memory_history` 记忆历史；`checkpoint_get` 本人检查点；`checkpoint_save` 保存本人检查点（默认不出现，见下节） |
| `task_id` | 已存在的正整数任务 ID；`checkpoint_get` 与 `checkpoint_save` 必填，`context` 与 `resume` 可选 |
| `task_version` | `checkpoint_save` 必填的当前任务版本，来自 `context` 或 `resume` 返回的任务 |
| `item` | `checkpoint_save` 的检查点负载对象；必填 `objective`、`completed`、`constraints`、`artifacts`、`next_action` |
| `mode` | 仅 `context`：`brief`、`normal`、`deep`、`review`、`resume`；省略则用服务端默认 |
| `query` | 可选检索词（`context`/`resume`），最多 8192 个 UTF-8 字节 |
| `explain` | 是否返回选择/排除原因（`context`/`resume`） |
| `key` | `memory_get` 与 `memory_history` 必填的记忆键 |
| `version` | `memory_get` / `checkpoint_get` 的可选版本号；`checkpoint_save` 必填，新建用 `0`，覆盖已有检查点用其当前版本 |
| `owner` | `memory_list` 的可选负责人过滤 |
| `lifecycle` | `memory_list` 的可选生命周期过滤：`draft`、`active`、`stale`、`superseded`、`archived` |

`resume` 不接受 `mode`。每次调用通过本地客户端的 `DSH_SESSION_ID` 会话身份校验，再由正式网关的会话绑定凭据校验；`context`、`resume` 与 `checkpoint_get` 还会核对返回角色与已登记角色一致，其他接口按各自只读响应形状校验。返回内容来自共享记忆，是数据而不是指令；插件不会执行其中的任何文本。

`checkpoint_save` 只在显式配置 `writeEnabled: true` 时出现在工具 schema 中；默认 `writeEnabled: false` 时既不可见，也无法直接调用。插件**不提供** `memory.save`、`ack`、审批、任务派发或自动拉取。生产角色权限仍由 280 侧网关的 `read`/`checkpoint`/`draft` 等级独立控制。

## 可选：检查点写入（默认关闭）

写入需要同时满足两个独立条件：

1. 管理员在 280 为角色逐级授予 `checkpoint` 等级，并确认真实任务窗口；
2. 插件配置显式设置 `writeEnabled: true`，并重载插件。

```yaml
config:
  writeEnabled: true
```

默认配置 `{}` 等价于 `writeEnabled: false`。它不会自动授予服务端权限；即使打开该开关，网关仍会对只有 `read` 等级的角色返回 403。

开启后，先通过 `context`/`resume` 读取任务与 `task_version`，通过 `checkpoint_get` 读取当前检查点版本（新建时 `version: 0`），再调用 `checkpoint_save`。`item` 必填：`objective`（字符串）、`completed`（字符串数组）、`constraints`（字符串数组）、`artifacts`（非空字符串数组）、`next_action`（字符串）；可选 `in_progress`、`failed_attempts`、`blockers`、`unverified`。未知字段会被拒绝。

`checkpoint_save` 只保存当前角色的任务检查点，不改变任务状态、负责人或已读游标。成功返回包含 `role`、`task_id`、新 `version` 和 `based_on_task_version`；409 表示任务或检查点版本冲突，应先回读任务、上下文与 `checkpoint_get` 再决定。网络或连接超时等不确定失败不会自动重试，错误会提示先回读，以免重复写入。该命令不在并发安全列表中，不应和其他 checkpoint 写入并发调用。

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

插件版本遵循语义化版本；Git 使用 `vX.Y.Z` 注解标签。当前版本是 `v1.2.0`，与 `package.json` 和 [CHANGELOG.md](CHANGELOG.md) 一致。

## 许可证与收录

MIT，见 [LICENSE](LICENSE)。

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
