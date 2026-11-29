# T-1476 工作伙伴浏览器测试 projects 用例跨时段必挂：固定时钟/时区或修页面跨日逻辑

## 目标
`tools/browser-tests/projects.e2e.mjs` 的用例 `home titles, files, native archive and scheduled task actions, draft on failure` 在一天中任意时刻（尤其 UTC 16:00–24:00，即北京 0–8 点）都稳定通过，不再因为跑测时间不同而红。

## 背景
- 失败点：`projects.e2e.mjs` 约第 220 行 `page.locator('.wp-project-home .wp-project-conversation-link').boundingBox()` 返回 null（项目主页里那条「项目中的完整标题」对话没渲染出来或被隐藏），随后 `title.width` 报错。
- 对照：同一作业 11-29 09:02 UTC 通过，17:20 UTC 原样重跑失败，Chrome 版本相同，代码没变。判断与跑测时刻有关。
- 测试数据见同文件 `backend()`：对话的 `updated_at` / `created_at` 用 `Date.now() - 3 * 86400000`。浏览器上下文在 `tools/browser-tests/lib/browser.mjs:54` 只设了 `locale: 'zh-CN'`，没设 `timezoneId`，所以浏览器时区跟随运行机器（GitHub Actions 是 UTC）。
- 怀疑点（需你核实，不要直接认定）：项目主页/侧栏的对话分组或过滤逻辑（`wp-projects-logic.js` 一类前端脚本，用 `grep -rn "wp-project-home\|wp-project-conversation-link" --include=*.js --include=*.mjs . | grep -v node_modules | grep -v .worktrees` 找）按「本地日 / 北京日」计算天数边界，或写死了 Asia/Shanghai 换算；也可能是测试的 fixture 时间戳在某些时刻落到另一个分组。

## 要做的事
1. 先复现：用固定时钟和时区把失败稳定复现出来。例如在该用例里用 Playwright `page.clock.setFixedTime` / `page.clock.install`（或 `browser.newContext({ timezoneId })`）把时间分别固定到 `2026-11-29T09:02:00Z` 和 `2026-11-29T17:20:00Z`，确认后者失败、前者通过。说明里写清复现结果。
2. 定位根因：是页面逻辑跨日计算有 bug（用户在北京 0–8 点也会看到同样问题），还是只是测试数据/断言依赖了运行时刻。
   - 若是页面 bug：修页面逻辑，让分组/显示与时区和时刻无关地正确，并补单测（`tools/projects.test.mjs` 或对应纯逻辑测试）覆盖北京 0–8 点这个时段。
   - 若只是测试问题：在测试里固定时钟（推荐），必要时也给浏览器上下文显式设 `timezoneId`，让结果不依赖跑测时刻。
3. 给该用例（或 projects 套件）加至少两个固定时刻的覆盖：UTC 白天（如 09:02Z）和 UTC 夜里/北京凌晨（如 17:20Z），两者都要通过。
4. 不要改其他浏览器测试套件的行为；若改 `lib/browser.mjs` 这类共用文件，说明对其他套件的影响并确认不会让它们变红。

## 范围
- 可以改：`tools/browser-tests/projects.e2e.mjs`、`tools/browser-tests/lib/`（仅在必要时）、项目功能相关的前端脚本及其单测（`tools/projects*.test.mjs` 等）。
- 不要改：网关鉴权、Orca 相关代码、CI 工作流文件。确需改 CI（例如加 TZ 环境变量）时只在汇报里提出，不要自己改。

## 验收标准
- [ ] 根因写清楚（页面 bug 还是测试依赖时刻），附复现方式。
- [ ] 改动后，用固定时钟在 `09:02Z` 与 `17:20Z`（以及你认为相关的边界，如 `15:59Z`/`16:01Z`）两个以上时刻，该用例都通过。
- [ ] 相关纯逻辑单测通过：`node --test tools/projects.test.mjs tools/projects-persistence.test.mjs`。
- [ ] 浏览器 e2e：`cd tools/browser-tests && node run.mjs projects`（或仓库实际的 projects 套件运行方式，查看 `run.mjs`/`package.json`）。沙箱里起不了 Chromium 时，在汇报里写明命令，由协调者在宿主机和 GitHub Actions 上补跑。
- [ ] 不引入新依赖。

## 约束
- 不要 git 提交。不要 checkout/restore 其他分支。需要新的依赖时，在汇报里列出包名和版本，不要自己安装。
- 只写必要的注释，只解释代码看不出来的原因。
- 测试要测行为：像用户那样看页面，断言具体期望值。
- 查看任何含凭据的配置只能用 `cfg-peek`，禁止整份输出原文。

## 汇报格式
报告写到 `docs/tasks/T-1400/T-1476-projects-e2e-clock/report.md`（`task-paths report T-1476-projects-e2e-clock`），中文：
1. 改了哪些文件，每个文件一句话。
2. 根因与复现方式；怎么验证的，命令和结果。
3. 需要协调者处理的事：依赖、超出范围的改动、没解决的问题、需要在宿主机/Actions 补跑的命令。
