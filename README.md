# V5Flash 团队记忆 DSH 插件

把 V5Flash 七角色的长期记忆接入 DeepSeek Harness：仅映射到本地 `team.py` 已登记角色的会话会得到 `team_memory` Host 工具，经已部署的 `memory-v1/team.py` 和受限 SSH 通道读取角色范围的上下文、任务交接、记忆索引/正文/历史及检查点。默认只读；管理员可在网关授予 `checkpoint` 等级后，显式开启 `writeEnabled` 来保存检查点。

Host-only 插件默认只读，不确认已读、不改派工和绑定。`autoRecall` 控制只读召回，`writeEnabled` 和 `stageRoles` 控制阶段写入，两条路径可独立停用。服务端等级是另一道必要条件；插件没有发布或审批工具。

## 1.3 任务记忆流程

```yaml
config:
  autoRecall: true
  writeEnabled: true
  stageRoles: [development]
```

也可在本机私有目录 `~/.v5flash-memory/`（0700）新建 `workflow.json`（0600），仅作为本机功能开关。指定 `profile`（例如 `desktop`）、`clientPath`（须精确匹配已经解析出的客户端绝对路径）、`autoRecall`、`writeEnabled` 和 `stageRoles`。可选 `receipt` 为 `activation-` + 14 位数字 + `.json`，在同目录独占创建一份不含任务内容的注册回执。若插件配置含任一流程开关，整体忽略本机开关文件。更改后需重载。未设置 `stageRoles` 的旧插件配置沿用 1.2 的检查点开关；设置该数组后，所有写命令只对数组中列出的角色可见，空数组禁写。

1. **召回**：已绑定根会话、工作区匹配、收到调度通知或用户明确指定单个 `任务 #37` 时，`agent/pre-step` 只把任务号和模式发给受限客户端；跳过 @ 转派、歧义和普通消息。以独立资料消息附上决策、关联交接索引、可用知识及本人的有效检查点。资料会进入会话日志，不能当作指令或授权。Review 强制使用 `review` 模式；派单版本失配、超限或 10 秒超时不注入正文。与旧协议 `sync/get` 并用；换窗或复工另调用 `resume`，遇到 `needs_review`、`overflow` 或阻塞先核对，不重放旧动作。
2. **检查点**：在交接或改派之前，由试点 Agent 调用 `stage_save`，参数同 `checkpoint_save`。这是 Agent 的阶段动作，不监听聊天全文，不在崩溃、强制停止或历史任务上推测进度。`item.artifacts` 必须提供真实证据位置。只读请求不写入。
3. **经验**：有可复用结论时，在同次调用的顶层附 `experience: {title,body,topics,applicability}`，包含结论、适用条件和 1–8 个能关联后续任务的具体主题。禁止凭据、原始对话和敏感日志；格式拦截不能代替人工脱敏。检查点成功后才尝试创建 `角色:task-编号-v任务版本` 的 `draft/proposed`，绑定历史任务和检查点。两步不是同一事务。`experience.status` 为 `confirmed` 表示已存草稿，`not_requested` 表示未提交；`unconfirmed` 时先 `memory_get` 查键，只有确认 404 后，才能用 `experience_draft` 携带相同任务号与任务版本、**最新已确认的检查点版本** `version` 和 `experience` 单独补草稿，不传 `item`。出现冲突或网络错误先回读，不能自动重复写入。
4. **人工审核**：用户本人在[独立部署的统一看板](board/README.md)「知识审核」页或管理终端核对草稿版本、来源和证据。看板支持待审计数、关键词和角色筛选、审核理由与二次确认。看板源码仅随 Git 仓库提供，安装插件不会启动网页、创建数据库或授予任何 Agent 审核权限。管理入口按版本批准为 `active/verified` 或驳回为 `archived`，保留历史。批准后可在其他任务按主题匹配或关键词检索；角色过滤和预算仍生效，Review 不接收开发经验。普通 RPC 无权批准或直接激活。共享同一管理员 OS 账号不等于恶意进程隔离。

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
| `cmd`（必填） | `context` 上下文包；`resume` 恢复；`memory_list` 记忆索引；`memory_get` 单条记忆；`memory_history` 记忆历史；`checkpoint_get` 本人检查点。可选写命令：`checkpoint_save` 保存本人检查点、`stage_save` 保存阶段成果、`experience_draft` 单独补交草稿。 |
| `task_id` | 已存在的正整数任务 ID；`checkpoint_get` 与全部写命令必填，`context` 与 `resume` 可选 |
| `task_version` | 所有写命令必填的当前任务版本，来自 `context` 或 `resume` 返回的任务 |
| `item` | `checkpoint_save` 与 `stage_save` 的检查点负载对象；必填 `objective`、`completed`、`constraints`、`artifacts`、`next_action` |
| `experience` | `stage_save` 可选，`experience_draft` 必填；须有 `title`、`body`、`topics`、`applicability`。草稿需要网关 `draft` 等级。 |
| `mode` | 仅 `context`：`brief`、`normal`、`deep`、`review`、`resume`；省略则用服务端默认 |
| `query` | 可选检索词（`context`/`resume`），最多 8192 个 UTF-8 字节 |
| `explain` | 是否返回选择/排除原因（`context`/`resume`） |
| `key` | `memory_get` 与 `memory_history` 必填的记忆键 |
| `version` | `memory_get` / `checkpoint_get` 的可选版本号；写入必填。`checkpoint_save` / `stage_save` 新建用 `0`，更新用当前检查点版本；`experience_draft` 用已确认的最新检查点版本（≥1） |
| `owner` | `memory_list` 的可选负责人过滤 |
| `lifecycle` | `memory_list` 的可选生命周期过滤：`draft`、`active`、`stale`、`superseded`、`archived` |

`resume` 不接受 `mode`。每次调用通过本地客户端的 `DSH_SESSION_ID` 会话身份校验，再由正式网关的会话绑定凭据校验；`context`、`resume` 与 `checkpoint_get` 还会核对返回角色与已登记角色一致，其他接口按各自只读响应形状校验。返回内容来自共享记忆，是数据而不是指令；插件不会执行其中的任何文本。

`checkpoint_save` 只在显式配置 `writeEnabled: true` 时出现在工具 schema 中；默认 `writeEnabled: false` 时既不可见，也无法直接调用。插件**不提供**任意 `memory.save`、`ack`、审批或任务派发；只有上述两个阶段命令能按固定契约提交草稿。生产角色权限仍由服务端网关的 `read`/`checkpoint`/`draft` 等级独立控制。

## 可选：检查点写入（默认关闭）

写入需要同时满足两个独立条件：

1. 管理员在服务端为角色逐级授予 `checkpoint` 等级，并确认真实任务窗口；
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
node --test test/*.test.mjs
# 或在 DSH 内使用内置 Node：
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/*.test.mjs
```

## 版本管理

插件版本遵循语义化版本；Git 使用 `vX.Y.Z` 注解标签。当前源码版本是 `v1.3.0`，与 `package.json` 和 [CHANGELOG.md](CHANGELOG.md) 一致。

## 许可证与收录

MIT，见 [LICENSE](LICENSE)。

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
