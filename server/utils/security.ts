import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { loadConfig } from './config';
import { resolveDataDir } from './data-dir';

/**
 * 从请求头取 Bearer 令牌。
 *
 * 账号体系下令牌只有一个来源：`Authorization: Bearer <token>`。
 * 旧年代的 cookie 与 X-AetherOps-Token 两种通道已移除——留着只会让人
 * 以为还有第二种鉴权入口。浏览器 WebSocket 带不了自定义头，它的令牌
 * 由调用方从 `?token=` 取，那是协议限制，不属于这里。
 */
export function extractBearerToken(headers: Record<string, any>): string {
  const auth = headers.authorization || headers.Authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

export function isLocalHost(host?: string | null): boolean {
  if (!host) return true;
  const raw = String(host).trim().toLowerCase();
  // IPv6 字面量在 Host 头 / URL.host 里一定带方括号（[::1] 或 [::1]:9801），不能按冒号切 ——
  // '[::1]:9801'.split(':')[0] 拿到的是 '['，'::1' 拿到的是 ''，旧写法两种都认不出来。
  // 裸 ::1 只可能来自调用方自己拼的字符串，一并认下。
  const name = raw.startsWith('[')
    ? raw.slice(0, raw.indexOf(']') + 1)
    : (raw.includes('::') ? raw : raw.split(':')[0]);
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(name);
}

export interface OriginCheckOptions {
  /**
   * 写操作（POST / PUT / DELETE / WebSocket 升级）要求请求必须带 Origin。
   *
   * 浏览器在所有非 GET/HEAD 请求上都会发 Origin（同源 POST 也发），所以这个要求不会误伤
   * 浏览器里的正常操作；被拦掉的是 curl / 脚本 / 被诱导的跨站表单。
   * 读操作不能这么要求：浏览器同源 GET 本来就不带 Origin。
   */
  requireOrigin?: boolean;
}

/** 应急出口：收紧后若发现某个宿主被误拦，设 AETHEROPS_REQUIRE_ORIGIN=off 即回到旧行为 */
function originRequired(): boolean {
  const value = String(process.env.AETHEROPS_REQUIRE_ORIGIN || '').toLowerCase();
  return !(value === 'off' || value === 'false' || value === '0');
}

export function isAllowedOrigin(
  origin?: string | string[],
  host?: string | string[],
  options: OriginCheckOptions = {},
): boolean {
  const value = Array.isArray(origin) ? origin[0] : origin;
  const hostValue = Array.isArray(host) ? host[0] : host;
  if (!value) {
    // 无 Origin：读操作放行（浏览器同源 GET 不发它），写操作拒绝
    return !(options.requireOrigin && originRequired());
  }
  let originUrl: URL;
  try {
    originUrl = new URL(value);
  } catch {
    return false;
  }
  if (originUrl.host === hostValue) return true;
  // localhost origin 只在服务自己也监听 loopback 时放行。
  //
  // 旧实现无条件放行任意 localhost origin：受害者机器上任何一个本地页面（另一个 Web 应用的 XSS、
  // 一个随手打开的 html）都能跨站打这个 API。服务只监听 127.0.0.1 时那等价于「本机进程本来就能直连」，
  // 可以接受；服务监听内网 / 公网时不该放行 —— 那正是跨站请求伪造的入口。
  return isLocalHost(originUrl.host) && isLocalHost(hostValue);
}

export function normalizeUploadName(name: string): string {
  const normalized = String(name || '').replace(/\\/g, '/').replace(/\0/g, '');
  const isAbsolute = normalized.startsWith('/');
  const parts = normalized.split('/').filter(part => part && part !== '.' && part !== '..');
  if (!parts.length) throw new Error('Invalid file name');
  return `${isAbsolute ? '/' : ''}${parts.join('/')}`;
}

export function maxUploadBytes(): number {
  // 上限已由 config 层统一解析（含类型纠正），这里只做字节换算与下限保护
  const mb = loadConfig().auth.maxUploadMb;
  return Math.floor((Number.isFinite(mb) && mb > 0 ? mb : 100) * 1024 * 1024);
}

export function safeJoinInside(baseDir: string, ...segments: string[]): string {
  const target = path.resolve(baseDir, ...segments);
  const base = path.resolve(baseDir);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('Path escapes base directory');
  }
  return target;
}

/**
 * 读文件（SFTP / 本地读）时拒掉的路径。
 *
 * 与 monitor.service 的 isSensitiveLogPath 刻意不同：那个拦的是「会被拼进 shell 命令的日志路径」，
 * 所以连整个 /etc 都禁掉；read_file 走 SFTP，不经过 shell，而 /etc/nginx/nginx.conf 这类配置
 * 恰恰是最常要看的东西。所以这里只拦「本身即凭据」的路径，不按目录一刀切。
 *
 * 这些规则只防「模型顺手把私钥读出来贴进对话」，不是权限边界 —— 能开终端的人本来就能 cat。
 *
 * 匹配方式（P2-20）：按**路径段**判定，不再用子串 includes。子串同时造成误杀与绕过：
 *  - 误杀：`/home/dev/notes.txt` 命中 `/dev/`、`my.keyboard.log` 命中 `.key`
 *  - 绕过：`/root/.ssh`（无尾斜杠）压根匹配不上 `/.ssh/`，因为模式里带尾斜杠
 * 改成下面五类规则后仍然宽松：`.ssh` 只在它是完整一段时才算，`/home/dev/` 不是 `/dev`。
 */

/** 从文件系统根开始的敏感前缀（/proc、/sys、/dev、/etc/ssl/private、/etc/shadow…） */
const SENSITIVE_ROOT_PREFIXES: readonly (readonly string[])[] = [
  ['proc'], ['sys'], ['dev'],
  ['etc', 'ssl', 'private'],
  ['etc', 'shadow'], ['etc', 'gshadow'],
  ['etc', 'sudoers'], ['etc', 'sudoers.d'],
];

/** 任意位置出现的敏感目录段：命中即整棵子树拒（家目录下的凭据目录） */
const SENSITIVE_DIR_SEGMENTS: readonly string[] = ['.ssh', '.gnupg', '.aws', '.kube'];

/** 任意位置出现的敏感段序列（两段连续） */
const SENSITIVE_SEGMENT_RUNS: readonly (readonly string[])[] = [
  ['.docker', 'config.json'],
];

/**
 * 敏感文件名：整段精确匹配，或以「名字 + 点」开头。
 * 后者是为了兜住 `id_rsa.bak` / `known_hosts.old` 这类备份 —— 它们和原文件一样敏感。
 */
const SENSITIVE_BASENAMES: readonly string[] = [
  'authorized_keys', 'known_hosts',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  '.npmrc', '.pgpass', '.my.cnf', '.netrc', '.git-credentials',
];

/**
 * 敏感扩展名：只认文件名的结尾或「扩展名 + 点」。
 * `server.key` 与 `server.key.bak` 拦，`my.keyboard.log` 放行。
 */
const SENSITIVE_EXTENSIONS: readonly string[] = ['.pem', '.p12', '.pfx', '.key', '.keystore', '.jks'];

function hasSegmentRun(segments: string[], run: readonly string[]): boolean {
  if (!run.length || segments.length < run.length) return false;
  for (let i = 0; i + run.length <= segments.length; i++) {
    if (run.every((seg, j) => segments[i + j] === seg)) return true;
  }
  return false;
}

export function isSensitiveReadPath(value: string): boolean {
  const normalized = String(value || '').replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length) return false;

  // 1) 根锚定前缀：/dev 是根下的 /dev，/home/dev/x 不是
  for (const prefix of SENSITIVE_ROOT_PREFIXES) {
    if (prefix.every((seg, i) => segments[i] === seg)) return true;
  }
  // 2) 任意位置的敏感目录段
  if (segments.some((seg) => SENSITIVE_DIR_SEGMENTS.includes(seg))) return true;
  // 3) 任意位置的敏感段序列
  if (SENSITIVE_SEGMENT_RUNS.some((run) => hasSegmentRun(segments, run))) return true;
  // 4) 文件名（带备份后缀也算）
  const base = segments[segments.length - 1];
  if (SENSITIVE_BASENAMES.some((name) => base === name || base.startsWith(name + '.'))) return true;
  // 5) 扩展名（带备份后缀也算）
  if (SENSITIVE_EXTENSIONS.some((ext) => base.endsWith(ext) || base.includes(ext + '.'))) return true;
  return false;
}

/**
 * 校验并归一化一个待读取的远端路径。
 *
 * 只接受绝对路径：相对路径会让「读哪个文件」取决于远端 shell 的 cwd，
 * 同一句话在不同会话里指向不同文件，事后连审计都复现不出来。
 */
export function assertReadablePath(value: string): string {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('path is required');
  if (raw.length > 1024) throw new Error('path is too long (max 1024 chars)');
  if (/[\0\r\n]/.test(raw)) throw new Error('path contains control characters');

  const windowsAbsolute = /^[a-zA-Z]:[\\/]/.test(raw);
  const uncAbsolute = raw.startsWith('\\\\');
  if (!windowsAbsolute && !uncAbsolute && !raw.startsWith('/')) {
    throw new Error('path must be absolute (start with "/" or a drive letter)');
  }
  if (!windowsAbsolute && !uncAbsolute && /[*?\[\]{}<>|;&`$()]/.test(raw)) {
    // SFTP 不经过 shell，这些字符本身不构成注入；拦下来是因为它们只可能来自「用户把 shell 通配符
    // 或命令片段写进了路径」，放过去只会换来一个看不懂的 stat 失败。
    throw new Error('path contains shell metacharacters; pass a literal file path');
  }

  const normalized = windowsAbsolute || uncAbsolute
    ? raw.replace(/[\\/]+/g, path.sep)
    : path.posix.normalize(raw);
  if (isSensitiveReadPath(raw) || isSensitiveReadPath(normalized)) {
    throw new Error('access to this path is not allowed (credentials / device files)');
  }
  return normalized;
}

/* ------------------------------------------------------------------ */
/* 本地会话（默认服务器 Shell）的文件操作闸门                            */
/* ------------------------------------------------------------------ */

/**
 * 本地会话的文件操作直接落在**应用自己跑的那台机器**上，与 SSH 分支不同：
 * 远端文件是别人的机器，本地文件是本进程的宿主。所以这里的规则只防两件事，
 * 而不去复刻「只允许家目录」那种会打断日常运维（传文件到 /var/www、/etc/nginx）的白名单：
 *
 *  1. **应用自身的信任根**（任何操作都拒绝）：数据目录里的
 *     `connections.key` / `ai-config.key`（全部 SSH 口令与 AI Key 的 AES 密钥）、
 *     `config.json`（数据库口令）、lite 模式的 `aetherops.db`（登录令牌）。
 *     读到即全账号接管，删掉即全部凭据永久失效。
 *  2. **不可逆的爆炸半径**（仅删除）：拒绝文件系统根、顶层目录、家目录本身、
 *     以及系统目录树（/etc、/usr、/var、C:\Windows …）。递归删除没有撤销键。
 *
 * 这些是纵深防御，不是权限边界：能开本地终端的人本来就能 cat / rm 任何东西。
 * 它的价值在于「文件管理 API / AI 的 read_file」这条**不经过终端、不进审计**的旁路
 * 拿不到应用自身的信任根，也不会因为一次误点把系统删掉。
 */
const LOCAL_PATH_MAX = 1024;

type LocalPathOp = 'read' | 'write' | 'remove';

function normalizeLocalInput(value: string): string {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('path is required');
  if (raw.length > LOCAL_PATH_MAX) throw new Error(`path is too long (max ${LOCAL_PATH_MAX} chars)`);
  if (/[\0\r\n]/.test(raw)) throw new Error('path contains control characters');
  return path.resolve(raw);
}

/**
 * 解析符号链接后的真实路径。
 *
 * 目标不存在（上传新文件、mkdir）时退而解析最近的已存在祖先，再把剩余段拼回去，
 * 这样 `link -> /etc` 这种「父目录是软链」的情况也拦得住。
 */
function resolveRealPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch { /* 不存在或无权访问：退到祖先解析 */ }
  const tail: string[] = [];
  let current = target;
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch { /* 继续向上找 */ }
  }
  return target;
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/** target 是否等于 base 或落在 base 子树内（Windows 下不区分大小写） */
function isInside(target: string, base: string): boolean {
  const t = normalizeForCompare(target);
  const b = normalizeForCompare(base);
  return t === b || t.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** 应用自身数据目录（凭据密钥 / config.json / lite 库 / 会话令牌） */
export function isAppDataPath(target: string): boolean {
  const dirs = [resolveDataDir()];
  try { dirs.push(fs.realpathSync(resolveDataDir())); } catch { /* 目录还不存在 */ }
  return dirs.some((dir) => isInside(target, dir));
}

/** 写入 / mkdir / rename 时拒绝的系统目录树（故意不含 /var 与 C:\Users，不打断部署与多用户目录） */
function protectedTreesForWrite(): string[] {
  if (process.platform === 'win32') {
    const drive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
    return [
      `${drive}\\Windows`,
      `${drive}\\Program Files`,
      `${drive}\\Program Files (x86)`,
      `${drive}\\ProgramData`,
      `${drive}\\Recovery`,
    ];
  }
  return ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/proc', '/run', '/sbin', '/sys', '/usr'];
}

/** 删除比写入更严：递归删除没有撤销键，所以把 /var 与 C:\Users 也算进来 */
function protectedTreesForRemove(): string[] {
  if (process.platform === 'win32') {
    const drive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
    return [...protectedTreesForWrite(), `${drive}\\Users`];
  }
  return [...protectedTreesForWrite(), '/var', '/snap'];
}

/** 目标是否严格位于家目录子树内（不等于家目录本身，且家目录本身不是文件系统根） */
function isStrictlyInsideHome(target: string): boolean {
  const home = os.homedir();
  if (!home) return false;
  let homeReal = home;
  try { homeReal = fs.realpathSync(home); } catch { /* ignore */ }
  for (const base of [home, homeReal]) {
    if (samePath(base, path.parse(base).root)) continue; // HOME=/ 之类的容器环境不适用豁免
    if (samePath(target, base)) return false;
    if (isInside(target, base)) return true;
  }
  return false;
}

function assertLocalPathInternal(value: string, op: LocalPathOp): string {
  const literal = normalizeLocalInput(value);
  const real = resolveRealPath(literal);
  // 字面量与真实路径都要过一遍：软链指向数据目录 / 系统目录的情况靠字面量是看不出来的
  const candidates = samePath(literal, real) ? [literal] : [literal, real];

  for (const candidate of candidates) {
    // 1) 应用自身信任根：读 / 写 / 删一律拒绝
    if (isAppDataPath(candidate)) {
      throw new Error('access to the application data directory is not allowed');
    }

    if (op === 'read') {
      if (isSensitiveReadPath(candidate)) {
        throw new Error('access to this path is not allowed (credentials / device files)');
      }
      continue;
    }

    // 2) 文件系统根：写 / 删都不该发生
    const root = path.parse(candidate).root;
    if (samePath(candidate, root)) {
      throw new Error('refusing to operate on a filesystem root');
    }

    if (op === 'remove') {
      const depth = candidate.slice(root.length).split(path.sep).filter(Boolean).length;
      if (depth < 2) {
        throw new Error('refusing to remove a top-level directory; use the terminal if that is really intended');
      }
      if (samePath(candidate, os.homedir())) {
        throw new Error('refusing to remove the home directory');
      }
    }

    // 3) 系统目录树：家目录子树豁免（那是用户自己的空间）
    if (!isStrictlyInsideHome(candidate)) {
      const trees = op === 'remove' ? protectedTreesForRemove() : protectedTreesForWrite();
      const hit = trees.find((tree) => isInside(candidate, tree));
      if (hit) {
        throw new Error(`refusing to ${op} inside a system directory (${hit})`);
      }
    }
  }

  // 返回真实路径：校验的是它，后续操作也用它，避免「校一套、写另一套」
  return real;
}

/** 本地会话读取（列目录 / 下载 / read_file）：拦数据目录与凭据类路径 */
export function assertLocalReadPath(value: string): string {
  return assertLocalPathInternal(value, 'read');
}

/** 本地会话写入（上传 / mkdir / rename 目标）：拦数据目录与文件系统根 */
export function assertLocalWritePath(value: string): string {
  return assertLocalPathInternal(value, 'write');
}

/** 本地会话删除：写规则 + 顶层目录 / 家目录 / 系统目录树 */
export function assertLocalRemovePath(value: string): string {
  return assertLocalPathInternal(value, 'remove');
}

/* ------------------------------------------------------------------ */
/* 远端会话（SFTP）的文件操作闸门                                        */
/* ------------------------------------------------------------------ */

/**
 * 远端路径与本地路径的差别：远端是**用户自己那台服务器**，能开终端的人本来就能
 * cat / rm 任何东西，所以这里不是权限边界，而是三件事：
 *
 *  1. **输入必须是无歧义的字面绝对路径** —— 「操作了哪个文件」不能取决于远端 shell 的 cwd，
 *     否则审计里记的路径事后复现不出来（与 assertReadablePath 同一条理由）。
 *  2. **读不碰凭据类路径** —— 与 AI 的 read_file 同一套 isSensitiveReadPath。
 *     注入源与 P1-11 相同：AI 会读终端输出、日志、远端文件，这些内容可能被攻击者控制。
 *  3. **递归删除不碰文件系统根与顶层目录** —— SFTP 删除没有撤销键，前端也没有二次确认。
 *
 * 与 assertReadablePath 的两处有意差别：
 *  - 只接受 `/` 开头的 posix 路径。SFTP 路径由**远端**解析，服务端跑在 Windows 上也不该把
 *    分隔符换成本机的 `\`（那会把 `/C:/Users/x` 变成 `C:\Users\x` 再传给 sftp-server）。
 *  - 不拦 shell 元字符。SFTP 不经过 shell，而远端文件名里 `&` `(` `)` 都是合法的，
 *    拦掉等于文件管理器打不开真实存在的文件。uploadFileViaSftp 的 mv 兜底确实会拼 shell，
 *    但那条路已经用 shellQuote 包过。
 */
const REMOTE_PATH_MAX = 1024;

function normalizeRemoteInput(value: string): string {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('path is required');
  if (raw.length > REMOTE_PATH_MAX) throw new Error(`path is too long (max ${REMOTE_PATH_MAX} chars)`);
  if (/[\0\r\n]/.test(raw)) throw new Error('path contains control characters');
  if (!raw.startsWith('/')) {
    throw new Error('path must be absolute (start with "/")');
  }
  // 显式拒绝而不是静默归一：带 .. 时「操作了哪个文件」取决于归一化规则，
  // 而审计记的是原始串 —— 事后没人能复现
  if (raw.split('/').includes('..')) {
    throw new Error('path must not contain ".." segments');
  }
  return path.posix.normalize(raw);
}

/** 远端读取（列目录 / 下载 / readFileHead）：结构校验 + 凭据类路径 */
export function assertRemoteReadPath(value: string): string {
  const normalized = normalizeRemoteInput(value);
  if (isSensitiveReadPath(normalized)) {
    throw new Error('access to this path is not allowed (credentials / device files)');
  }
  return normalized;
}

/**
 * 远端写入（mkdir / rename 目标）：只做结构校验。
 *
 * 刻意不拦凭据类路径：往 `~/.ssh/authorized_keys` 写公钥、轮换 `server.key` 都是正常运维，
 * 用户在终端里本来就能做，文件管理器拦下来只会让人以为功能坏了。
 */
export function assertRemoteWritePath(value: string): string {
  return normalizeRemoteInput(value);
}

/** 远端删除：结构校验 + 拒文件系统根 + 拒顶层目录（与 assertLocalRemovePath 同一口径） */
export function assertRemoteRemovePath(value: string): string {
  const normalized = normalizeRemoteInput(value);
  const depth = normalized.split('/').filter(Boolean).length;
  if (depth === 0) {
    throw new Error('refusing to remove a filesystem root');
  }
  if (depth < 2) {
    throw new Error('refusing to remove a top-level directory; use the terminal if that is really intended');
  }
  return normalized;
}
