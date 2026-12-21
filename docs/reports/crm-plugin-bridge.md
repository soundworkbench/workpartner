# 草稿 PR 说明 · CRM 过程留痕 2.0 内网桥接（#915）

本次契约 v1.0 修订以草稿 PR #214 的 `autoloop/workpartner-127051` 分支为基线，提交为 `41d906cb59b0a067cdae3ee66639168538e627f8`。

## 网关与 Skill 接口

`gateway/services.mjs` 在内网监听器上与 OAuth MCP 代理并列挂载 CRM 路由。沿用个人工作区令牌的签发和续期机制，由 `tokenUser` 解析当前用户并检查工作区归属。签名中的飞书身份只取该用户的 `unionId`。不转发调用方的认证头，剥离查询串和嵌套 JSON 中的身份字段。公网登录、数据工具目录、OAuth 授权和 MCP Hub 发现流程保持原样。

内网路径前缀为 `/api/plugin/work-partner/v1/`。Skill 通过已有工作区身份调用 JSON 接口。按契约第三节，`POST tools/call` 的请求体和转发体均为 `{"tool":"crm_commit_followup","arguments":{"draft_id":"…"}}`。工具名须在下表内，`arguments` 必须是对象，无参数时传 `{}`。旧字段 `name` 和其他额外调用字段会被拒绝。网关清理身份字段、换签附件后按 `tool`、`arguments` 的顺序序列化并签名。直接调用三个业务路径时只传参数对象。

| 方法 | 相对路径 | 用途 |
| --- | --- | --- |
| GET | `tools` | 从上游清单中只返回下列三个试点工具 |
| POST | `resolve-and-draft` | `crm_resolve_and_draft_followup` |
| POST | `commit` | `crm_commit_followup` |
| POST | `undo` | `crm_undo_followup` |
| POST | `tools/call` | 严格校验工具名和调用结构 |

网关启动时读取 `WORK_PARTNER_CRM_BASE_URL`（内网 HTTP(S) 源地址）与 `WORK_PARTNER_CRM_HMAC_SECRET`。任一缺失即关闭，CRM 路由返回 503。客户端 ID 由 `WORK_PARTNER_CRM_CLIENT_ID` 设置，默认 `work_partner_v2`。`WORK_PARTNER_CRM_AUTH_MODE` 默认 `hmac_bridge`，预留的 `hybrid` 和 `oauth21` 当前均关闭。密钥只在网关端配置。网关对实际发出的字节签名，拒绝重定向，不重试写入。

## 启用前衔接清单

- **workpartner-crysound** 导入 `crysound-sales-crm-followup`，对接内网调用并配置试点组白名单。CRM 服务端也须按已签名身份限制试点组和记录归属。网关的三个工具白名单只限制工具范围，启用密钥前需确认非试点用户直接调用也会被拒绝。
- **cc-connect** 本仓 `gateway/feishu-bot.mjs` 负责机器人配置与重连，未注册飞书 2.0 卡片事件。由接收 `card.action.trigger` 的组件验签、去重并核对操作人与草稿所属会话。确认按钮触发后，按 `crmCardCommit(event.action)` 的映射保留 `value`，把 `form_value.selected_entity_key` 合入 `overrides.selected_entity_key`，使用操作人对应工作区令牌调用 `POST tools/call`。若单独收到 `select_static` 变更，保存选项待确认，避免提前提交。
- **附件服务** 本仓未找到杭州 OSS 签发器。通过 `createGatewayServices` 的 `presignCrmAttachment({ user, fileId, expiresIn })` 接入文件归属校验和换签。输入为 `attachments: [{file_id}]`，换发后仅带文件 ID 和 URL。签发器不得记录链接或凭据。未接入时含附件请求返回 503，普通调用不受影响。
- **联调** 启用前与 CRM 端核对工具清单结构和附件字段，用脱敏数据验证草稿、确认、撤销以及跨用户隔离。

## 附件预签名地址（契约第六节）

仅接受有效期不超过 300 秒的杭州 OSS 预签名地址。HTTPS 允许 `https://*.oss-cn-hangzhou*.aliyuncs.com`（443），HTTP 仅允许 `http://*.oss-cn-hangzhou-internal.aliyuncs.com`（80）。桶名只占一级，拒绝多级子域、IP 字面量、localhost、元数据地址、非标准端口和带用户信息的地址。网关不下载附件，向 CRM 发请求时禁止跟随重定向。CRM 下载附件时也须禁用重定向。

| 类别 | 允许的后缀（忽略大小写） |
| --- | --- |
| 图片 | png、jpg、jpeg、webp、gif |
| 文档 | pdf、doc、docx、xls、xlsx、ppt、pptx、txt、md、csv |
| 音频 | mp3、wav、m4a、amr、ogg |

其余后缀一律拒绝，包括 html、htm、svg、js、sh、exe。

## 离线验证

- `node --test gateway/tests/crm-plugin-bridge.test.mjs gateway/tests/feishu-bot.test.mjs` 通过 39 项，其中桥接层 11 项，失败和跳过均为 0。覆盖转发字节与签名、旧字段拒绝、会话隔离、卡片映射、附件域名、协议、端口、后缀和过期边界。
- 网关无单独的 npm build 脚本。按 `tools/check.sh` 的 JavaScript 检查范围对 139 个模块执行 `node --check`，并用 Node 的 `vm.SourceTextModule` 编译及回读 `gateway/crm-plugin-bridge.mjs` 和 `gateway/services.mjs` 的模块缓存，均通过。
- 未进行真实服务联调、容器构建或上线验收。
