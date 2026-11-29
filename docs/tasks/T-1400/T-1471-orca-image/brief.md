# T-1471 Orca 接入 1/3：每人镜像装 Orca、升消息桥、按开关起 orcad

## 目标
每人镜像里带上 Orca 1.4.281 服务端。组织配置给某人开了 Orca 时，他的容器启动后自动在容器网卡上跑 orcad（端口 6768）；没开的人行为与现在完全一样。

## 背景
完整执行规格在 `/tmp/orca-inputs/spec.md`（先通读，尤其「契约」一节）。请把它原样放进仓库 `docs/specs/2026-11-29-orca.md`，随本任务提交。
相关代码：`image/Dockerfile`、`image/third-party.lock.json`、`image/bin/start.sh`、`tools/download-inputs.py`、`organization/`（解析组织配置的 `resolve.mjs`）、`org/default/`、`image/tests/image-inputs.test.py`。
离线安装包（沙箱禁网，用它们算校验和、跑测试）：
- `/tmp/orca-inputs/orca-server-linux-x64.tar.gz`：Orca 1.4.281，发布地址 `https://github.com/stablyai/orca/releases/download/v1.4.281/orca-server-linux-x64.tar.gz`，sha256 5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620，71915437 字节。
- `/tmp/orca-inputs/cc-connect-v2.4.0-linux-amd64`：发布地址 `https://github.com/soundworkbench/cc-connect/releases/download/v2.4.0/cc-connect-v2.4.0-linux-amd64`，sha256 16c7e4073fd91773a1744f7ae2ae8a4bb3dae51b9ab1cd4cce54a2ce087948d9。
已解开的同版本包可读：`/root/build/notes/orca-1128/orca-server/orca-server-1.4.281-linux-x64/`（`orcad`、`orcad/out/cli/index.js`、`out/web/`、`VERSION`）。运维试点的做法在 `/root/build/notes/orca-1128/opsbox3/` 及上级目录，只读参考，别照搬里面的地址和钥匙。

## 要做的事
1. `third-party.lock.json` 加 Orca 服务端包条目（解到 `/opt/orca`，格式按现有 tar 条目），cc-connect 升到 2.4.0。
2. Dockerfile 装好，`orca` 命令在 PATH 上，容器用户（uid 1001，HOME=/data）可运行。
3. 组织配置加 `features.orca`（结构见规格「契约」），默认 `enabled:false`；组织配置校验/解析接上，未配置等于关闭。
4. `start.sh`：`WP_ORCA=1` 时后台起 orcad（serve，绑定容器网卡地址，端口 `$WP_ORCA_PORT` 默认 6768，pairing address 用 `$WP_ORCA_ADDRESS`），掉了自动拉起（有退避），日志写 `/data/.orca-logs/`。起前清理已死进程留下的旧锁（按 pid 校验，不盲删）。`WP_ORCA` 未设时完全不碰 Orca。请用真包确认 1.4.281 的 serve 参数名、锁文件位置，以及 `/_wp/orca/` 子路径前缀下网页和 ws 的行为，写进报告，网关任务要用。
5. 补测试：镜像输入条目和校验和、组织配置开关解析、start.sh 开/关两种行为。可以用真包在沙箱里起 orcad，看端口和 `orca pair --json` 返回的字段名；不要打印配对链接内容。

## 范围
- 可以改：`image/`、`organization/` 里组织配置解析相关部分、`org/default/`、`tools/download-inputs.py`（确需时）、`docs/specs/2026-11-29-orca.md`、相关测试。
- 不要改：`gateway/`（T-1472 在改）、`desktop/`、`feishu/`。需要改时在报告里说明。

## 验收标准
- [ ] `python3 -I image/tests/image-inputs.test.py` 及新增测试通过，`image/tests/` 里受影响的原有测试通过。
- [ ] 开关关闭时 start.sh 不起 orcad、不建 Orca 目录。
- [ ] 开关打开时（沙箱用真包实测）orcad 起来，`orca pair --address wss://example.invalid/_wp/orca/ --json` 返回含 `webClientUrl`、`pairingUrl` 字段的 JSON；杀掉 orcad 后会被拉起。
- [ ] 报告写清：serve 实际参数、监听地址、锁文件、子路径前缀行为、orcad 空闲内存占用。

## 约束
- 不要 git 提交。沙箱禁网，需要新依赖在报告里列出，不要自己装。
- 公开仓库：不得出现公司域名、钥匙、内部地址；示例地址用 example.invalid。
- 不在日志或报告里输出配对链接、配对码、设备票。
- 只写必要的注释，测试测行为。

## 汇报格式
报告写到 `task-paths report <分支名>` 给出的路径，中文：改了哪些文件；怎么验证（命令和结果）；需要协调者处理的事。
