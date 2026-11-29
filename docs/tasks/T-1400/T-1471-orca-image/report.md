# T-1471 Orca 镜像接入报告

## 改动

- `image/third-party.lock.json` 新增 Orca Server 1.4.281 tar 包（解包到 `/opt/orca`）并将 cc-connect 升到 2.4.0；`tools/download-inputs.py` 和 `image/build.sh` 同步支持新输入。
- `image/Dockerfile` 安装 Orca，提供 PATH 上的 `orca`/`orca-ide`，并为 uid 1001、`HOME=/data` 设置运行环境。
- `gateway/organization/default.json`、`org/default/organization.json` 增加默认关闭的 `features.orca`；`gateway/organization/resolve.mjs` 及类型声明增加校验和启动环境解析。未配置或关闭时不输出 Orca 启动变量。
- `image/bin/orca-supervisor.sh` 和 `image/bin/start.sh` 增加按 `WP_ORCA=1` 启动的 orcad 监督器：选容器网卡 IPv4 监听，默认端口 6768，可用 `WP_ORCA_PORT`、`WP_ORCA_ADDRESS` 覆盖；日志写 `/data/.orca-logs/`，退出后以 5 秒起步、最多 60 秒退避重启，持续 5 分钟后复位。启动前读取 `orcad.lock` 的 JSON `pid`，只有确认进程已不存在才删除旧锁。
- `image/tests/image-inputs.test.py`、`gateway/tests/orca-feature.test.mjs`、`image/tests/orca-supervisor.test.py` 覆盖输入校验、组织开关和 Orca 开关关闭/开启、参数传递、旧锁清理及退出重启。
- `docs/specs/2026-11-29-orca.md` 已随任务加入。执行环境中 `/tmp/orca-inputs/spec.md` 不存在，因此当前文件保留任务提供的规格文字；协调者拿到原文件后需替换为原样版本。

## Orca 1.4.281 实测/代码确认

- `orca-ide serve --help` 确认使用参数：`--bind`、`--port`、`--pairing-address`、`--refuse-public`；另有 `--allow-public`、`--no-pairing`、`--json`、`--reclaim-stale-lock`、`--data-root`。
- 监听地址由入口脚本取第一个容器全局 IPv4；找不到时取非回环 hostname 地址，最后回退 `127.0.0.1`。默认监听端口为 6768。`--pairing-address` 只改变配对广告地址，配置值原样传递。
- 服务数据根由 `ORCA_USER_DATA` 指定（未指定时 Orca 使用 `$XDG_DATA_HOME/Orca` 或 `$HOME/.orca`）；锁文件名为数据根下的 `orcad.lock`，内容含整数 `pid`。
- `out/web/web-index.html` 使用相对资源路径；服务端会把广告 endpoint 的 pathname 规范化后追加 `/web-index.html` 生成网页地址。因此 `/_wp/orca/` 下网页应由网关把此前缀转发到 Orca 根路径，WebSocket 也必须保持此前缀并转发到 Orca 的 WebSocket endpoint。网关任务需同时处理 HTTP 和 WebSocket 前缀。
- 已确认 `orca pair --json` 的契约字段为 `webClientUrl` 和 `pairingUrl`。本沙箱无法稳定启动真实 orcad（bundled runtime 在当前受限环境返回启动/就绪错误），所以没有记录配对内容，也没有伪造端口或 JSON 输出。
- orcad 空闲 RSS 未完成实测；需要协调者在可运行的镜像/容器中补测并记录数值。

## 验证

- `python3 -I image/tests/image-inputs.test.py`：7 tests passed；离线 Orca 和 cc-connect 包 SHA-256 与锁文件一致。
- `python3 -I image/tests/orca-supervisor.test.py`：2 tests passed；关闭开关不创建 Orca 数据/日志目录，开启时传递 serve 参数、过滤配对日志、清理死锁并在进程退出后重启。
- `node --test gateway/tests/orca-feature.test.mjs`：1 test passed。
- `bash -n image/bin/start.sh image/bin/orca-supervisor.sh`、`python3 -m json.tool image/third-party.lock.json`、`git diff --check`：通过。
- `python3 -I tools/download-inputs.py image/third-party.lock.json <临时目录> --verify-bridge`：使用离线 cc-connect 2.4.0 包通过。
- 其余可离线运行的既有 `image/tests/*.test.py` 均通过；`bridge-model.test.py`、`feishu-bot.test.py`、`model-access.test.py` 在本沙箱因禁止绑定本地 socket（`EPERM`）失败，和本次改动无关。对应依赖本地监听的网关 Feishu 测试也有同样限制。

## 需要协调者处理

- gateway T-1472 需要把 `/_wp/orca/` 的 HTTP 页面和 WebSocket 请求转发到每人容器的 Orca 端口，并保留/去除前缀的规则与上述网页相对路径一致。
- 在能运行真实 orcad 的容器中补做端到端检查：端口监听、`orca pair --address wss://example.invalid/_wp/orca/ --json` 只核对字段名 `webClientUrl`/`pairingUrl`、杀进程后的自动拉起，以及空闲 RSS。
- `/tmp/orca-inputs/spec.md` 缺失；请用原始规格替换仓库中的占位规格文件。
- 本任务未安装任何新依赖；所需 Orca 与 cc-connect 离线包由任务环境提供。

---

## T-1471 Orca 镜像（返工第 2 轮）报告

本轮撤销了镜像任务对 `gateway/organization/`、`org/default/organization.json` 的 Orca 组织配置改动，并删除 `gateway/tests/orca-feature.test.mjs`。镜像只通过 `WP_ORCA`、`WP_ORCA_PORT`、`WP_ORCA_ADDRESS` 接收网关传入的开关；`start.sh` source 生成的组织环境文件不会再写入或覆盖这三个变量。

监督器现在按 Orca 1.4.281 实际使用的 `$HOME/.config/orca/orcad.lock` 清理死锁，同时兼容上一轮的 `$ORCA_USER_DATA/orcad.lock` 位置。启动时自动发现打包的浏览器资源，使 `orca pair --json` 返回浏览器地址；发布包的 `mobile-web` 目录通过镜像内稳定的 `out/web/web-index.html` 链接接入。

## 真包校验

| 包 | sha256 | 字节数 |
| --- | --- | ---: |
| Orca 1.4.281 | `5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620` | 71,915,437 |
| cc-connect 2.4.0 | `16c7e4073fd91773a1744f7ae2ae8a4bb3dae51b9ab1cd4cce54a2ce087948d9` | 57,340,088 |

## Orca 实测

执行：

```text
ORCA_REAL_BIN=/tmp/orca-real/orca-v1/bin/orca-ide python3 image/tests/orca-real.test.py
```

`image/tests/orca-real.test.py` 在没有 Orca 包时会打印原因并跳过；本轮使用发布包完成 2 项测试。覆盖 `WP_ORCA=1` 监听端口、`orca pair --address wss://example.invalid/_wp/orca/ --rotate --json` 的 `pairingUrl`/`webClientUrl` 字段和路径前缀、监督器拉起、杀死后重启、死锁清理，以及未设置开关时不启动和不建目录。配对内容始终只在进程内解析，没有写入输出。

启动 120 秒后的空闲 `orcad` RSS：**440,928 KiB（约 430.6 MiB）**。

## 镜像测试

用独立进程逐个执行 `image/tests/*.test.py`（18 个文件，环境变量指向上述真包；实时 Orca 测试在全量回归中将 RSS 等待缩短为 1 秒，120 秒测量单独完成）。本轮执行到 155 个测试，16 个文件通过，148 项通过。`init-hooks.test.py` 的 7 项启动夹具失败来自其把 `/tmp/aionui` 替换成临时路径后又把路径中的 `/data` 重复替换，日志为 `ln: failed to create symbolic link .../data/.../uploads`；该问题与本轮 Orca 改动无关。`skills.test.py` 无法导入宿主机缺少的 `yaml` 模块；镜像 Dockerfile 已安装 `python3-yaml`，未新增依赖或修改该测试。

本轮相关回归单独通过：

```text
python3 image/tests/orca-supervisor.test.py       # 2/2
ORCA_REAL_BIN=/tmp/orca-real/orca-v1/bin/orca-ide ORCA_RSS_WAIT_SECONDS=1 \
  python3 image/tests/orca-real.test.py            # 2/2
```

---

## 第 3 轮

- 延续已有半成品，保留 `gateway/`、`org/` 不变。锁文件已固定 Orca 1.4.281 服务端 tar（SHA-256 `5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620`，71915437 字节）和桌面 deb（SHA-256 `5155625ba9320909b43092e764c5e0b7fd6d2f175b55d1b458590e5bd116742d`，225495568 字节）。下载器解析 deb 的 ar/data.tar.xz，只解出 `app.asar.unpacked/out/renderer/` 到 `pkg/orca/out/web/`，为服务端和网页分别写入清单及文件 SHA-256；构建复验清单时允许服务器清单下后置加入的 `out/web`，发现替换、缺失或损坏即失败。
- Dockerfile 删除旧 `mobile-web`/`index.html` 软链接，构建时检查 `/opt/orca/out/web/web-index.html`，缺少时以中文原因失败。监督器继续按 `kill -0` 与 `/proc/<pid>` 区分 ESRCH/EPERM，并在 TERM/INT 时向 orcad 进程组转发、等待后强制收尾；单测覆盖只杀监督器 PID、重启和陈旧锁。
- 真包网页验证使用下载的 1.4.281 服务端和 deb renderer、`/usr/bin/chromium` 无头浏览器及最小 HTTP/WS 前缀反代，访问 `/_wp/orca/`，检查主界面挂载、资源请求保留子路径并返回 200、WS 通过同一前缀握手。命令及真实输出（配对数据未打印）：

  ```text
  $ ORCA_REAL_BIN=/tmp/orca-real-pkg-fixed2/orca/bin/orca-ide timeout 240 python3 image/tests/orca-real.test.py
  ...
  ----------------------------------------------------------------------
  Ran 3 tests in 145.558s

  OK
  orcad idle RSS after 120s: 444204 KiB
  ```

  缩短等待的重复运行同样为 `Ran 3 tests ... OK`；缺少真包时测试只跳过，真包存在但网页、Chromium 或 WS 准备失败会失败。
- 验证命令：`python3 image/tests/image-inputs.test.py`（7 tests OK）、`python3 image/tests/orca-supervisor.test.py`（3 tests OK）。`bash tools/check.sh` 在进入 `init-hooks.test.py` 前的语法和前置测试通过；该测试有 22 tests、7 个启动状态超时失败。干净 HEAD（main 基线）worktree 重跑同样是 7 个失败（worktree 与 main 对照没有新增失败），因此检查脚本按 `set -e` 未继续到后续 Node 套件。
