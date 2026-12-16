import { RoomRequest, RoomResponse } from '../../client/assets/scripts/online/protocol';
import type { RoomTransport } from './online-session';

/**
 * 网页联机用的微信云开发环境：和小游戏同一个环境、同一个 room 云函数，所以网页玩家和小游戏玩家可以进同一个房间。
 * 两个都留空时网页版不显示联机入口。也可以在构建时用环境变量 VITE_WX_APPID / VITE_WX_ENV 提供。
 */
export const WEB_CLOUD = {
  /** 小游戏的 AppID（云开发环境属于它），例如 'wx0123456789abcdef'。 */
  appId: (import.meta.env.VITE_WX_APPID as string | undefined) || '',
  /** 云开发环境 ID，例如 'cloud1-0g1a2b3c4d5e6f7g'。 */
  envId: (import.meta.env.VITE_WX_ENV as string | undefined) || '',
  /** 微信云开发 Web SDK（未登录模式）。 */
  sdkUrl: 'https://web-9gikcbug35bad3a8-1304825656.tcloudbaseapp.com/sdk/1.4.0/cloud.js',
};

/** The part of the WeChat Web SDK this page uses. */
interface WebCloud {
  init(): Promise<unknown>;
  callFunction(options: { name: string; data: unknown }): Promise<{ result: unknown }>;
}

declare global {
  interface Window {
    cloud?: { Cloud: new (options: { identityless: true; resourceAppid: string; resourceEnv: string }) => WebCloud };
    /** A stand-in for the cloud, for local tests with several browser pages sharing one room store. */
    __4a4Transport?: RoomTransport;
  }
}

const TOKEN_KEY = '4a4.webToken';

/**
 * This browser's secret player token. The room function knows a web player only by it (the page runs without
 * a WeChat login), so it never leaves this browser except inside requests to the room function.
 */
export function webToken(): string {
  try {
    const stored = window.localStorage.getItem(TOKEN_KEY);
    if (stored !== null && /^[0-9a-f]{32}$/.test(stored)) return stored;
  } catch {
    // Storage blocked: a fresh token per page load still works for one visit.
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const token = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // See above.
  }
  return token;
}

export function onlineAvailable(): boolean {
  return window.__4a4Transport !== undefined || (WEB_CLOUD.appId !== '' && WEB_CLOUD.envId !== '');
}

function loadScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`could not load ${url}`));
    document.head.append(script);
  });
}

let ready: Promise<RoomTransport> | null = null;

/** The room function through the WeChat Web SDK in 未登录模式; loaded on first use and shared afterwards. */
export function webTransport(): Promise<RoomTransport> {
  if (window.__4a4Transport !== undefined) return Promise.resolve(window.__4a4Transport);
  ready ??= (async (): Promise<RoomTransport> => {
    if (window.cloud === undefined) await loadScript(WEB_CLOUD.sdkUrl);
    if (window.cloud === undefined) throw new Error('WeChat Web SDK did not load');
    const cloud = new window.cloud.Cloud({ identityless: true, resourceAppid: WEB_CLOUD.appId, resourceEnv: WEB_CLOUD.envId });
    await cloud.init();
    const token = webToken();
    return {
      async call(request: RoomRequest): Promise<RoomResponse> {
        const response = await cloud.callFunction({ name: 'room', data: { ...request, webToken: token } });
        return response.result as RoomResponse;
      },
      watch() {
        // A page without a WeChat login cannot read its inbox, so the session polls instead.
        throw new Error('no realtime inbox on the web');
      },
    };
  })();
  // A failed start (offline, SDK blocked) can be retried on the next tap.
  ready.catch(() => { ready = null; });
  return ready;
}
