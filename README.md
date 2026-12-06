# wx-reply

微信公众号回调 Worker：验签、XML 解析、被动回复打包，并本地处理 `20xxx` 运维指令。

## 路由

| 前缀 | 处理 |
|---|---|
| `10xxx` | 转发 Pages `PAGES_WX_URL`（仅签名） |
| `20xxx` | 本地执行（201 / 202 / 203 / 211 唤醒机器） |
| `30xxx` | 转发 `RESERVED_30_URL`（未配置回「该指令暂未开放」） |
| 其他 | 回提示语 |

`GET /wx` 验签后原样返回 `echostr`；`POST /wx` 验签后处理消息。

## 签名服务

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET`/`POST` | `/sign` | 颁发签名，返回 `{ timestamp, signature }`；需 `X-Cron-Token: CRON_SECRET` |
| `GET`/`POST` | `/verify` | 校验签名，参数 `timestamp`、`signature`（query 或 JSON body），返回 `{ valid, reason? }`；需 `X-Cron-Token: CRON_SECRET` |

签名算法：`md5(毫秒时间戳 + CRON_SECRET)`，时间戳允许前后 ±60 秒。
调用方请求其他 Worker / Pages Function 时带上 `X-Sign-Timestamp` 与 `X-Signature`；
接收方把这两个值交给 `POST /verify` 校验。
调用方通过 `[[services]] binding = "WX_REPLY" service = "wx-reply"` 走内部 service binding，
不经过公网；未绑定该 binding 时才回退到 `WX_REPLY_URL`。

## 20xxx

执行前先读 Upstash key `wx_push_openid`，与消息 `FromUserName` 比对，不一致或读取失败一律回「无权限」。

| 指令 | 动作 | 回复 |
|---|---|---|
| `201` | 触发 GitHub Actions workflow dispatch（`GITHUB_REPO` / `WORKFLOW_ID` / `GITHUB_REF`） | `已触发工作流 ✓` |
| `202 <url>` | 把 URL 写入 Upstash `wx:harness:task`，随后后台调 Supabase `/task-created` 推送 | `已保存 ✓` |
| `203` | 读取 Upstash `wx:harness:task` | URL / `暂无记录` |
| `211` | 用 wx-reply 签名调用 hoody-create 的 `POST /instabox/resume` 唤醒机器（20 秒超时） | 成功不回复；失败回 `唤醒失败：...` |
| `212` | 通过 Flagship API `PATCH .../flags/INSTABOX_ALLOW_ACC`，把 `default_variation` 设为 `on` | `INSTABOX_ALLOW_ACC 已开启 ✓` / 失败回 `修改失败：...` |
| `213` | 同上，把 `default_variation` 设为 `off` | `INSTABOX_ALLOW_ACC 已关闭 ✓` / 失败回 `修改失败：...` |

`202` 先写 Upstash 再后台推送；推送失败只记日志，不影响已返回的「已保存 ✓」。

`211` 把 `HOODY_CREATE_URL`（根地址，如 `https://<worker>.workers.dev`）拼成 `{HOODY_CREATE_URL}/instabox/resume`；若配置值本身已以 `/instabox/resume` 结尾则直接复用，不重复拼。请求头带 `signedHeaders(CRON_SECRET)`，即 hoody-create 会交给 wx-reply `/verify` 校验的那对签名。唤醒成功后 hoody-create 已推送微信消息，所以本 Worker 返回 `success`（不回复）；失败才回文本错误。

`212`/`213` 通过 Cloudflare Flagship API 修改 flag `INSTABOX_ALLOW_ACC` 的 `default_variation`。请求：

```
PATCH https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/flagship/apps/{FLAGSHIP_APP_ID}/flags/INSTABOX_ALLOW_ACC
Authorization: Bearer {CF_FLAGSHIP_TEST_TOKEN}
Content-Type: application/json

{"default_variation":"on"}   # 212；213 为 "off"
```

`ACCOUNT_ID` 与 `CF_FLAGSHIP_TEST_TOKEN` 从 Secrets Store 绑定读取，`FLAGSHIP_APP_ID` 取自 `wrangler.toml` 的 `[vars]`（与 `TEST_FLAGS.app_id` 一致）。沿用 20xxx 原有鉴权（微信签名 + admin openid 校验）。

## 文件

```
src/
├─ index.ts       Worker 入口：GET/POST /wx、转发、回复
├─ wechat.ts      SHA1 验签、XML 解析、回复 XML
├─ route.ts       10/20/30 前缀路由
├─ sign.ts        /sign 与 /verify：MD5 签名与时间窗校验
├─ md5.ts         纯 JS MD5（Workers 的 Web Crypto 不支持 MD5）
├─ commands20.ts  20xxx：白名单 + 201/202/203/211/212/213（211 唤醒，212/213 改 Flagship flag）
├─ flagship.ts    通过 Cloudflare Flagship API 修改 INSTABOX_ALLOW_ACC 的 default_variation
├─ github.ts      GitHub Actions dispatch
├─ upstash.ts     Upstash Redis REST 读写
├─ supabase.ts    调 wx-push /task-created
├─ http.ts        超时 fetch、响应工具
└─ types.ts       Env 与消息类型
```

## 配置

`wrangler.toml` 里填普通变量：

```toml
GITHUB_REPO = "owner/repo"
WORKFLOW_ID = "deploy.yml"   # 或数字 ID
GITHUB_REF  = "main"
# HOODY_CREATE_URL 也走 Flagship：hoody-create 根地址，用于 211 唤醒
FLAGSHIP_APP_ID = "6923e3f6-6566-4196-80c4-8715adcdb461"  # 212/213 修改 flag 用
```

Secrets Store 绑定（`wrangler.toml`，212/213 用）：

```toml
[[secrets_store_secrets]]
binding = "CF_FLAGSHIP_TEST_TOKEN"
store_id = "dedc32a4f71e41568b4730abb2676097"
secret_name = "CF_FLAGSHIP_TEST_TOKEN"

[[secrets_store_secrets]]
binding = "CF_ACCOUNT_ID"
store_id = "dedc32a4f71e41568b4730abb2676097"
secret_name = "ACCOUNT_ID"
```

以下用 secret 写入（不要提交）：

```bash
wrangler secret put WECHAT_TOKEN
wrangler secret put CRON_SECRET
wrangler secret put GITHUB_TOKEN_FLOW
wrangler secret put UPSTASH_REDIS_REST_URL
wrangler secret put UPSTASH_REDIS_REST_TOKEN
```

> `GITHUB_TOKEN_FLOW` 需要目标仓库 Actions 的 write 权限。
> `CRON_SECRET` 同时用于 `/sign`、`/verify` 与所有签名校验。
> `UPSTASH_REDIS_REST_URL` 也可以放 `[vars]`，但它和 token 成对，建议都走 secret。

Supabase 侧需要新增 `/wx-push/task-created` 路由（见方案 §9.8.1），模板 ID 为 `WECHAT_TEMPLATE_TASK_ID`，字段 `title` / `content`。

## 部署

```bash
npm install
npm run typecheck
npx wrangler deploy
```

`wrangler.toml` 已声明自定义域 `wx.gyegt614.top`；首次部署后到 Cloudflare 面板确认证书 Active，再把微信后台 URL 切到 `https://wx.gyegt614.top/wx`。

## 本地测试

```bash
export WECHAT_TOKEN='你的 WECHAT_TOKEN'
./scripts/verify.sh hello
./scripts/send.sh 101
./scripts/send.sh '202 https://example.com/task/1'
./scripts/send.sh 203
./scripts/send.sh 211
./scripts/send.sh 212   # 开启 INSTABOX_ALLOW_ACC（admin openid）
./scripts/send.sh 213   # 关闭 INSTABOX_ALLOW_ACC（admin openid）
```

也可以直接用 `wrangler dev`，配合 `.dev.vars`（参考 `.dev.vars.example`）在本地起服务。
