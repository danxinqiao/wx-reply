import { errorMessage, fetchWithTimeout } from './http';
import type { Env } from './types';

const FLAG_KEY = 'INSTABOX_ALLOW_ACC';
const FLAGSHIP_API_TIMEOUT_MS = 8_000;

/**
 * 通过 Cloudflare Flagship API 修改 INSTABOX_ALLOW_ACC 的 default_variation。
 * token 与 account id 从 Secrets Store 绑定读取，app id 来自 wrangler.toml [vars]。
 */
export async function setInstaboxFlag(env: Env, on: boolean): Promise<void> {
  const [token, accountId] = await Promise.all([
    env.CF_FLAGSHIP_TEST_TOKEN.get(),
    env.CF_ACCOUNT_ID.get(),
  ]);

  const url =
    `https://api.cloudflare.com/client/v4/accounts/${accountId}` +
    `/flagship/apps/${env.FLAGSHIP_APP_ID}/flags/${FLAG_KEY}`;

  const response = await fetchWithTimeout(
    url,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ default_variation: on ? 'on' : 'off' }),
    },
    FLAGSHIP_API_TIMEOUT_MS,
  );

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    throw new Error(`flagship http ${response.status}${detail ? ` ${detail}` : ''}`);
  }

  console.log('[flagship] set', FLAG_KEY, on ? 'on' : 'off');
}
