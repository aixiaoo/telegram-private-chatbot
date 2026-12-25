# Telegram Private Chatbot

一个运行在 Cloudflare Workers 上的 Telegram 私聊转发机器人。用户私聊机器人后，机器人会先做人机验证，验证通过后再把消息转发到管理员群组中对应的 Topic；管理员在 Topic 内回复，机器人会转发回用户私聊。

## ✨ 功能

- 私聊消息与群组话题双向转发
- 群组话题管理：每位访客自动创建独立话题
- 动态数学验证，避免固定题库被批量绕过
- 验证失败冷却，降低暴力尝试
- 验证期间刷屏会先提示，重复刷屏会进入冷却
- 验证期间暂存用户消息，验证通过后自动补发
- 支持文本、图片、视频、文件等 Telegram 消息类型
- 支持文本消息双向引用回复和编辑同步
- 支持双向同步消息点赞和表情反应
- 管理员指令
- 部署状态检查与 Webhook 激活页面
- 每月静默清理已删除 Topic 的残留用户状态

## 🚀 部署步骤

### 前置准备
1. 在 [@BotFather](https://t.me/BotFather) 创建 Telegram Bot，拿到 `BOT_TOKEN`
2. 在 BotFather 里关闭机器人的 Group Privacy：`/mybots` -> 选择机器人 -> `Bot Settings` -> `Group Privacy` -> `Turn off`
3. 创建 Telegram **群组**，开启**话题功能**（Forum Topics）
4. 把机器人拉入群组，设为**管理员**（需要管理话题权限）
5. 获取群组 ID，格式通常是 `-100xxxxxxxxxx`

获取 `SUPERGROUP_ID` 的简单方式：在 Telegram 桌面端右键群内任意消息，复制消息链接。如果链接里只有 `xxxxxxxxxx`，在前面补上 `-100`

### 部署

#### GitHub 连接 Cloudflare 部署
1. Fork本仓库(默认即可)
2. 在 Cloudflare Dashboard 打开 `Workers & Pages`
3. 点击 `Create application`，选择 `Connect to Git`
4. 选择你的仓库和生产分支(默认为main)
5. 构建命令填写：

```bash
npm install
```

6. 部署命令填写：

```bash
npm run deploy
```

7. 部署完成后，在 Worker 的 `Settings` -> `Variables` 里添加：
   - `BOT_TOKEN`
   - `SUPERGROUP_ID`
   - 可选：`ADMIN_IDS`
   - 必填：`WEBHOOK_SECRET`
8. 变量保存后**重新部署**一次，让变量生效。

`wrangler.toml` 里开启了 `keep_vars = true`，后续通过 Wrangler 或 Git 部署时会保留 Dashboard 上设置的环境变量。


#### 环境变量

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `BOT_TOKEN` | 是 | Telegram Bot Token |
| `SUPERGROUP_ID` | 是 | 开启 Topics 的管理员群组 ID，必须以 `-100` 开头 |
| `ADMIN_IDS` | 否 | 管理员 Telegram 用户 ID 白名单，多个 ID 用英文逗号分隔 |
| `WEBHOOK_SECRET` | 是 | Telegram Webhook Secret，用于校验请求来源 |

D1 绑定名固定为 `DB`。使用本仓库的 `npm run deploy` 时，脚本会查找或创建名为 `telegram-private-chatbot` 的 D1 数据库，生成部署配置并应用 `migrations/` 下的数据库迁移。



#### 本地命令行部署

安装依赖：

```bash
npm install
```

登录 Cloudflare：

```bash
npx wrangler login
```

部署：

```bash
npm run deploy
```

如果需要自行管理数据库，在 `wrangler.toml` 的 D1 配置中填写数据库 ID，并使用以下命令完成建表和部署。

```toml
[[d1_databases]]
binding = "DB"
database_name = "telegram-private-chatbot"
database_id = "你的 D1 database id"
migrations_dir = "migrations"
```

```bash
npm run build
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy .wrangler/build/worker.js
```

### 激活 Webhook

推荐方式：部署完成后，直接访问你的 Worker 地址，例如：

```text
https://example.workers.dev
```

页面会显示部署状态。输入 Bot Token 后点击激活按钮，即可自动设置 Telegram Webhook。

也可以访问健康检查接口查看部署状态：

```text
https://example.workers.dev/health
```

返回 `status: "ok"` 表示核心变量和 D1 绑定已配置完成。数据库表通过部署时的 migrations 创建。

### 来源验证与新用户审核

升级前用 `npx wrangler secret put WEBHOOK_SECRET` 保存独立随机密钥（建议 32 字节随机数的十六进制串）。在激活页输入与 Worker 配置一致的 Bot Token 重新注册 Webhook，确认 Telegram 已带上密钥，再部署新版。旧版设置密钥后也会要求请求头，请及时重新激活。未配置密钥时更新返回 503，密钥错误返回 401。部署前请确保 D1 已应用 0003 迁移，`npm run deploy` 会自动执行。

私聊验证前及数学验证后 24 小时内检查文本和媒体说明。推广话术搭配链接、联系方式或行动提示，以及多个链接搭配行动提示时，提示修改并跳过该条。已信任用户免审。历史验证时间未知且已有话题的用户沿用原有效期。`/info` 显示最近验证方式、北京时间和剩余有效期。`/reset` 清空验证记录。系统仅保存最近一次验证信息，不为审核保存正文。

如需重置 Webhook：

```text
https://api.telegram.org/bot<BOT_TOKEN>/deleteWebhook?drop_pending_updates=true
```

## 🛠 管理员指令

以下指令在管理员群组的用户 Topic 内使用。

| 指令 | 说明 |
| --- | --- |
| `/close` | 关闭当前用户对话 |
| `/open` | 重新打开当前用户对话 |
| `/ban` | 封禁当前用户 |
| `/unban` | 解封当前用户 |
| `/trust` | 永久信任当前用户，跳过验证 |
| `/reset` | 清除当前用户验证状态 |
| `/info` | 查看当前 Topic 对应的用户信息 |
| `/cleanup` | 扫描并清理已删除 Topic 对应的用户数据 |

仓库按小时运行 Cloudflare Cron Triggers。每天 00:00 UTC 删除过期数据，每月 1 日 03:00 UTC 启动已删除 Topic 扫描。每次扫描最多 20 个用户，进度保存在 D1，后续按小时继续。手动 `/cleanup` 处理下一批并在当前话题显示结果。

### 表情反应同步

- 同步双方的普通表情和取消反应，每条消息最多镜像一个表情。群组侧以最近一位具名管理员的操作为准。
- 匿名身份无法核验管理员权限，因此跳过匿名反应。自定义表情受 Telegram 对目标消息和群组权限的限制，付费反应无法镜像。
- 相册每条消息都有映射，反应统一对应相册第一条消息。Telegram 实际会选择相册第一条未删除的消息。
- 消息映射保留 7 天，反应排序状态保留 24 小时。同一实例、同一目标在 200 毫秒内的连续更新会合并，D1 原子写入负责拦截旧更新，发送后再检查最新状态。
- Telegram 不推送机器人自己设置的反应，因此同步无需保存防回环数据。临时 API 错误返回 HTTP 503，由 Telegram 重试。

### Cloudflare 免费额度

Workers Free 每天提供 10 万次请求，每次请求有 10 毫秒 CPU 时间、50 次外部子请求限制。D1 Free 每天提供 500 万行读取、10 万行写入，单库上限 500 MB，账户总存储 5 GB。额度由账户内应用共享。

一次正常反应同步执行一次带索引的消息映射查询、一次条件状态写入和一次发送后状态读取，调用一次 Telegram 表情 API。被合并的中间事件和旧事件不会更新状态。同一个事件重试可能重新调用 Telegram API。管理员权限使用实例内短期缓存，避免为每次反应写数据库。

索引维护和过期删除都会计入 D1 写入。单次表情状态变更通常涉及数行写入，消息映射有多个唯一索引，转发与后续删除的写入成本更高。不能把每天 10 万行写入直接换算成 10 万条消息。以 Dashboard 的 Rows written 和查询返回的 `meta.rows_written` 为准，留出验证、限流和清理的预算。

当前实现直接使用 D1 保持跨实例状态，反应同步采用有限次数的最新状态检查。Telegram API 超时后远端仍可能完成请求，无法保证跨系统事务或严格实时一致性。

额度与 API 说明见 [D1 定价](https://developers.cloudflare.com/d1/platform/pricing/)、[D1 限制](https://developers.cloudflare.com/d1/platform/limits/)、[Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[Telegram 更新类型](https://core.telegram.org/bots/api/types/update.md) 和 [反应设置](https://core.telegram.org/bots/api/methods/setmessagereaction.md)。

## 常见问题

### 点击验证按钮没有反应

通常是 Webhook 没有正确设置，或 Worker 地址不对。重新执行设置 Webhook 的 URL 后再测试

### 机器人不能创建 Topic

检查三件事：

- `SUPERGROUP_ID` 是否以 `-100` 开头
- 群组是否开启 Topics
- 机器人是否是管理员，并拥有管理话题权限
