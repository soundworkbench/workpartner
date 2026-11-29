# T-1473 Orca 默认机器人与飞书桥报告

日期：2026-11-29。完成代码与本地验收；没有 git 提交，没有修改 `gateway/` 或 `org/`。

## 改动文件

| 文件 | 改动 |
| --- | --- |
| `image/bin/wp-orca-provision` | 新增可执行开通程序（0755）。网页本人身份创建 Claude 机器人及人设，原子保存记录，清理临时浏览器和配对设备，失败日志与重试。 |
| `image/bin/orca-supervisor.sh` | 后台启动开通程序，传实际本地监听地址；开通失败不退出监督器。 |
| `image/bin/start.sh` | 退出时回收开通任务。 |
| `image/bin/wp-bridge-defaults.py` | 镜像侧校验可选配置；满足三个条件才原子迁移 `type="orca"` 与 `bot_id`。关闭路径保留原算法。 |
| `image/tests/orca-provision.test.py` | 新增真包验收；无包可跳过，实际验收 skipped=0。 |
| `image/tests/bridge-defaults.test.py` | 开关、未就绪、类型错误、重复刷新、关闭字节一致性测试。 |
| `image/tests/orca-supervisor.test.py` | 关闭不调用开通，开通失败不影响守护/重启。 |
| `docs/specs/2026-11-29-orca.md` | 补实际方案、撤销、桥更新、验收入口；纠正服务端与网页版分别取包的描述。 |

Dockerfile 现有 COPY 会复制新程序，文件已有可执行位。没有增加 npm/pip 依赖，也没有改 Orca 包或数据库。

## 选择方案与原因

选 **b：Chromium 无界面使用 Orca 网页端**，Python 标准库通过本机 CDP 操作页面。先检查 Orca v1.4.281 的 pairing、bots caller gate 和 CLI websocket transport：`bots.create` 要求已配对的非代理本人身份，CLI 带 `caller.orca-cli.v1`。发版包把配对/E2EE 实现内联进 bundle，没有导出可直接复用的本人客户端 transport。方案 a 需要维护配对票交换、Curve25519 握手和加密帧协议；没有采用修改 bundle 或去掉 CLI 门禁标记的方式。原生网页端已有完整实现，真包操作成功，因此选择 b。

开通不经过网关，使用监督器传入的容器网卡；不使用外部 `WP_ORCA_ADDRESS`。临时 profile 固定英文，显式选择 Claude，Identity 写入「飞书消息的回复只写在最终消息里，不要调用 orchestration reply（会报 terminal_not_found）」，由 Orca 正常生成 SOUL.md。

幂等先核对保存的 id 与真实 bot list，组织改名不重复创建或重写时间；标记丢失/指向不存在的 id 时可恢复同名机器人。独占锁防并发。记录含 id、名称、Unix 秒创建时间，0600 原子替换。总时限 240 秒，SIGTERM/异常执行清理。

设备撤销依据 1.4.281 的 `device-registry-store.ts`、`device-registry-disk-merge.ts`：磁盘删除是受支持的管理员撤销方式，认证会采纳删除。网页配对会生成 `forkedFrom` 派生设备，只删除原票的设备不足以撤销。实现只原子删除本次设备及其子设备，保留其他设备，保存仅含设备 id 的恢复记录供中断后清理。浏览器 profile 用完删除。配对链接、配对码、设备票不写日志或报告。

桥字段核对自 [cc-connect v2.4.0 agent/orca/agent.go](https://github.com/soundworkbench/cc-connect/blob/v2.4.0/agent/orca/agent.go)：`type="orca"`、`options.bot_id`；默认 HOME/CLI 发现机制适用于镜像。开通后更新配置，有变化时调用现有 `wp-feishu-bot.py restart`，测试读取 FIFO 确认收到 restart，重复执行不重复通知。

## 验证

### 真包下载和摘要校验

实际复用分支下载逻辑，下载服务端和同版网页版 renderer。成功路径使用真实 RPC 和 Chromium。

```sh
timeout 240 python3 - <<'PY'
import runpy, json
from pathlib import Path
m = runpy.run_path('tools/download-inputs.py')
root = Path('/data/tmp/t1473-inputs')
for entry in json.loads(Path('image/third-party.lock.json').read_text())['artifacts']:
    if entry['destination'] in ('orca', 'orca-web'):
        m['download'](entry, root)
        print(entry['destination'], entry['version'], entry['sha256'], 'verified', flush=True)
PY
```

```text
orca 1.4.281 5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620 verified
orca-web 1.4.281 5155625ba9320909b43092e764c5e0b7fd6d2f175b55d1b458590e5bd116742d verified
```

### 新增真包测试（skipped=0）

```sh
timeout 240 env ORCA_REAL_BIN=/data/tmp/t1473-inputs/orca/bin/orca-ide python3 image/tests/orca-provision.test.py
```

```text
test_custom_name_and_browser_failure_retries (__main__.OrcaProvisionTest.test_custom_name_and_browser_failure_retries) ... ok
test_first_run_idempotence_persona_revocation_and_bridge (__main__.OrcaProvisionTest.test_first_run_idempotence_persona_revocation_and_bridge) ... first=1 second=1 renamed-config=1 agent=claude devices=0 peak_pss_mib=460.0
ok

----------------------------------------------------------------------
Ran 2 tests in 24.874s

OK
tests=2 failures=0 errors=0 skipped=0

```

断言包括：干净 HOME 首次/再次均 1 个、Claude、缺省/自定义名称、真实 SOUL.md 规则、id 与创建时间及 0600 权限、组织改名幂等、标记丢失/失效 id 恢复、原设备及派生设备撤销、桥配置与 FIFO 重载、浏览器缺失失败后重试、SIGTERM 清理后重试、orcad 始终可继续使用。

内存断言为开通进程树 PSS < 1 GiB，避免 Chromium 共享页重复计入 RSS；最终实测峰值如上。包含临时浏览器与开通 CLI，不含常驻 orcad；不是 1 GiB cgroup 压测。网页确认创建后先退出浏览器，再启动 CLI 验收，降低重叠内存。

### 受影响回归

```sh
for test in bridge-defaults feishu-bot feishu-supervisor orca-supervisor bridge-model subagent-bridges image-inputs; do
  timeout 180 python3 "image/tests/$test.test.py" || exit
done
```

各项最终真实输出（文件名作分隔）：

```text
bridge-defaults
.................
----------------------------------------------------------------------
Ran 17 tests in 0.611s

OK
feishu-bot
..............
----------------------------------------------------------------------
Ran 14 tests in 26.900s

OK
feishu-supervisor
...................
----------------------------------------------------------------------
Ran 19 tests in 65.179s

OK
orca-supervisor
...
----------------------------------------------------------------------
Ran 3 tests in 5.335s

OK
bridge-model
...
----------------------------------------------------------------------
Ran 3 tests in 0.717s

OK
subagent-bridges
..........
----------------------------------------------------------------------
Ran 10 tests in 33.347s

OK
image-inputs
.......
----------------------------------------------------------------------
Ran 7 tests in 0.080s

OK

```

飞书守护测试最初 60 秒外层上限不足，最终使用 180 秒上限完成，19 项全通过（65.179 秒）。

现有 Orca 真包测试：

```sh
timeout 240 env ORCA_REAL_BIN=/data/tmp/t1473-inputs/orca/bin/orca-ide python3 image/tests/orca-real.test.py
```

```text
...
----------------------------------------------------------------------
Ran 3 tests in 142.956s

OK
orcad idle RSS after 120s: 426084 KiB

```

以上最终共 **78 项通过，0 失败，0 跳过**。Python 编译检查、`bash -n image/bin/start.sh image/bin/orca-supervisor.sh`、`git diff --check` 也通过。

### 关闭路径与修改前逐字节对照

本地仅有 master 任务基线 `34a25f9`，无 main 引用；用 HEAD 未修改版本作为字节对照，未声称执行另一个 main checkout。普通模板、CRLF、附加注释三种输入：

```sh
timeout 15 python3 - <<'PY'
import os, runpy, subprocess, tempfile
from pathlib import Path
from unittest.mock import patch
script = Path('image/bin/wp-bridge-defaults.py').resolve()
old = {'__file__': str(script), '__name__': 'baseline'}
source = subprocess.run(['git', 'show', 'HEAD:image/bin/wp-bridge-defaults.py'],
                        capture_output=True, check=True, text=True, timeout=10).stdout
exec(compile(source, str(script), 'exec'), old)
new = runpy.run_path(str(script))
import json
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    (root / 'organization.json').write_text(json.dumps({'features': {'orca': {'feishuBridge': False}}}))
    env = dict(WP_ORCA='1', WORKPARTNER_ORG_DIR=directory, ORCA_USER_DATA=directory,
               PARTNER_BRIDGE_MODEL='fixture-claude', PARTNER_DEFAULT_EFFORT='high',
               WORKPARTNER_MODEL_CONFIG='{}')
    template = Path('image/home/cc-connect-feishu.toml').read_bytes()
    cases = [template, template.replace(b'\n', b'\r\n'), b'# preserve comment\n' + template]
    for index, data in enumerate(cases):
        before, after = root / 'before.toml', root / 'after.toml'
        before.write_bytes(data); after.write_bytes(data)
        with patch.dict(os.environ, env):
            old['refresh'](before)
            new['refresh'](after)
        assert before.read_bytes() == after.read_bytes()
    print('baseline=HEAD disabled_bridge_byte_comparisons=3 differences=0')
PY
```

```text
baseline=HEAD disabled_bridge_byte_comparisons=3 differences=0
```

## 协调者处理

- 与 T-1472 协调可选 `features.orca.defaultBot`、`features.orca.feishuBridge` 配置，保留监督器的本地地址传递与后台开通调用；本任务未改 gateway/org。
- 演练组织启用 WP_ORCA 和飞书桥后，用真实飞书账号发一条消息，在 Orca 默认机器人的会话中确认消息及最终回复。本地已验证 adapter 配置与重载，未使用外部飞书凭据发送消息。
- 部署、发布镜像、git 提交由协调者处理。Orca 升级须重跑真包测试，当前网页控件、注册表格式及配对行为绑定 1.4.281。

## 第 2 轮：合并冲突处理

本轮只处理与 `origin/main` 合并产生的冲突，没有新增产品逻辑。各文件取舍如下：

| 冲突文件 | 处理 |
| --- | --- |
| `docs/specs/2026-11-29-orca.md` | 保留 main 的 T-1471 版本描述，再追加本分支的 T-1473 实际实现段落。 |
| `docs/tasks/T-1400/T-1471-orca-image/report.md` | 完整采用 main 的报告，保留 T-1471 第 5 轮关于 `ORCA_USER_DATA`、进程树、环境隔离、Playwright Chromium 和 manifest 摘要校验的结论。 |
| `image/bin/orca-supervisor.sh` | 采用 main 的数据根、`ORCA_USER_DATA_PATH`、锁校验、进程组终止和监督器内 Orca 环境变量；补回本分支的 `WP_ORCA_LOCAL_HOST` 以及后台 `wp-orca-provision` 调用。 |
| `image/bin/start.sh` | 保留 main 入口，补回开通任务 PID 的初始化、等待和退出回收。 |
| `image/tests/image-inputs.test.py` | 完整采用 main，保留 manifestSha256 与输入校验测试。 |
| `image/tests/orca-real.test.py` | 完整采用 main，保留真实进程树、锁路径和 Playwright Chromium 查找测试。无真包时按测试自身规则跳过。 |
| `image/tests/orca-supervisor.test.py` | 保留 main 的环境隔离、进程树、EPERM 和锁路径断言，补回默认机器人开通程序未启用/启用的断言。 |
| `image/third-party.lock.json` | 直接采用 main，保留 Orca 服务端和网页包的 `manifestSha256`。 |
| `tools/download-inputs.py` | 直接采用 main，保留 manifest 整体摘要复验。 |

同时清除了 main 已移除的 Dockerfile 全局 Orca 环境变量，确保它们只在监督器子进程中导出。

验证命令与结果：

```text
bash -n image/bin/orca-supervisor.sh image/bin/start.sh
python3 -m py_compile image/tests/orca-supervisor.test.py image/tests/orca-real.test.py image/tests/image-inputs.test.py image/tests/orca-provision.test.py   OK
python3 image/tests/orca-supervisor.test.py                                                                              Ran 4, OK
python3 image/tests/orca-real.test.py                                                                                     Ran 5, OK (4 skipped: no real package)
python3 image/tests/orca-provision.test.py                                                                                2 skipped: no real package and Chromium
python3 image/tests/bridge-defaults.test.py                                                                               Ran 17, OK
python3 image/tests/image-inputs.test.py                                                                                  Ran 8, OK
node --test gateway/tests/orca.test.mjs                                                                                   pass
```

按要求运行完整 `node --test gateway/tests/orca*.test.mjs` 时，`orca.test.mjs` 通过；`orca-e2e.test.mjs` 使用本地 1.4.281 包直接启动 orcad，未复用镜像监督器的完整启动环境，orcad 报 `bundled runtime returned invalid readiness identity` 并以状态 78 退出。该测试文件不在本轮冲突列表内，本轮未改动其测试逻辑。

最后分别用 `rg -n '^<<<<<<<|^=======|^>>>>>>>' --glob '!node_modules/**' .` 检查三种标记，确认仓库无行首冲突标记；`git diff --check` 通过。

## 第 2 轮：临时设备撤销的数据根

本轮修复 `image/bin/wp-orca-provision` 的 `remove_device`：注册表现在读取 Orca 数据根下的 `orca-devices.json`，数据根按 `ORCA_USER_DATA`、`ORCA_USER_DATA_PATH`、`/data/.orca` 的顺序解析，与 `image/bin/orca` 包装保持一致，不再从 `HOME` 推导路径。桥状态读取和 Orca 监督器也采用同样的回退顺序；镜像内已无生产代码写死 `.config/orca` 或从 `HOME` 推导 Orca 路径。真包测试中的设备注册表断言同步改为数据根路径。

新增 `image/tests/orca-provision.test.py` 路径单测，覆盖默认数据根（HOME 下没有 Orca 配置目录）、`ORCA_USER_DATA` 覆盖及注册表只保留其他设备的行为。

本轮验收：

```text
python3 image/tests/orca-provision.test.py
Ran 4 tests in 0.219s
OK (skipped=2)
```

受影响回归也已完成：`node --test gateway/tests/orca*.test.mjs` 为 12 项通过；`image/tests/orca-supervisor.test.py` 为 6 项通过；`image/tests/bridge-defaults.test.py` 为 17 项通过；`image/tests/image-inputs.test.py` 为 8 项通过。`image/tests/orca-real.test.py` 在当前环境按既有规则 4 项跳过（没有真包）。`bash -n image/bin/*.sh` 与 `git diff --check` 通过。
