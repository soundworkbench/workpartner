# T-1475 Orca 数据根与运行期开通重试报告

日期：2026-11-29。

## 根因

`orcad` 由 `image/bin/orca-supervisor.sh` 在监督器子 shell 中设置了
`ORCA_USER_DATA_PATH`，因此把运行时元数据写到 `ORCA_USER_DATA`（默认
`/data/.orca`）。容器启动后的 `docker exec ... orca` 和监督器外启动的
`wp-orca-provision` 没有继承这个子 shell 的导出，Orca CLI 退回
`/data/.config/orca`，造成配对和默认机器人开通失败。

## 改法

- 新增镜像 PATH 优先使用的 `image/bin/orca` 包装脚本，并让 `/usr/local/bin/orca`
  也指向该包装脚本。它把
  `ORCA_USER_DATA` 映射为 CLI 使用的 `ORCA_USER_DATA_PATH`；没有覆盖时统一使用
  `/data/.orca`，再执行发行包中的 `orca-ide`。因此 `orcad`、provision 和无额外
  环境变量的 `docker exec ... orca` 使用同一数据根；`ORCA_USER_DATA` 覆盖时三者
  一起跟随覆盖路径。监督器原有的锁路径和仅在开启 Orca 时导出运行时环境保持不变。
  包装脚本只为当前 CLI 子进程设置该变量，不把 Orca 环境写入容器启动环境。
- 监督器会从包装脚本解析真实发行包路径，继续向 `orcad` 提供网页版资源根，保持
  `webClientUrl` 生成行为。
- `orca-supervisor.sh` 将 provision 放进独立监督循环：失败后默认 10 秒起按 2 倍
  退避，最多 300 秒，容器停止时回收子进程。`wp-orca-provision` 的日志改为说明
  稍后自动重试，已有默认机器人仍按原逻辑跳过。
- 网关创建 Orca 网关时接入日志函数。配对、Mac 配对和作废状态保存失败只记录
  `user`、`action` 和安全的退出状态/错误码，不记录配对链接、令牌或 CLI 原文。
- Mac 页面第二个按钮改为“作废并重新生成”。它先调用保留的 revoke 接口，再立即
  生成并显示新链接；作废成功而生成失败时显示“已作废，生成新链接失败，请重试”。

## 测试

已运行：

```sh
node --test gateway/tests/orca*.test.mjs
python3 image/tests/orca-supervisor.test.py
python3 image/tests/orca-provision.test.py
python3 image/tests/orca-real.test.py
python3 image/tests/bridge-defaults.test.py
python3 image/tests/image-inputs.test.py
bash -n image/bin/*.sh
git diff --check
```

结果：网关 Orca 测试 12 项通过；监督器测试 6 项通过；桥默认值测试 17 项通过；
镜像输入测试 8 项通过。真实 Orca 包和 Chromium 未提供，`orca-provision.test.py`
的 2 项和 `orca-real.test.py` 中依赖真实包的 4 项按测试设计跳过；其余真实测试通过。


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

## 第 3 轮：修复开通 CLI 的数据根传递

本轮修复 `image/bin/wp-orca-provision` 调用 Orca CLI 时的数据根环境：子进程环境固定设置 `ORCA_USER_DATA_PATH=str(orca_data_root())`。因此 `WP_ORCA_BIN` 指向镜像包装脚本或原始 `orca-ide` 时，CLI 都与 orcad 使用同一个数据根；父进程原有的 `ORCA_USER_DATA` 和 `ORCA_USER_DATA_PATH` 优先级仍由 `orca_data_root()` 统一解析。

新增假 Orca 可执行文件测试，记录子进程收到的 `ORCA_USER_DATA_PATH`，覆盖只设置 `ORCA_USER_DATA` 时传递该目录，以及未设置两个变量时传递 `/data/.orca`。

本轮验收：

```text
python3 image/tests/orca-provision.test.py
test_orca_cli_receives_data_root ... ok
test_remove_device_uses_default_data_root_without_home_config ... ok
test_remove_device_uses_orca_user_data_override ... ok
test_custom_name_and_browser_failure_retries ... skipped (Orca 1.4.281 package and Chromium are unavailable)
test_first_run_idempotence_persona_revocation_and_bridge ... skipped (Orca 1.4.281 package and Chromium are unavailable)
Ran 5 tests in 0.257s
OK (skipped=2)
tests=5 failures=0 errors=0 skipped=2
```

`node --test gateway/tests/orca*.test.mjs` 通过 12 项；`image/tests/orca-supervisor.test.py` 通过 6 项；`image/tests/orca-real.test.py` 在当前环境按既有规则跳过 4 项（没有真包）；`bash -n image/bin/*.sh` 与 `git diff --check` 通过。

## 第 4 轮：真包测试统一数据根环境

本轮只调整 `image/tests/orca-provision.test.py`：真包测试启动 `orcad` 和执行
`bots()` 查询时都设置 `ORCA_USER_DATA_PATH` 为临时数据目录，与
`ORCA_USER_DATA` 和 provision 使用的数据根一致。provision 子进程改用独立的
`provision_env`，移除 `ORCA_USER_DATA_PATH`，保留只传 `ORCA_USER_DATA` 的回归覆盖；
失败重试场景也沿用该环境。persona 文件断言同步读取统一数据根下的 `bots` 目录。

本轮验收：

```text
python3 image/tests/orca-provision.test.py
Ran 5 tests in 0.337s
OK (skipped=2)

node --test gateway/tests/orca*.test.mjs
12 tests passed

python3 image/tests/orca-supervisor.test.py
Ran 6 tests in 21.000s
OK
```

真包测试因 Orca 1.4.281 和 Chromium 不可用按规则跳过 2 项；`bash -n image/bin/*.sh`
与 `git diff --check` 通过。

## 第 5 轮：配对返回值类型校验

本轮修复 `gateway/orca.mjs` 的 `pair()`：JSON 解析成功后先确认返回值是非空普通对象且不是数组。`null`、数字、字符串、数组或空对象现在统一记录 `status=invalid_json` 并返回配对失败，避免访问 `value[key]` 抛出未记录的类型错误；日志不包含 CLI stdout。

新增网关回归测试，模拟 `orca pair` 退出码为 0 且 stdout 为 `null`，断言接口失败、日志包含 `action=pair status=invalid_json` 且不包含 stdout 内容。

本轮验收：

```text
node --test gateway/tests/orca*.test.mjs
13 tests passed

python3 image/tests/orca-provision.test.py
Ran 5 tests in 0.302s
OK (skipped=2)

python3 image/tests/orca-supervisor.test.py
Ran 6 tests in 11.480s
OK

git diff --check
通过
```
