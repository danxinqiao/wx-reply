import { setInstaboxFlag } from './flagship';
import { errorMessage, fetchWithTimeout } from './http';
import { dispatchWorkflow } from './github';
import { readCountdownSeconds } from './scheduler';
import { signedHeaders } from './sign';
import { pushWXInfo } from './supabase';
import { getKey, setKey, OPENID_KEY, TASK_KEY } from './upstash';
import type { Env, TaskSchedulerStub } from './types';

const RESUME_TIMEOUT_MS = 20_000;

export interface Handler20Input {
  env: Env;
  fromUser: string;
  content: string;
  ctx: ExecutionContext;
}

// 返回 null 表示成功且不回复（由调用方回 success）；字符串为要回复给用户的文本。
export async function handle20(input: Handler20Input): Promise<string | null> {
  const { env, fromUser, content, ctx } = input;

  const admin = await getKey(env, OPENID_KEY).catch(() => null);
  if (!admin || admin.trim() !== fromUser) return '无权限';

  const trimmed = content.trim();
  const command = trimmed.split(/\s+/, 1)[0];
  const argument = trimmed.slice(command.length).trim();

  switch (command) {
    case '201':
      return run201(env);
    case '202':
      return run202(env, admin.trim(), argument, ctx);
    case '203':
      return run203(env);
    case '211':
      return run211(env);
    case '212':
      return runFlagSwitch(env, true);
    case '213':
      return runFlagSwitch(env, false);
    default:
      return '未知指令';
  }
}

async function run201(env: Env): Promise<string> {
  if (!env.GITHUB_REPO || !env.WORKFLOW_ID) return '未配置 GitHub 参数';

  try {
    const status = await dispatchWorkflow(env);
    return status === 204 ? '已触发工作流 ✓' : `触发失败：http ${status}`;
  } catch (error) {
    console.error('[20xxx] github dispatch failed', errorMessage(error));
    return `触发失败：${errorMessage(error)}`;
  }
}

async function run202(
  env: Env,
  openid: string,
  argument: string,
  ctx: ExecutionContext,
): Promise<string> {
  if (!isHttpUrl(argument)) return '用法：202 <url>';

  try {
    await setKey(env, TASK_KEY, argument);
  } catch (error) {
    console.error('[20xxx] upstash set failed', errorMessage(error));
    return '保存失败';
  }

  ctx.waitUntil(
    pushWXInfo(
      env,
      openid,
      { title: '创建已完成', content: 'dsh创建完成，回复203查看链接' },
    ).catch((error) => {
      console.error('[20xxx] supabase push failed', errorMessage(error));
    }),
  );

  ctx.waitUntil(
    scheduleReminder(env, openid).catch((error) => {
      console.error('[20xxx] schedule reminder failed', errorMessage(error));
    }),
  );

  return '已保存 ✓';
}

async function scheduleReminder(env: Env, openid: string): Promise<void> {
  const countdown = await readCountdownSeconds(env);
  const id = env.TASK_SCHEDULER.idFromName('dsh-task');
  const stub = env.TASK_SCHEDULER.get(id) as unknown as TaskSchedulerStub;
  await stub.schedule(openid, countdown);
}

async function run203(env: Env): Promise<string> {
  try {
    const value = await getKey(env, TASK_KEY);
    return value ? value : '暂无记录';
  } catch (error) {
    console.error('[20xxx] upstash get failed', errorMessage(error));
    return '读取失败';
  }
}

async function run211(env: Env): Promise<string | null> {
  const base = (env.HOODY_CREATE_URL || '').replace(/\/+$/, '');
  if (!base) return '未配置 HOODY_CREATE_URL';

  // 兼容两种配置：根地址（拼 /instabox/resume）或直接给出完整接口地址。
  const target = base.endsWith('/instabox/resume') ? base : `${base}/instabox/resume`;

  try {
    const response = await fetchWithTimeout(
      target,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...signedHeaders(env.CRON_SECRET),
        },
        body: '{}',
      },
      RESUME_TIMEOUT_MS,
    );

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      console.error('[20xxx] 211 resume failed', response.status, detail);
      return `唤醒失败：http ${response.status}${detail ? ` ${detail}` : ''}`;
    }

    // 成功：hoody-create 已经推送微信消息，这里不回复。
    return null;
  } catch (error) {
    console.error('[20xxx] 211 resume error', errorMessage(error));
    return `唤醒失败：${errorMessage(error)}`;
  }
}

async function runFlagSwitch(env: Env, on: boolean): Promise<string> {
  try {
    await setInstaboxFlag(env, on);
    return `INSTABOX_ALLOW_ACC 已${on ? '开启' : '关闭'} ✓`;
  } catch (error) {
    console.error('[20xxx] flagship flag update failed', errorMessage(error));
    return `修改失败：${errorMessage(error)}`;
  }
}

function isHttpUrl(value: string): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
