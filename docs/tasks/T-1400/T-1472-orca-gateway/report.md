# T-1472 Orca 网关接入报告

## 改动文件

- `gateway/orca.mjs`：新增 Orca HTTP/WS 按会话转发、未开通提示、自动配对、Mac 桌面配对链接、秘密哈希存储/轮换/作废、路径穿越保护和 no-store 响应。
- `gateway/gateway.mjs`：接入 Orca 路由和升级处理；预览域名拒绝 Orca；退出页清理 Orca 两个 localStorage 标记。
- `gateway/runtime/index.mjs`、`gateway/runtime/docker.mjs`、`gateway/runtime/k8s.mjs`：为名单内用户注入 `WP_ORCA`、`WP_ORCA_PORT`、`WP_ORCA_ADDRESS`。
- `gateway/organization/default.json`、`gateway/organization/resolve.mjs`、`gateway/organization/resolve.d.mts`：增加并校验默认关闭的 `features.orca` 配置。
- `gateway/aionui.mjs`：容器环境变更触发重建；把 orcad 进程树下的 Claude/Codex 等智能体进程判为忙，orcad 空闲本身不判忙。
- `gateway/tests/orca.test.mjs`：覆盖无会话、未开通、配对命令字段、秘密只存哈希、错误秘密/路径、WS 无会话断开。
- `docs/orca.md`：部署和组织开关说明。

## 验证

通过：

- `node --test gateway/tests/orca.test.mjs`（4 个行为断言组通过）
- 相关改动文件 `node --check`
- `git diff --check`
- `gateway/tests/desktop-auth.test.mjs`、`gateway/tests/feishu-bot.test.mjs`、`gateway/tests/my-key-client.test.mjs` 通过。

当前沙箱限制：

- 需要监听本地端口的既有 voice 测试在沙箱中返回 `listen EPERM`。
- `desktop-relay`/部分 Feishu 测试依赖 `ws`，当前工作区未安装依赖，Node 报 `ERR_MODULE_NOT_FOUND`；未新增依赖。
- 没有使用 Orca 真包做联网端到端验证；镜像侧需要提供 `orcad`、`orca` 和三个 `WP_ORCA*` 环境变量契约。

# T-1472 Orca 网关返工第 2 轮报告

日期：2026-11-29

## 审核必改

- `gateway/organization/resolve.mjs` 的 `features.orca.users` 校验保留普通 slug，同时明确允许 `"*"`，通配用户不会再让组织配置启动失败。
- `gateway/orca.mjs` 的桌面路径代理、页面响应、JSON 响应和上游代理都明确返回已处理结果；网关不会继续路由已结束的响应。
- `gateway/gateway.mjs` 对预览域名拒绝 `/_wp/orca*` 请求时统一发送 `Cache-Control: no-store`，来源为预览域名的拒绝也同样处理。
- `gateway/tests/orca-e2e.test.mjs` 使用真实 Orca 1.4.281 服务端包、两个独立数据目录和两个 orcad，覆盖网页版静态资源、登录会话隔离、配对前缀、WS 升级、无会话断开、秘密路径错误/作废 404、日志不泄漏及 Mac CLI `environment add` 接入。没有包或下载失败时只输出原因并跳过。

## 其它修订

- `/_wp/orca/desktop/revoke` 现在只接受带 CSRF 的 POST；GET 返回 404。
- upgrade 路由只接管 `/_wp/orca/` 与 `/_wp/orca-d/` 前缀，类似 `/_wp/orca-invalid` 留给原有路由。
- `aionui.mjs` 抽出 `orcaProcessesBusy`：orcad 的 Claude/Codex 等后代进程算忙，只有 orcad 守护进程算闲，并补充了直接测试。
- `docs/orca.md` 增加开关配置、Mac 三步接入和回退说明。

## 验证

```text
cd gateway && npm ci
# added 2 packages; audited 3 packages; 0 vulnerabilities

node --test gateway/tests/orca.test.mjs gateway/tests/aionui-orca-busy.test.mjs gateway/tests/orca-e2e.test.mjs
# 8 tests passed

node --test gateway/tests/*.test.mjs
# 全量命令已运行；Orca 相关测试通过。仓库原有的 market-shared 测试因环境缺少 Python 模块 yaml 失败，另有原有真实网关测试受当前演练环境限制失败；失败均发生在本轮未改动的功能。
```

全量失败的首个明确原因是 `ModuleNotFoundError: No module named 'yaml'`（`gateway/tests/market-worker.py` 导入镜像脚本）；本轮没有新增 Python 或 npm 依赖。

端到端测试使用发布包 SHA-256 `5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620`。测试输出和网关捕获日志均不打印配对链接、配对码、设备票或秘密。


## 第 3 轮

- 忙碌判断现在识别真实 1.4.281 进程树中的 CLI、`orcad-server.js`、`daemon-entry.js`、`orcad.js` 以及 `orca-ide`/`orcad` 包装进程，从每个 Orca 根进程递归扫描完整子树。Claude、Codex 及支持的其他智能体命令统一由常量维护；daemon-entry 被 PID 1 收养时仍作为根进程处理，不相干的 Node 子树不会计入。测试覆盖真实进程参数、空闲、智能体子进程、嵌套子进程、收养 daemon 和不相干 Node 树。
- 秘密路径校验会遍历所有状态哈希后才决定结果，哈希比较使用 `timingSafeEqual`；非公开 Host 的 403 也返回 `Cache-Control: no-store`。
- 网关新增不含凭据的 logger 回调，端到端测试实际收集网关 HTTP/WS 日志，确认日志非空且不含配对链接、配对码、设备票或秘密原文。
- 端到端测试使用真实 1.4.281 服务包和临时 TLS 网关，分别启动 Alice/Bob 两个 orcad。测试证明 A 会话访问 B slug、Host、查询参数及 A 秘密拼接路径时不会获得 B 的设备标识或触达 B；正向网关 WS 必须完成 101，匿名 WS 仍被拒绝。
- Mac 流程使用包内 `runtimes/node-*/bin/node orcad/out/cli/index.js`：`environment add --pairing-code` 后执行 `search --index-status --environment` 完成远端 WS 请求；作废秘密后同一命令失败。测试没有打印任何配对材料。
- 为保持旧组织测试中“关闭全部 feature”配置的兼容性，`features.orca: false` 归一化为关闭对象；默认组织配置明确加入关闭的 Orca 配置。

真实包端到端命令及输出（跳过数为 0）：

```text
$ node --test gateway/tests/orca-e2e.test.mjs
✔ Orca gateway real HTTP/WS forwarding, isolation, secret revocation and redacted logs
ℹ tests 1
ℹ pass 1
ℹ fail 0
ℹ skipped 0
```

完整网关测试使用 `node --test gateway/tests/*.test.mjs`（当前 Node 版本直接传目录会报模块解析错误）。结果为 345 tests、332 pass、13 fail、0 skipped；13 个失败全部是既有 `market-worker` 缺少 Python `yaml` 模块，Orca、桌面中继和语音测试通过。未新增 npm 依赖，未提交 git commit。


## 第 4 轮

- 网关在进入 Orca WebSocket 分支前执行统一 Origin 校验。`/_wp/orca/` 仅接受主站来源，预览来源和其他网站来源会关闭升级；`/_wp/orca-d/<秘密>/` 允许无 Origin、`file://` 或应用自有来源，预览来源和其他网站来源会关闭升级。
- 无会话的 Orca GET/HEAD 页面请求返回带回跳地址的 302；非 GET 请求返回 `401` JSON 和 `Cache-Control: no-store`。`/_wp/orca/open` 的配对脚本收到 401 后跳转 `login`。
- 端到端测试同时验证 A/B 容器路由、主站与预览 Origin、秘密路径无 Origin 与预览 Origin、真实 WebSocket 转发、作废和日志脱敏。

### 真包端到端

命令：`node --test gateway/tests/orca-e2e.test.mjs`

```text
✔ Orca gateway real HTTP/WS forwarding, isolation, secret revocation and redacted logs (5274.136032ms)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 5365.794438
```

### Orca 单测

命令：`node --test gateway/tests/orca.test.mjs`

```text
✔ Orca requires a session and gives disabled users a clear page (2.132052ms)
✔ anonymous page requests redirect and API requests return login JSON (0.834961ms)
✔ open page redirects to login when its pairing request gets 401 (0.23929ms)
✔ WebSocket Origin policy accepts the gateway and desktop app origins only (0.36948ms)
✔ wildcard organization admission enables any valid user slug (0.21699ms)
✔ pair uses the container user and returns only pair fields (0.325381ms)
✔ completed pages are terminal and revoke is POST-only with CSRF (0.22065ms)
✔ desktop secret state contains only a hash and invalid paths are identical 404s (1.577881ms)
✔ websocket upgrade without a session is closed before reaching a container (2.464782ms)
ℹ tests 9
ℹ suites 0
ℹ pass 9
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 126.067511
```

## 第 5 轮

- `/_wp/orca-d/<秘密>/` 的普通 HTTP 请求在校验后直接返回 404，不再访问或转发用户容器；该路径仍只在 WebSocket upgrade 分支转发。主路径 Orca HTTP 响应补 `X-Content-Type-Options: nosniff`。
- 已检查 Orca 1.4.281 真包 `orcad/out/cli/index.js`：配对环境端点明确记录为 `kind:"websocket"`，远程运行时请求调用 `transport.sendWebSocketRequest` / `sendWebSocketRequestWithStatusPreflight`，未发现桌面远程运行时的 HTTP 请求路径。因此秘密路径只放行 WebSocket 是桌面端所需传输方式。
- `desktop/pair`、`desktop/generate` 改为带 CSRF 的 POST；GET 返回 405。桌面页按钮使用 `credentials:'same-origin'` 的同源 fetch，并在页面 DOM 中显示链接。配对命令成功后才写入新秘密哈希；失败时旧秘密保持可用。补充了跨站 Origin、GET 不改状态和失败保留旧秘密的测试。
- K8s `workpartner-user-ingress` 仅在 Orca 启用时追加组织配置 `features.orca.port`；关闭 Orca 时仍只有 nextPort 和 3092。补充渲染及端口校验测试。
- `docs/orca.md` 更新秘密路径、桌面 POST/CSRF 契约，并说明 `features.orca.feishuBridge` 由每人镜像侧默认机器人/消息桥任务读取，网关只透传配置。

真包 `node --test gateway/tests/orca-e2e.test.mjs`（包 SHA-256：`5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620`）：

```text
✔ Orca gateway real HTTP/WS forwarding, isolation, secret revocation and redacted logs (9301.858763ms)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 9388.127835
```

Orca 相关单测 `node --test gateway/tests/orca.test.mjs gateway/tests/aionui-orca-busy.test.mjs`：

```text
✔ Orca busy detection counts Claude/Codex descendants but not an idle orcad (1.499031ms)
✔ Orca requires a session and gives disabled users a clear page (1.654672ms)
✔ anonymous page requests redirect and API requests return login JSON (0.77345ms)
✔ open page redirects to login when its pairing request gets 401 (0.2236ms)
✔ WebSocket Origin policy accepts the gateway and desktop app origins only (0.185051ms)
✔ wildcard organization admission enables any valid user slug (0.17081ms)
✔ pair uses the container user and returns only pair fields (0.31735ms)
✔ completed pages are terminal and revoke is POST-only with CSRF (0.18651ms)
✔ desktop pair and generate are POST-only, CSRF-protected, and the page uses same-origin credentials (0.29319ms)
✔ desktop secret state contains only a hash, valid secret HTTP is always 404, and pair failure keeps old state (1.619742ms)
✔ websocket upgrade without a session is closed before reaching a container (0.45557ms)
ℹ tests 11
ℹ suites 0
ℹ pass 11
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 84.939501
```

K8s 渲染相关 `node --test tools/k8s-render.test.mjs`：67 passed, 0 failed, 0 skipped；`node --check`、`git diff --check` 通过。以上测试和报告均未输出配对链接、配对码、设备票或秘密。
