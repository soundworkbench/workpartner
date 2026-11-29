# T-1473 Orca 接入 3/3：首次启动自动建默认机器人，飞书桥可切 Orca

## 目标
开了 Orca 的用户第一次打开 Orca 时，机器人列表里已经有一个默认机器人；组织配置打开飞书桥开关后，飞书消息走这个 Orca 机器人，飞书和 Orca 里是同一段对话。

## 背景
本分支基于 T-1471（镜像装 Orca，已在本分支里）：容器在 `WP_ORCA=1` 时由 `image/bin/orca-supervisor.sh` 起 orcad，网页版在 `/opt/orca/out/web`。完整执行规格在 `docs/specs/2026-11-29-orca.md`，先通读「关键事实」「契约」。环境能联网、能监听端口、有 Chromium，测试必须用真包真跑。
网关（`gateway/`）由另一个并行任务 T-1472 负责，本任务**不得改 `gateway/` 和 `org/`**。

难点：Orca 的 `bots.create` 只允许「本人客户端」（已配对、非代理身份）调用，容器里的 `orca` 命令行算代理身份会被拒，`orca bot create --offer` 只出卡片；`~/.orca/bots/<名字>/bot.json` 由 Orca 从数据库生成，手改会被覆盖。所以不能靠写文件或命令行建。
可选做法（按顺序评估，选能稳定工作的）：
a) 小 Node 开通程序（用 Orca 包自带的 node 运行，不新增依赖）：`orca pair --rotate --json` 取一次性配对，按 Orca 协议（配对票交换 + Curve25519 端到端加密 + 不带 `caller.orca-cli.v1` 代理标识）连 orcad，调 `bots.create`，完成后撤销这个临时设备。协议看 `https://github.com/stablyai/orca` 的 `v1.4.281` 标签源码：`src/shared/remote-runtime/pairing/`、`src/main/runtime/rpc/methods/` 下 `bots-*`（`bots-caller-gates.ts` 等）、`src/main/runtime/rpc/callers/`、`src/cli/runtime/connection/websocket-transport.ts`。
b) 用 Chromium 无界面打开本机 orcad 网页版（`webClientUrl`），完成配对并点「新建机器人」。内存限 1G 内，用完退出。

机器人参数：名称取组织配置 `features.orca.defaultBot.name`（缺省「工作伙伴」），智能体 Claude Code；人设（SOUL.md 或 Orca 对应字段）写入：飞书消息的回复只写在最终消息里，不要调用 `orchestration reply`（会报 terminal_not_found）。
组织配置读取：镜像内嵌组织配置，`image/bin/wp-bridge-defaults.py` 的 `organization()` 就是读法，照它读 `features.orca.defaultBot`、`features.orca.feishuBridge`（两者可缺省；类型不对时报中文错误并按关闭处理，校验写在镜像侧 Python 里，不改 `gateway/organization/`）。
飞书桥：`image/bin/wp-bridge-defaults.py` 约 194-199 行强制 `type=claudecode`，由 `start.sh` 和 `image/bin/wp-feishu-bot.py` 调用。当 `WP_ORCA=1`、`features.orca.feishuBridge=true` 且 `/data/.orca/default-bot.json` 存在时，改成 cc-connect 2.4.0 的 orca 代理配置（`type = "orca"`、`bot_id` 等；字段以 `https://github.com/soundworkbench/cc-connect` 的 `v2.4.0` 标签 `agent/orca/agent.go` 为准）；否则保持原样（逐字节一致）。开通程序建好机器人后要让飞书桥生效（重新生成桥配置并按现有方式让桥重载，看 `wp-feishu-bot.py` 现有做法）。

## 要做的事
1. 实现开通程序 `image/bin/wp-orca-provision`（做法 a 优先，a 不可行再用 b，报告写清选择理由），在 orcad 就绪后由 start.sh/监督器后台调用：已存在 `/data/.orca/default-bot.json` 且该 bot 仍在 `orca bot list --json` 里则跳过；失败只写日志 `/data/.orca-logs/provision.log`，下次启动重试，不影响 orcad。
2. 建成后写 `/data/.orca/default-bot.json`（bot id、名称、创建时间），撤销临时设备。
3. 飞书桥按上面的条件切 orca 代理。
4. 测试（放 `image/tests/`）：下载 Orca 1.4.281 服务端包 `https://github.com/stablyai/orca/releases/download/v1.4.281/orca-server-linux-x64.tar.gz`（sha256 5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620）——也可以用本分支 `tools/download-inputs.py` 的下载逻辑——用临时 HOME 起 orcad，跑开通程序，断言 `orca bot list --json` 有默认机器人、再次运行不重复建、临时设备已撤销；桥配置开/关两种结果（关时与改前逐字节一致）。缺包时可跳过，但报告里必须贴真包下 skipped=0 的输出。

## 范围
- 可以改：`image/`、相关测试、`docs/specs/2026-11-29-orca.md`（补实际做法）。
- 不要改：`gateway/`、`org/`。

## 验收标准
- [ ] 新增测试通过，`image/tests/bridge-defaults.test.py`、`feishu-bot.test.py` 等受影响测试通过（与 main 对照不新增失败）。
- [ ] 干净 HOME 下首次运行建出 1 个默认机器人，再运行仍是 1 个。
- [ ] 不开飞书桥开关时桥配置与改前逐字节一致。
- [ ] 日志和报告里不出现配对链接、配对码、设备票。

## 约束
- 不要 git 提交。不新增 npm/pip 依赖（Orca 包自带的 node 和其 node_modules 可用）。
- 公开仓库：不得出现公司域名、钥匙、内部地址。
- 所有命令非交互、带超时；后台服务输出写文件，用短轮询读文件，不要反复读空的交互会话；某步卡住超过 5 分钟就换做法。
- 只写必要的注释，测试测行为。

## 汇报格式
报告写到 `docs/tasks/T-1400/T-1473-orca-default-bot/report.md`，中文：改了哪些文件；选了哪个做法及原因；怎么验证（贴命令和真实输出）；需要协调者处理的事。
