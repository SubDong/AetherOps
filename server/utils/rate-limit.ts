/**
 * 速率限制（P2-12）。
 *
 * 四条互相独立的闸门：
 *  1. **口令验证**（登录 / 改密）：IP + 账号双维度，连续失败到阈值就锁一段时间；
 *  2. **自助注册**：按 IP 的令牌桶，防止脚本刷号写库；
 *  3. **上传**：按账号的令牌桶（P0-6 已经管了并发数与体积，这里管「次数」）；
 *  4. **AI**：按账号的令牌桶。
 *
 * 为什么需要：登录口令可以离线爆破（scrypt 单次几十毫秒，够快到能跑字典），上传与 AI 都能被
 * 脚本刷成 DoS —— 三者此前没有任何「每秒能来几次」的限制。
 *
 * 存储是进程内 Map：重启即清零；多实例部署时每个实例各算一份（效果打折，但不会失效）。
 * 不落 Redis 的理由：计数器不需要持久化，而「重启后解除锁定」对被锁的人是好消息。
 * 真要跨实例共享，应该把失败计数写进 users 表 —— 那是另一件事。
 *
 * 阈值写死、不做配置项：限流参数是安全参数，做成配置等于允许把它调成 0（= 关掉）。
 * 要整体关闭用 AETHEROPS_RATE_LIMIT=off。
 */

/** 同一 IP 连续失败这么多次就锁 */
const IP_MAX_FAILURES = 5;
/**
 * 同一账号连续失败这么多次就锁。
 *
 * 比 IP 维度宽松：账号维度是**别人能替你触发**的 —— 攻击者只要知道用户名就能把它锁死，
 * 阈值太低等于给了一个「锁任意账号」的 DoS 口子。10 次仍能挡住单 IP 换着 IP 来的慢速爆破。
 */
const USER_MAX_FAILURES = 10;
/** 失败计数的统计窗口；超窗后重新从 0 数 */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** 触发阈值后的锁定时长 */
const LOCK_MS = 15 * 60 * 1000;

/** 上传：每账号每分钟 30 次（允许突发 30 次，随后每秒补 0.5 个） */
export const UPLOAD_BUCKET = { capacity: 30, refillPerSecond: 0.5 };
/** AI：每账号每分钟 60 次 */
export const AI_BUCKET = { capacity: 60, refillPerSecond: 1 };
/** 自助注册：每 IP 每小时 10 次 */
export const REGISTER_BUCKET = { capacity: 10, refillPerSecond: 10 / 3600 };

/**
 * 计数器条目上限。
 *
 * IP 维度的 key 可被伪造 IP 刷爆，所以必须有上限；超限时淘汰最久未用的四分之一，
 * 而不是「拒绝新增」—— 后者会被攻击者用来把正常用户一起挡在门外。
 */
const MAX_ENTRIES = 10000;
/** 低于这个数量就不做全量过期清理（登录请求频率低，扫一遍的代价可以忽略） */
const PRUNE_THRESHOLD = 200;

export interface RateLimitVerdict {
  allowed: boolean;
  /** allowed=false 时还要等多少秒，直接喂给 Retry-After */
  retryAfterSeconds: number;
  /** 令牌桶里还剩多少；锁定场景不给 */
  remaining?: number;
}

const ALLOWED: RateLimitVerdict = { allowed: true, retryAfterSeconds: 0 };

function disabled(): boolean {
  const value = String(process.env.AETHEROPS_RATE_LIMIT || '').toLowerCase();
  return value === 'off' || value === 'false' || value === '0';
}

/**
 * 写入并维护 LRU 顺序。
 *
 * Map 保持插入序，删掉再塞回去就等于「标记为最近使用」，淘汰时从头取即可，
 * 不需要额外的 touchedAt 字段与排序。
 */
function touch<T>(map: Map<string, T>, key: string, entry: T): void {
  map.delete(key);
  map.set(key, entry);
  if (map.size <= MAX_ENTRIES) return;
  const drop = Math.ceil(MAX_ENTRIES * 0.25);
  let dropped = 0;
  for (const k of map.keys()) {
    if (dropped++ >= drop) break;
    map.delete(k);
  }
}

/* ------------------------------------------------------------------ */
/* 一、口令失败锁定                                                     */
/* ------------------------------------------------------------------ */

interface FailureEntry {
  count: number;
  /** 本轮统计窗口的起点 */
  windowStart: number;
  /** 0 = 未锁定 */
  lockedUntil: number;
}

const failures = new Map<string, FailureEntry>();

function ipKey(ip: string): string {
  return `ip:${String(ip || '').trim() || 'unknown'}`;
}

function userKey(username: string): string {
  return `user:${String(username || '').trim().toLowerCase()}`;
}

function pruneFailures(now: number): void {
  if (failures.size < PRUNE_THRESHOLD) return;
  for (const [key, entry] of failures) {
    const locked = entry.lockedUntil > now;
    const stale = now - entry.windowStart > FAILURE_WINDOW_MS;
    if (!locked && stale) failures.delete(key);
  }
}

/**
 * 口令验证前调用：被锁时直接拒绝，**不要先跑 scrypt**。
 *
 * 被锁的账号连哈希都不该算 —— 一是省 CPU（爆破本身就是拿 CPU 换机会），
 * 二是少给一次「口令对不对」的时序信息。
 */
export function checkPasswordAttempt(ip: string, username: string): RateLimitVerdict {
  if (disabled()) return ALLOWED;
  const now = Date.now();
  pruneFailures(now);

  let retryAfterSeconds = 0;
  for (const key of [ipKey(ip), userKey(username)]) {
    const entry = failures.get(key);
    if (!entry) continue;
    if (entry.lockedUntil > now) {
      retryAfterSeconds = Math.max(retryAfterSeconds, Math.ceil((entry.lockedUntil - now) / 1000));
      continue;
    }
    // 锁已过期且超窗：这条计数作废，下一次失败从头数
    if (now - entry.windowStart > FAILURE_WINDOW_MS) failures.delete(key);
  }

  if (retryAfterSeconds > 0) return { allowed: false, retryAfterSeconds };
  return ALLOWED;
}

/** 口令验证失败后调用。两个维度各记一次，任一维度到阈值即锁。 */
export function recordPasswordFailure(ip: string, username: string): void {
  if (disabled()) return;
  const now = Date.now();
  const targets: Array<[string, number]> = [
    [ipKey(ip), IP_MAX_FAILURES],
    [userKey(username), USER_MAX_FAILURES],
  ];

  for (const [key, limit] of targets) {
    const existing = failures.get(key);
    const expired = !!existing && existing.lockedUntil <= now && now - existing.windowStart > FAILURE_WINDOW_MS;
    // 锁定期内继续失败**不延长**锁定：否则持续爆破能让受害者永远解不开
    const entry: FailureEntry = !existing || expired
      ? { count: 0, windowStart: now, lockedUntil: 0 }
      : existing;
    entry.count += 1;
    if (entry.count >= limit && entry.lockedUntil <= now) {
      entry.lockedUntil = now + LOCK_MS;
    }
    touch(failures, key, entry);
  }
}

/** 口令验证成功后调用：清掉两个维度的计数，否则用户输错几次后正常登录也会被锁。 */
export function clearPasswordFailures(ip: string, username: string): void {
  failures.delete(ipKey(ip));
  failures.delete(userKey(username));
}

/* ------------------------------------------------------------------ */
/* 二、令牌桶                                                           */
/* ------------------------------------------------------------------ */

interface BucketEntry {
  tokens: number;
  updatedAt: number;
}

const buckets = new Map<string, BucketEntry>();

/**
 * 通用令牌桶。
 *
 * @param bucket 桶名（upload / ai / register），与 key 一起构成 Map 的键
 * @param key    限流维度（账号 ID / IP）
 * @param cost   这次消耗几个令牌，默认 1
 */
export function takeToken(
  bucket: string,
  key: string,
  capacity: number,
  refillPerSecond: number,
  cost = 1,
): RateLimitVerdict {
  if (disabled()) return ALLOWED;
  const now = Date.now();
  const mapKey = `${bucket}:${key}`;

  const existing = buckets.get(mapKey);
  const entry: BucketEntry = existing
    ? {
      tokens: Math.min(capacity, existing.tokens + (Math.max(0, now - existing.updatedAt) / 1000) * refillPerSecond),
      updatedAt: now,
    }
    : { tokens: capacity, updatedAt: now };

  if (entry.tokens < cost) {
    const deficit = cost - entry.tokens;
    touch(buckets, mapKey, entry);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(deficit / Math.max(refillPerSecond, 1e-6))),
      remaining: 0,
    };
  }

  entry.tokens -= cost;
  touch(buckets, mapKey, entry);
  return { allowed: true, retryAfterSeconds: 0, remaining: Math.floor(entry.tokens) };
}

/* ------------------------------------------------------------------ */
/* 三、观测与测试                                                       */
/* ------------------------------------------------------------------ */

/** 供验证脚本与排查用：当前占用多少条目（不等于「有多少人被锁」） */
export function rateLimitStats(): { failures: number; buckets: number } {
  return { failures: failures.size, buckets: buckets.size };
}

/** 只给 temp/ 下的验证脚本用：清空全部计数 */
export function resetRateLimitsForTest(): void {
  failures.clear();
  buckets.clear();
}
