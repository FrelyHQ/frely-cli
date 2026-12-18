# frely-cli 本地免 key 调用大模型：方案

状态：决策已定（2026-12-18，wyatt）：D4 本地令牌可选、默认不设；D7 默认一台设备一个授权，可以另建多个；其余按推荐。

## 目标

开发 AI 应用时，应用本身不配置、不持有 Frely API key。用户对 frely-cli 授权一次（可用时长、消费上限，与创建新 key 走同一审批流程），frely-cli 在本机提供 OpenAI / Anthropic 兼容地址，应用只填 base URL 就能调用。

由此缩小 key 泄露面：应用代码、`.env`、日志、仓库里都没有 key；授权到期或花到上限，服务端直接拒绝。

不在范围内：网关计费规则、多台电脑共享一个端点、新的网页。

## 已有能力核对

| 能力 / 模块 | 现状 | 处理 |
| --- | --- | --- |
| 本地模型代理 `src/agent/local/model-proxy.ts` | 只放行模型端点（chat/completions、responses、embeddings、messages、count_tokens、models），丢掉应用带来的认证头，出口时加真实 key；已支持 loopback TCP | 复用；扩展 Host / Origin 校验、可选本地令牌（D4）和到期提示（D5） |
| 网关路由 `src/task/model-route.ts` 的 `gatewayRoute` | 指向 Frely 网关，带并发槽 | 复用 |
| 本机 Provider 路由（同文件 `localRoute`） | 本机模型直连，不经网关 | 视 D6 |
| 安全存储 `credential-store` / `readApiKey` | 按网关 origin 存 key | 复用存储层；新开独立条目，不和 `frely agent key` 混用 |
| 等待审批 `callCloudToolAwaiting` / `callUntilApproved` | 遇 `confirmation_required` 打印链接和授权码，等批准后只执行一次 | 复用 |
| `keys.create` 云工具 + 网页审批 | 入参只有 name、expiresAt；每次需网页批准；原始 key 只返回一次 | 扩展：同一次审批带消费上限（D2） |
| `keys.set_limits` | lifetimeAmount / periodicAmount / expiresAt，每次需批准 | D2 不同意时复用 |
| 网关 key 校验 | 过期、停用、吊销即 401；预算由网关执行 | 复用，限制由服务端强制 |
| `keys.revoke` | 每次需批准 | 复用（D5 的 stop） |
| `frely agent setup codex\|claude-code` | 建 key 后写进第三方应用配置文件 | 不复用：这正是要避免的做法 |
| CLI 后台服务 | 常驻 | 视 D3 扩展 |
| `frely model serve / status / stop` 命令 | 无 | 新建 |

## 执行路径（决策项）

### D1 上游凭据：为本地端点单独签一把 Frely API key（推荐）

流程：`frely model serve --hours 24 --limit 5` → CLI 调 `keys.create`（带时长和上限）→ 打印审批链接和授权码（与网页建 key 同一个审批页）→ 批准后 key 只进 CLI 进程和系统安全存储 → 代理出口时加上。

- 同意：服务端不增加新概念；用量、预算、吊销都在控制台 Keys 里可见可管；到期和超额由网关强制，即使有人绕过 CLI 拿到 key 也只能用到上限。
- 不同意（改为服务端新建"绑定 CLI 登录的短期模型令牌"）：key 不落本机，但要新增令牌类型、网关鉴权分支和控制台展示，工作量约是 D1 的 3 到 5 倍。对"应用拿不到 key"这个目标没有额外收益，因为 D1 的 key 本来只在 CLI 里。

### D2 `keys.create` 一次审批带上上限（推荐扩展）

扩展 `keys.create` 入参：`lifetimeAmount`、`periodicAmount`（结构同 `keys.set_limits`）。审批摘要写明时长和上限；建 key 与设限额在同一事务里完成。

- 同意：一次批准完成，和"创建新 key 的流程相同"一致；不存在"key 已建但还没设上限"的空窗。
- 不同意：CLI 先 `keys.create` 再 `keys.set_limits`，用户批两次；中间有一段没有上限的 key（只在 CLI 内存里）。服务端零改动。

### D3 本地端点跑在哪里

- 方案 A（推荐）：放进后台服务常驻，固定端口（默认 `127.0.0.1:4141`，可改），关终端不中断；`frely model stop` 停止并吊销 key。应用的 base URL 长期不变。代价是后台服务多一项状态管理。
- 方案 B：前台命令，Ctrl-C 即停。实现最少，生命周期一目了然；但关终端或重启后要重新运行（不需重新授权，key 未到期时仍在安全存储里）。

### D4 本机其它进程能否调用（已定：本地令牌可选，默认不设；Host / Origin 校验始终开启）

只监听 127.0.0.1；拒绝带浏览器 `Origin` 的请求，拒绝 `Host` 不是 `127.0.0.1` / `localhost` 的请求（防网页通过 DNS rebinding 偷用）；应用随便填一个占位 key（SDK 要求非空）。

- 默认（不设令牌）：真正免 key。风险是本机任意进程（包括恶意依赖包）能在授权期内花到上限为止，这由 D1、D2 的时长和上限兜底。
- 可选 `--local-token`：serve 时生成一个随机本地令牌（只在本机有效，存安全存储，`frely model status` 可查看），代理只接受带这个令牌的请求。多一层保护，代价是应用要配这个令牌。

### D5 到期、花完、停止（定下即可，不是分叉）

到期或超额时端点把网关的 401 / 402 原样返回，并附一句"运行 frely model serve 重新授权"。不自动续期，不自动发起新审批。`frely model stop` 停端点并吊销这把 key（吊销需一次批准）。

### D6 是否顺带走本机 Provider（推荐第一版不带）

- 同意不带：只走 Frely 网关，所有调用都计入这把 key 的上限和用量，"授权 = 时长 + 上限"的语义清楚。
- 不同意（带上）：复用 `localRoute`，本机模型免费直连；但这部分不受上限约束、也不进 key 用量。

### D7 一台电脑一个授权，还是每个应用一个（已定：默认一台设备一个，可以另建多个）

- 默认：不带 `--name` 时是这台设备的默认授权，一个端口（4141）、一把 key，多个应用共用一个上限。
- 另建：`frely model serve --name <名称>` 再建一个授权，各签一把 key、各开一个端口（默认从 4142 起找空闲端口，可用 `--port` 指定），独立上限和用量。`status` 列出全部，`stop [--name <名称>]` 停一个，`stop --all` 全停。

## 第一版范围（按已定决策）

- CLI：`frely model serve [--name <名称>] [--hours N | --until <时间>] [--limit <USD>] [--period <USD>/<时长>] [--port N] [--local-token]`、`frely model status`、`frely model stop [--name <名称> | --all]`。默认授权 `serve` 成功后输出：
  - `OPENAI_BASE_URL=http://127.0.0.1:4141/v1`
  - `ANTHROPIC_BASE_URL=http://127.0.0.1:4141`
- 服务端（friday-relay）：只做 D2 的 `keys.create` 入参扩展和审批摘要。
- 测试：沿用代理已有测试；新增"未批准不开端口""到期 401 透传""Origin / Host 拒绝""本地令牌开启时无令牌拒绝""多个授权各自端口和 key""stop 后 key 吊销"。

## 其他路径简述

1. 给应用发短期 key（写进 `.env`）：最省事，但 key 进了应用目录，不满足防泄露目标。
2. `frely run -- <命令>` 给子进程注入 base URL：和本方案互补，可以后加，本次不做。
3. 服务端短期令牌（D1 的"不同意"分支）：安全边界相同、工作量大得多，等有"多台电脑共用一次授权"的需求再考虑。
