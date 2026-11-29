# T-1472 Orca 接入 2/3：网关按登录转发 Orca、自动配对、Mac 接入、忙碌判断

## 目标
开了 Orca 的用户飞书登录工作伙伴后打开 `/_wp/orca/open`，不用配对就进入他自己容器里的 Orca 网页版；在 `/_wp/orca/desktop` 能生成给 Mac 桌面版 Orca 用的接入链接。

## 背景
完整执行规格在 `/tmp/orca-inputs/spec.md`（先通读，「契约」「安全」两节必须照做）。镜像侧（T-1471 并行在做）会在容器里按 `WP_ORCA=1` 起 orcad，端口 `WP_ORCA_PORT`（默认 6768），命令行 `orca` 在 PATH 上。
相关代码：
- `gateway/gateway.mjs`：HTTP 路由、`resolve()`、`userFor()`，425 行起的 upgrade 处理（无 cookie 直接断开）。
- `gateway/runtime/{index,docker,k8s,k8s-exec}.mjs`：`runtime.exec(slug, cmd, opts)` 在容器内执行命令；容器创建时的环境变量。
- `gateway/aionui.mjs`：约 273、337 行的忙碌判断只认 cc-connect 子进程。
- `gateway/desktop-auth.mjs`：每人凭据只存哈希的先例。
- 组织配置解析：`organization/`、`gateway/organization`。
Orca 1.4.281 同版本包可读：`/root/build/notes/orca-1128/orca-server/orca-server-1.4.281-linux-x64/`，网页版在 `out/web/`。参考源码（1.4.214，较旧）在 `/root/build/notes/orca-1128/src/src/`：网页版自动配对 `renderer/src/web/pairing/web-pairing.ts`、`web-runtime-environment.ts`；`webClientUrl` 生成 `main/runtime/rpc/server/runtime-rpc-pairing-types.ts`；静态资源前缀 `main/runtime/rpc/transports/websocket/static-web-client-handler.ts`。

## 要做的事
1. 读组织配置 `features.orca`（结构见规格），判断某用户是否开启。创建/重建开启用户的容器时传 `WP_ORCA=1`、`WP_ORCA_PORT`、`WP_ORCA_ADDRESS=wss://<组织配置里的公开主机>/_wp/orca/`。docker 和 k8s 两种运行时都要。
2. `/_wp/orca/*` 的 HTTP 和 WS 转发到本人容器 `<地址>:<port>`，按规格处理前缀、无会话、预览域名来源、`no-store`。未开启的用户访问时返回清楚的中文提示页。
3. `/_wp/orca/open` 和 `POST /_wp/orca/pair`：按规格实现自动配对。用 `runtime.exec` 以容器用户执行 `orca pair --address … --rotate --json`，只取需要的字段。浏览器侧写标记 `wp.orca.pairedFor`，换账号重配；退出登录时清这两个 localStorage 键（找到现有退出流程接上）。
4. `/_wp/orca/desktop`、生成/作废接口和 `/_wp/orca-d/<秘密>/*` 转发：秘密只存哈希、定长比较、按人一条、重新生成即作废旧的。页面给出 Orca 桌面版下载链接（官方发布页）和三步说明：下载安装 → Settings → Remote Orca Servers → Add server 粘贴。页面中文、简洁，沿用网关现有提示页风格。
5. 忙碌判断：orcad 进程树下在跑的智能体进程（claude、codex 等）也算忙；只有 orcad 本身空闲不算忙。
6. 测试：`gateway/tests/` 补端到端风格的测试（起网关测试实例和假的用户容器上游，或用 1.4.281 真包），覆盖有/无会话、未开启用户、换账号重配标记、秘密路径对/错/作废、前缀穿越、WS upgrade 转发、忙碌判断。能用真包时，验证一次经 `/_wp/orca/` 前缀打开 `web-index.html` 和 ws 连通。

## 范围
- 可以改：`gateway/`、组织配置里 `features.orca` 的网关侧读取、`docs/orca.md`（新增，说明部署和开关）。
- 不要改：`image/`（T-1471 在改；需要镜像配合时在报告里写清）、`desktop/`、`feishu/`。

## 验收标准
- [ ] `node --test gateway/tests/` 里新增测试和受影响的原有测试通过。
- [ ] 无 `wp_sid` 的 WS 到 `/_wp/orca/` 被断开；有会话的转到本人容器；A 的会话不可能连到 B 的容器。
- [ ] 秘密错误或已作废都返回同样的 404，网关状态里查不到明文秘密。
- [ ] 配对链接、秘密不出现在任何日志输出里（测试里断言）。
- [ ] 未开启 Orca 的组织配置下，网关行为与改前一致（现有测试全过）。

## 约束
- 不要 git 提交。沙箱禁网，需要新依赖在报告里列出，不要自己装（优先只用现有 `ws`）。
- 公开仓库：不得出现公司域名、钥匙、内部地址。
- 只写必要的注释，测试测行为。

## 汇报格式
报告写到 `task-paths report <分支名>` 给出的路径，中文：改了哪些文件；怎么验证（命令和结果）；需要协调者处理的事（特别是需要镜像侧配合的点）。
