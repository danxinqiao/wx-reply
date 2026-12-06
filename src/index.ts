import { handle20 } from './commands20';
import { loadConfig } from './config';
import { DEFAULT_TIMEOUT_MS, errorMessage, fetchWithTimeout, json, text, xml } from './http';
import { classify } from './route';
import { TaskScheduler } from './scheduler';
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  signNow,
  signedHeaders,
  verifySignature as verifyRequestSignature,
  type VerifyResult,
} from './sign';
import { pushWXInfo } from './supabase';
import type { Env, IncomingMessage, TaskSchedulerStub } from './types';
import { getKey, OPENID_KEY } from './upstash';
import { buildTextReply, parseMessage, verifySignature } from './wechat';

export { TaskScheduler };

// 提示语拆成两条消息：主提示由本 Worker 被动回复，运维提示走已有的 10xx 转发链路，
// 由 Pages 侧用客服接口在同一次请求里再发一条（共用同一个微信会话）。
const HINT = '回复 101 看涨；102 看跌；103 看平。';
const HINT_OPS = '201 dsh；instabox: 211 唤醒；212 开启；213 关闭';

const CONFIG_FALLBACKS = {
  WECHAT_TOKEN: '',
  CRON_SECRET: '',
  PAGES_WX_URL: '',
  RESERVED_30_URL: '',
  HOODY_CREATE_URL: '',
  GITHUB_TOKEN_FLOW: '',
  GITHUB_REPO: '',
  WORKFLOW_ID: '',
  GITHUB_REF: 'main',
  WX_PUSH_URL: '',
  UPSTASH_REDIS_REST_URL: '',
  UPSTASH_REDIS_REST_TOKEN: '',
};

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;

async function handleRequest(
  request: Request,
  rawEnv: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const env = await loadConfig(rawEnv, CONFIG_FALLBACKS);
  const url = new URL(request.url);

  switch (url.pathname) {
    case '/sign':
      return handleSign(request, env);
    case '/verify':
      return handleVerify(request, url, env);
    case '/wx':
    case '/alarm-status':
      return handleSignedRequest(request, url, env, ctx);
    case '/wx-push':
      // 接收其他 Worker 的消息并推送到微信
      return handleWxPush(request, url, env);
    default:
      return json({ error: 'not found' }, 404);
  }
}

function handleSign(request: Request, env: Env): Response {
  if (!isSignAuthorized(request, env.CRON_SECRET)) {
    return json({ error: 'unauthorized' }, 401);
  }
  return json(signNow(env.CRON_SECRET));
}

async function handleVerify(request: Request, url: URL, env: Env): Promise<Response> {
  const check = await checkSignedRequest(request, url, env);
  return check.response ?? json(check.result);
}

interface SignedCheck {
  response: Response | null;
  result: VerifyResult;
}

async function checkSignedRequest(
  request: Request,
  url: URL,
  env: Env,
  body?: Record<string, unknown>,
  requireCronToken = true,
): Promise<SignedCheck> {
  if (!env.CRON_SECRET) {
    return {
      response: json({ valid: false, reason: 'not_configured' }, 500),
      result: { valid: false },
    };
  }
  if (requireCronToken && !isSignAuthorized(request, env.CRON_SECRET)) {
    return { response: json({ error: 'unauthorized' }, 401), result: { valid: false } };
  }
  const pair = await readSignaturePair(request, url, body);
  return {
    response: null,
    result: verifyRequestSignature(pair.timestamp, pair.signature, env.CRON_SECRET),
  };
}

async function handleWxPush(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'invalid body' }, 400);
  }

  // /wx-push 只靠签名校验：签名 md5(timestamp + CRON_SECRET) 已证明持有密钥，
  // 不要求调用方再明文传 CRON_SECRET。签名从 header 读取。
  const check = await checkSignedRequest(request, url, env, body, false);
  if (check.response) return check.response;
  if (!check.result.valid) {
    return json({ error: 'invalid signature', reason: check.result.reason }, 403);
  }

  const title = body.title;
  const content = body.content;
  if (
    typeof title !== 'string' || !title.trim() ||
    typeof content !== 'string' || !content.trim()
  ) {
    return json({ error: 'title and content are required' }, 400);
  }

  try {
    const openid = await getKey(env, OPENID_KEY);
    if (!openid) return json({ error: 'no push target' }, 500);
    await pushWXInfo(env, openid.trim(), { title, content });
    return json({ ok: true });
  } catch (error) {
    console.error('[wx-push] push failed', errorMessage(error));
    return json({ error: 'push failed' }, 500);
  }
}

async function handleSignedRequest(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const signature = url.searchParams.get('signature');
  const timestamp = url.searchParams.get('timestamp');
  const nonce = url.searchParams.get('nonce');

  if (!(await verifySignature(env.WECHAT_TOKEN, signature, timestamp, nonce))) {
    return json({ error: 'signature mismatch' }, 403);
  }

  if (request.method === 'GET') return handleGet(url, env);
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  return handlePost(request, env, ctx);
}

async function handleGet(url: URL, env: Env): Promise<Response> {
  if (url.pathname === '/alarm-status') {
    const stub = env.TASK_SCHEDULER.get(
      env.TASK_SCHEDULER.idFromName('dsh-task'),
    ) as unknown as TaskSchedulerStub;
    const info = await stub.getAlarmInfo();
    return json({ ...info, now: Date.now() });
  }
  const echostr = url.searchParams.get('echostr');
  if (!echostr) return json({ error: 'missing echostr' }, 403);
  return text(echostr);
}

async function handlePost(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const message = parseMessage(await request.text());
  if (message.msgType === 'event') return handleEvent(message, env);
  if (message.msgType !== 'text') return text('success');
  return handleText(message, env, ctx);
}

async function handleEvent(message: IncomingMessage, env: Env): Promise<Response> {
  if (message.event === 'subscribe') {
    await forward(env, { type: 'subscribe', openid: message.fromUser }).catch((error) => {
      console.error('[wx] subscribe forward failed', errorMessage(error));
    });
  }
  return text('success');
}

async function handleText(
  message: IncomingMessage,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const route = classify(message.content);
  switch (route.kind) {
    case 'pages':
      try {
        const data = await forward(env, {
          type: 'text',
          openid: message.fromUser,
          content: message.content,
        });
        return replyOrSuccess(message, data.reply);
      } catch (error) {
        console.error('[wx] pages forward failed', errorMessage(error));
        return text('success');
      }
    case 'local20': {
      const reply = await handle20({
        env,
        fromUser: message.fromUser,
        content: message.content,
        ctx,
      });
      // null 表示成功且无需回复（211 唤醒成功时 hoody-create 已推送微信消息）。
      if (reply === null) return text('success');
      return xml(buildTextReply(message.fromUser, message.toUser, reply));
    }
    case 'reserved30':
      if (!env.RESERVED_30_URL) {
        return xml(buildTextReply(message.fromUser, message.toUser, '该指令暂未开放'));
      }
      try {
        const data = await forwardTo(env.RESERVED_30_URL, env.CRON_SECRET, {
          type: 'text',
          openid: message.fromUser,
          content: message.content,
        });
        return replyOrSuccess(message, data.reply);
      } catch (error) {
        console.error('[wx] reserved30 forward failed', errorMessage(error));
        return text('success');
      }
    default:
      // 第二条提示走已有的 10xx 转发链路，由 Pages 侧用客服接口发出，
      // 与下面的被动回复共用同一微信会话。用 waitUntil 保证响应返回后请求仍继续。
      ctx.waitUntil(
        forward(env, {
          type: 'text',
          openid: message.fromUser,
          content: HINT_OPS,
        }).catch((error) => {
          console.error('[wx] hint ops forward failed', errorMessage(error));
        }),
      );
      return xml(buildTextReply(message.fromUser, message.toUser, HINT));
  }
}

interface ForwardReply {
  reply?: string | null;
}

function forward(env: Env, payload: unknown): Promise<ForwardReply> {
  return forwardTo(env.PAGES_WX_URL, env.CRON_SECRET, payload);
}

async function forwardTo(target: string, token: string, payload: unknown): Promise<ForwardReply> {
  const response = await fetchWithTimeout(
    target,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signedHeaders(token),
      },
      body: JSON.stringify(payload),
    },
    DEFAULT_TIMEOUT_MS,
  );

  if (!response.ok) throw new Error(`http ${response.status}`);
  return (await response.json().catch(() => ({}))) as ForwardReply;
}

function replyOrSuccess(message: IncomingMessage, reply: string | null | undefined): Response {
  if (!reply) return text('success');
  return xml(buildTextReply(message.fromUser, message.toUser, reply));
}

function isSignAuthorized(request: Request, secret: string): boolean {
  if (!secret) return false;
  const token = request.headers.get('X-Cron-Token') ?? request.headers.get('Authorization') ?? '';
  return token === secret;
}

async function readSignaturePair(
  request: Request,
  url: URL,
  body?: Record<string, unknown>,
): Promise<{ timestamp: string; signature: string }> {
  // 优先读标准签名 header（hoody-create 的 pushWx 把签名放在 header），
  // 再回退到 query / body（兼容 /sign、/verify 和 Pages 转发）。
  let timestamp =
    request.headers.get(TIMESTAMP_HEADER) ?? url.searchParams.get('timestamp') ?? '';
  let signature =
    request.headers.get(SIGNATURE_HEADER) ?? url.searchParams.get('signature') ?? '';
  if ((!timestamp || !signature) && request.method !== 'GET') {
    try {
      const payload = body ?? (await request.json() as Record<string, unknown>);
      if (!timestamp && typeof payload.timestamp === 'string') timestamp = payload.timestamp;
      if (!signature && typeof payload.signature === 'string') signature = payload.signature;
    } catch {
      // ignore a malformed or empty body
    }
  }
  return { timestamp, signature };
}
