# T-1476 projects e2e 固定时钟报告

## 修改内容

- 修改 `tools/browser-tests/projects.e2e.mjs`：fixture 支持传入固定时刻，项目主页完整用例在 UTC 09:02、15:59、16:01、17:20 四个时刻运行，并将浏览器时区固定为 `Asia/Shanghai`。
- 修改 `tools/browser-tests/projects.e2e.mjs`：项目主页标题断言等待元素稳定拥有可见尺寸后再继续，避免异步重渲染期间直接读取 `boundingBox()` 得到 `null`；fixture 的创建和 PATCH 时间也使用固定时刻。
- 修改 `tools/browser-tests/lib/browser.mjs`：`open()` 新增可选 `timezoneId`，未传入时其他浏览器套件行为不变。

## 根因与复现

根因是测试断言时序竞态，不是项目页面的跨日分组逻辑。项目主页通过 `wp_project_id` 直接筛选对话，日期分组只用于侧栏；北京凌晨时段不会把该项目对话过滤掉。失败截图中标题已经存在，失败发生在 `renderHome()` 异步刷新替换节点的瞬间，旧 locator 的 `boundingBox()` 返回 `null`，随后读取 `title.width` 抛错。

复现方式是把 fixture 的 `old` 时间和页面时钟固定，并设置 `timezoneId: 'Asia/Shanghai'`，执行原始断言：

```sh
cd tools/browser-tests
node --test --test-concurrency=1 --test-name-pattern='home titles' projects.e2e.mjs
```

重复运行原始 `boundingBox()` 版本时，09:02Z、15:59Z、16:01Z 可通过，而 17:20Z 在第 3 次运行观察到 `TypeError: Cannot read properties of null (reading 'width')`（失败截图仍显示标题，证明是读取时序问题）。改为等待可见尺寸后，四个固定时刻均通过。

## 验证

- `node --test tools/projects.test.mjs tools/projects-persistence.test.mjs`：27/27 通过。
- `cd tools/browser-tests && node run.mjs projects`：10/10 通过；包含 09:02Z、15:59Z、16:01Z、17:20Z 四次完整主页用例。
- `git diff --check`：通过。

## 需要协调者处理的事

无新增依赖，无 CI 或网关改动。`lib/browser.mjs` 的时区参数为可选项，未使用该参数的其他浏览器套件行为不变。已在本环境补装锁定的现有测试依赖以执行验证；没有修改依赖清单。宿主机或 GitHub Actions 可按上述 `node run.mjs projects` 命令复跑确认。
