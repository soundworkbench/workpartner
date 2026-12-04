# AI 每日评分（2026-12-04）

## 架构与数据流

网关按组织配置决定哪些成员启用评分。评分脚本使用 Bearer 会话令牌向 POST /_wp/api/ai-score/report 上报每日元数据；网关按用户代号把最近 120 条记录写入 state/ai-score/users/<slug>.json，同一日期覆盖。员工通过 GET /_wp/api/ai-score/me 或 GET /_wp/ai-score 查看最近十个工作日，页面可使用 ?embed=1 嵌入弹窗。浏览器端菜单由网关注入的客户端脚本创建，页面放在同源 iframe 中。

定时器按组织时区每天检查 pushTime（默认 09:00），工作日向成员发送飞书交互卡片。推送日志写入 state/ai-score/push-log.json，键为用户和目标日期，成功后去重；失败最多重试三次。周末和节假日不推送。手动 POST /_wp/api/ai-score/push-test 必须带同源 Origin。

## 配置

features.aiScore 需要包含：

- enabled、users、exclude：总开关、允许的用户代号或 union id、排除名单。
- timezone、holidays、workdays：日期计算使用的时区、节假日和补班日。补班日优先于节假日，其他日期按周一至周五判断。
- expectedScriptVersion：脚本版本；reviewThresholdPct：网关调用偏差复核阈值，默认 20。
- pushEnabled、pushTime、autoPopupDaily：飞书推送和网页每日首开控制。

## 上报契约

请求体最多 262144 字节。推荐批量格式包含 scriptVersion、可选 scriptSha256 和 reports 数组。reports 为 1–31 条；单条对象（把报告字段和 scriptVersion 放在同一层）仍兼容。顶层只允许版本字段、reports 以及单条报告字段。报告字段和三个明细对象均为固定白名单，提示最多 5 条、每条最多 200 字；未知顶层、嵌套字段都会拒绝。成功返回 { ok: true, saved, dates }。

版本不一致不会阻断保存，内部记录 audit.versionMismatch=true。该字段以及所有 audit/review 复核信息不会出现在员工接口或页面。网关按同源模型钥匙查询当日调用次数：上报主动提问大于 0 而网关调用为 0 时标记 gateway_zero_calls；调用次数与主动提问偏差超过阈值时记录 gatewayCalls、deviationPct 和复核标记。缺少钥匙、上游错误或超时返回空值并继续保存。

## 计分与展示

总分范围 0–100，等级分段为：96–100「极佳」、81–95「良好」、61–80「正常」、41–60「偏低」、1–40「很低」、0「未使用」。页面用蓝、绿、粉三段圆环展示 AI 使用度、使用顺畅度、历史对比及其明细依据，显示近十个工作日柱状图、前七日均值虚线和改进提示。缺失工作日合成 synthesized:true、backfilled:false 的 0 分记录；前七日均值四舍五入一位，最新分数减均值的差值取整。

页面和飞书卡片只统计时间、次数、成败等元数据，不读取对话内容。所有页面动态字符串经过 HTML 转义，客户端动态文本使用 textContent。

## 入口与推送

独立页未登录时 302 到登录页；登录且启用后返回详情页。左下角设置菜单包含「我的评分」，弹窗在同源 iframe 中打开完整详情页，支持关闭、ESC、遮罩和新窗口打开。启用 autoPopupDaily 时客户端先读取 /_wp/api/ai-score/me，仅在最新日期尚未记录且没有其他打开的 dialog 时弹出一次；关闭后写入 wp-ai-score-seen。
