---
repo: /root/build/notes/zp-gh/wp-src
task: T-1475
branch: T-1475-orca-data-path
---
# T-1475 Orca 接入修复：容器内 orca 命令找不到数据目录

执行规格 docs/specs/2026-11-29-orca.md 照旧有效（目标 1、契约表）。T-1471/1472/1473 已合入 main（5f35e24）。本任务只修演练实测发现的问题，不加新功能。

## 实测现象（杭州演练，镜像 orca-5f35e24eaa）
1. 用户打开 `/_wp/orca/open`，`POST /_wp/orca/pair` 一直 HTTP 503，页面停在「Orca 正在准备，请刷新重试。」。
   - 网关经 `runtime.exec(slug, ['orca','pair','--address',…,'--rotate','--json'])`（gateway/orca.mjs:65）调用。
   - 在容器里以 uid 1001 直接跑 `orca pair --address wss://<域名>/_wp/orca/ --json`，退出码 1，输出：
     `{"ok":false,"error":{"code":"runtime_unavailable","message":"Could not read Orca runtime metadata at /data/.config/orca/orca-runtime.json."}}`
   - 同一命令加 `-e ORCA_USER_DATA_PATH=/data/.orca` 就返回 ok=true；只加 `ORCA_USER_DATA` 无效。
2. 根因：image/bin/orca-supervisor.sh 只在启动 orcad 的子 shell 里 export `ORCA_USER_DATA_PATH`（第 67 行），orcad 的运行时元数据写在 /data/.orca。容器环境里没有这个变量，所以 docker exec 来的 orca 和 wp-orca-provision（第 123-124 行在子 shell 外启动）都去默认目录 /data/.config/orca。
3. 默认机器人没建：/data/.orca-logs/provision.log 只有「开通失败（orca command failed），下次启动重试」，default-bot.json 不存在。开通失败后只在下次容器启动才重试。
4. 网关日志对 /pair 的 503 没留任何记录（gateway/gateway.mjs:45 创建 orca 网关时没传 log）。
5. Mac 接入页（gateway/orca.mjs:136）第二个按钮是「作废旧链接」，只作废；规格是「作废并重新生成」。

## 要求
1. 容器内**所有** `orca` 调用（docker exec 进来的、wp-orca-provision、飞书桥切换脚本等）在不额外传环境变量时都使用和 orcad 同一个数据根。做法自选（镜像级 ENV、`orca` 包装脚本补默认值、网关 exec 传入），但必须：
   - 不带 `-e` 的 `docker exec -u 1001 <容器> orca pair --json` 能成功；
   - `ORCA_USER_DATA` 覆盖数据根时，orcad、provision、exec 三方仍一致；
   - 不破坏 T-1471 已有的锁路径跟随 ORCA_USER_DATA、Orca 环境变量只在开启监督器时导出等约束（若改为镜像级 ENV，说明为什么不违反，或改用包装脚本）。
2. wp-orca-provision 失败后在容器运行期间自动重试（退避，例如 10s 起翻倍、上限 5 分钟，持续重试或设合理上限并写日志），不再只等下次启动。已存在默认机器人时仍跳过创建。
3. 网关配对/Mac 配对/作废失败时写一行日志：用户 slug、动作、CLI 错误 code 或退出状态。不得含配对链接、令牌、秘密路径。
4. Mac 接入页第二个按钮改为「作废并重新生成」：作废旧链接后立即生成新链接并显示；作废成功但生成失败时明确提示「已作废，生成新链接失败，请重试」。保留现有 revoke 接口。
5. 测试沉淀进仓库：
   - image/tests 里的真实 Orca 测试（orca-real.test.py 一类）加用例：监督器起好 orcad 后，用**不带额外环境变量**的进程跑 `orca pair --json`，断言 ok=true；provision 首次失败后会在运行期重试成功（可用假 orca/缩短间隔）。
   - gateway/tests 里补：配对失败写日志且不含秘密；「作废并重新生成」页面行为。
6. 报告写到 docs/tasks/T-1400/T-1475-orca-data-path/report.md：根因、改法、测试命令和结果。

## 验收
- `node --test gateway/tests/orca*.test.mjs` 全过。
- image/tests 下与 Orca、飞书桥默认值、镜像输入相关的测试全过（真实 Orca 测试能跑就跑，跑不了写明原因）。
- `bash -n image/bin/*.sh`、`git diff --check` 通过。
- 不改 organization/ 和与本任务无关的文件。
