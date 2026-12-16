import { WEB_PLAYER_PREFIX, WEB_TOKEN_PATTERN } from '../../client/assets/scripts/online/protocol';

/**
 * Who is calling the room function. A mini game caller is its WeChat openid, which WeChat fills in and the
 * request cannot change. A web page calls without a WeChat login (未登录模式), so WeChat names no user;
 * instead the browser keeps a secret random token and sends it with every request. Its hash becomes the
 * player's id, so only that browser can act for that seat, and the stored id never reveals the token.
 * Returns null when the caller can be neither.
 */
export function callerId(openid: string | undefined, event: unknown, sha256Hex: (text: string) => string): string | null {
  if (typeof openid === 'string' && openid !== '') return openid;
  const token = typeof event === 'object' && event !== null ? (event as Record<string, unknown>).webToken : undefined;
  if (typeof token !== 'string' || !WEB_TOKEN_PATTERN.test(token)) return null;
  return WEB_PLAYER_PREFIX + sha256Hex(token).slice(0, 40);
}

/** Web players have no inbox to watch: their pages poll instead. */
export function isWebPlayer(id: string): boolean {
  return id.startsWith(WEB_PLAYER_PREFIX);
}
