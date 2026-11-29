# Orca 接入

Orca 默认关闭。组织配置 `organization.json` 的 `features.orca` 形如：

```json
{ "enabled": true, "users": ["alice", "bob"], "port": 6768 }
```

也可以把 `users` 设为 `["*"]`。修改后重建网关，并重建对应工作伙伴容器使环境变量生效；`enabled=false` 或不在名单中的用户保持原有行为。组织配置可再设置 `features.orca.feishuBridge=true`，且容器中存在默认机器人记录时，飞书桥才会切到 Orca。这个键由每人镜像侧的默认机器人/消息桥任务读取，网关只透传组织配置，不处理它。

登录后访问 `/_wp/orca/open` 即可自动配对网页版。网关按 `wp_sid` 找到本人容器，只转发 `/_wp/orca/` 前缀，并给响应加 `Cache-Control: no-store`。

主路径 HTTP 响应带 `X-Content-Type-Options: nosniff`；秘密路径只用于桌面客户端的 WebSocket 连接，不提供可渲染的 HTTP 内容。

Orca 接口没有会话时，GET/HEAD 页面请求（例如 `/_wp/orca/web-index.html`）返回 302，跳转 `/_wp/login` 并带 `next` 参数回到原地址；POST 等非 GET 请求返回 `401` JSON `{"error":"login_required","login":"<登录地址带回跳>"}`，同时带 `Cache-Control: no-store`。`/_wp/orca/open` 页面脚本收到这类 401 后会跳到返回的 `login` 地址。

Mac 接入步骤：

1. 登录工作伙伴，打开 `/_wp/orca/desktop`，点击「生成 Mac 接入链接」。
2. 在 Orca Mac 的 Settings → Remote Orca Servers → Add server 粘贴链接并保存。
3. 回到工作伙伴继续使用；需要换设备时重新生成链接，旧链接会立即作废。

桌面接入秘密只在网关状态目录保存 SHA-256 哈希；链接、配对码和秘密不写日志。`/_wp/orca-d/<秘密>/` 只接受 WebSocket 升级，普通 HTTP 请求统一返回 404。桌面链接生成和作废（`/_wp/orca/desktop/pair`、`/_wp/orca/desktop/generate`、`/_wp/orca/desktop/revoke`）只接受带 CSRF 的同源 POST；页面按钮通过带凭据的同源 `fetch` 请求，链接只在页面中显示。配对命令成功后才保存新秘密，失败时旧秘密继续有效。

回退时先把 `features.orca.enabled` 改为 `false` 并重建网关；随后重建用户容器即可停止 orcad。若需彻底回退，再把部署仓库的锁定提交和镜像标签换回上一版。镜像必须包含 `orcad` 和 `orca` 命令，并支持 `WP_ORCA`、`WP_ORCA_PORT`、`WP_ORCA_ADDRESS` 三个环境变量。
