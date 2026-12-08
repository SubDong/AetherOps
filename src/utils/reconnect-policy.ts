/**
 * 终端 WebSocket 的重连预算。
 *
 * 单独放一个文件是为了能在 Node 里直接跑验证（本机没有可用的浏览器自动化）：
 * 组件只负责「把 close code 传进来、把结果用出去」，预算怎么算、什么时候该停都在这里。
 *
 * 两种故障必须分开算，否则数据库抖一下终端就永久掉线：
 * - 普通断开（SSH 挂了、网络断了、服务端优雅关闭 1012）：5 次指数退避，
 *   2 + 3 + 4.5 + 6.75 + 10.1 ≈ 26 秒内给结论 —— 连不上就是连不上，早点告诉用户。
 * - 1011 = 鉴权后端不可用（server.js 在 MySQL / Redis 查不到账号状态时 close 1011）：
 *   令牌没坏、用户也没被登出，只是这一刻查不了。数据库抖动几十秒是常态，
 *   和普通断开共用那 5 次预算的话，26 秒就用光了，之后即使恢复也不再连，
 *   用户看到的是「终端永久掉线」，只能手动重连。所以单独计数、单独给 12 次，
 *   并把单次延迟封顶 30 秒（不封顶第 10 次已排到两分钟之后，等于不再重连），
 *   累计约 3.6 分钟。
 */

/**
 * 鉴权后端不可用时 server.js 关闭 WebSocket 的 code。
 * 1008（令牌无效 / 无权限）不是这一类：令牌不会自己变有效，重连只是白等，
 * 仍走普通预算；1012（服务端优雅关闭）同理。
 */
export const WS_CLOSE_AUTH_UNAVAILABLE = 1011;

/** 普通断开最多重连几次 */
export const MAX_RECONNECT_ATTEMPTS = 5;
/** 鉴权后端不可用最多重连几次 */
export const MAX_AUTH_UNAVAILABLE_ATTEMPTS = 12;
/** 基础延迟 2 秒 */
export const RECONNECT_BASE_DELAY = 2000;
/** 每次乘 1.5 */
export const RECONNECT_GROWTH = 1.5;
/** 1011 的单次延迟上限 */
export const AUTH_UNAVAILABLE_MAX_DELAY = 30000;

export interface ReconnectDecision {
  /** false = 预算耗尽，调用方应停止重连并告知用户 */
  retry: boolean;
  /** 本次重连前要等多久（毫秒）；retry 为 false 时无意义 */
  delay: number;
  /** 即将进行的第几次尝试（从 1 起）；retry 为 false 时是已用掉的次数 */
  attempt: number;
  /** 这条预算的上限 */
  limit: number;
  /** 这次是按「鉴权后端不可用」算的预算 */
  authUnavailable: boolean;
}

/** IPC 适配器的 close 事件没有 code，Electron 宿主因此永远走普通预算 */
export function isAuthUnavailableClose(code: number | undefined | null): boolean {
  return code === WS_CLOSE_AUTH_UNAVAILABLE;
}

/** 计数只可能是整数，但调用方传进 NaN / 负数时按「没用过」算，不要把 NaN 排进 setTimeout */
function normalizeAttempts(attemptsUsed: number): number {
  if (!Number.isFinite(attemptsUsed)) return 0;
  return Math.max(0, Math.floor(attemptsUsed));
}

/** 第 attemptsUsed 次用掉之后，再重连要等多久 */
export function reconnectDelay(attemptsUsed: number, authUnavailable = false): number {
  const raw = RECONNECT_BASE_DELAY * Math.pow(RECONNECT_GROWTH, normalizeAttempts(attemptsUsed));
  return authUnavailable ? Math.min(raw, AUTH_UNAVAILABLE_MAX_DELAY) : raw;
}

/**
 * 决定要不要再连一次。
 *
 * attemptsUsed 必须传**对应那条预算**的计数：authUnavailable 时传 1011 专用计数，
 * 否则传普通计数。两条预算互不消耗 —— 1011 期间不占用普通断开的 5 次机会，
 * 反过来也一样，否则一次数据库抖动会把「SSH 真的挂了」的重连机会吃光。
 */
export function decideReconnect(authUnavailable: boolean, attemptsUsed: number): ReconnectDecision {
  const used = normalizeAttempts(attemptsUsed);
  const limit = authUnavailable ? MAX_AUTH_UNAVAILABLE_ATTEMPTS : MAX_RECONNECT_ATTEMPTS;
  if (used >= limit) {
    return { retry: false, delay: 0, attempt: used, limit, authUnavailable };
  }
  return {
    retry: true,
    delay: reconnectDelay(used, authUnavailable),
    attempt: used + 1,
    limit,
    authUnavailable,
  };
}

/** 整条 1011 预算能撑多久（毫秒）：文档与验证里引用，避免手算对不上 */
export function authUnavailableBudgetMs(): number {
  let total = 0;
  for (let i = 0; i < MAX_AUTH_UNAVAILABLE_ATTEMPTS; i++) total += reconnectDelay(i, true);
  return total;
}

/** 整条普通预算能撑多久（毫秒） */
export function normalBudgetMs(): number {
  let total = 0;
  for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) total += reconnectDelay(i, false);
  return total;
}
