# 长期知识审核看板

这是可单独部署的 Flask 项目，不是 DSH 插件进程的一部分。它包含任务、知识库、知识审核与团队动态页面，以及配套的记忆网关和存储代码。不提供真实的账号、代理地址、数据库、密钥或 SSH 配置。插件仍需要与目标环境配套的受限 Python 客户端；本目录不是客户端安装程序。

## 如何审核

用指定的 SSO 账号进入 `/#memory-review`。导航会显示待审数量，页面可按角色、关键词或 `#任务号` 筛选。点击「查看证据」核对正文、适用条件、历史任务与检查点版本、证据位置，填写不含敏感信息的理由，再确认批准或驳回。这里只展示证据引用，不下载文件或执行草稿中的指令。

- **批准生效**：追加 `active/verified` 版本，保留来源，解除原任务限制，按主题及角色规则参与后续召回。Review 仍独立过滤。
- **驳回归档**：追加 `archived` 版本，不参与召回。两种操作均不改动任务、游标或检查点。
- **冲突或超时**：查看凭证绑定登录账号、记忆键与草稿版本，15 分钟有效。网页与终端共用版本检查，已处理或已改版的草稿不能覆盖。响应不明先核对实际状态，不要盲目重试。审计只记录理由摘要，不保存理由原文。

仅展示来源可核验的 `experience` 项目草稿：键为 `角色:task-任务号-v任务版本`，来源依次为 `hub:task:任务号@任务版本` 和 `checkpoint:任务号:角色@检查点版本`。作者、历史负责人、检查点与实际证据必须匹配。批准和驳回不是普通角色 RPC，也不是 `team_memory` 命令。

## 离线验证

在本目录运行，使用 Python 3.10+、支持 `fcntl` 的系统和独立虚拟环境。测试使用临时数据库、虚构账号、文档示例 IP 及真实审核子进程，不会访问实际服务。

```sh
python3 -m pip install -r requirements.txt
python3 -B -m unittest -v test_board
# 可选：已安装 Google Chrome 时，验证批准、驳回、终端抢先处理、响应丢失
python3 -m pip install playwright
python3 -B check_board.py
```

## 接入环境

1. 使 `app/`、`memory-v1/` 和私有 `data/` 处于同一级。服务账号应为非 root 用户，只能写入 `data/`（0700），数据库 `hub.sqlite` 与 32 字节随机签名文件 `board-review.key` 由该账号独享（0600）。密钥必须在所有 Web 工作进程间共享；不要提交到仓库。审核模块只接受这一布局，`HUB_DATA` 应使用规范绝对路径。
2. 仅对**全新的空环境**，在本目录以该服务账号执行以下初始化。已有库不要照做；升级前应先备份并在隔离库验证四张表、目录权限和网关兼容性。脚本不创建账号、不启动服务、不授予写权限。

```sh
set -eu
umask 077
export HUB_DATA="$(pwd -P)/data"
mkdir -m 700 "$HUB_DATA"
python3 -B app/hub.py init
python3 -IB memory-v1/gateway.py migrate
python3 -IB -c 'import os; open("data/board-review.key", "xb").write(os.urandom(32))'
```

3. 在独立 HTTPS 域名根路径部署 `app/hub.py` 的 `hub:create_app()`。用生产 WSGI 服务器，工作目录为 `app/`。仅允许专用的受信任认证代理连接后端，禁止从非可信网络或共享本地用户直接访问。代理必须删除客户端提供的身份头，并在完成 SSO 后**覆盖** `X-Forwarded-User` 和 `X-Forwarded-Proto`，保留原始 Host、Origin、Referer。不要用 `ProxyFix` 或 `X-Forwarded-For` 替代实际 TCP 对端检查。同源应用不能充当独立的安全边界。

| Web 服务环境变量 | 含义 |
| --- | --- |
| `HUB_DATA` | 上述私有数据目录的绝对路径 |
| `V5FLASH_BOARD_HOST` | HTTPS 主机名，不含协议和路径，例如 `board.example.test` |
| `V5FLASH_BOARD_PROXIES` | 可信代理对端 IP，用英文逗号分隔；不支持网段和通配符 |
| `V5FLASH_BOARD_USER` | 唯一获授权的 SSO 账号，必须由代理认证，不能由请求体指定 |

4. 缺少身份配置时 API 默认拒绝。检查 `/healthz`、未授权请求被拒绝、本人登录后能读取待审列表。空库无待审条目。接入现有角色时由管理员单独配置受限通道，角色端只允许 `gateway.py rpc`，不要给角色访问管理命令、服务账号、数据库或审核密钥的权限。共享管理员系统账号不能提供恶意进程隔离。

管理终端以数据属主身份在本目录运行 `python3 -IB memory-v1/review.py list` 查看待审键及版本；`show KEY --version V` 查看详情。只有本人核实证据后才可使用 `approve` 或 `reject` 并指定 `KEY --version V --reason 理由`。终端参数可能进入历史记录，切勿输入敏感信息。
