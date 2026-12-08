import { Client, type ClientChannel } from 'ssh2';
import * as crypto from 'crypto';
import { ConnectionService } from './connection.service';
import { ConnectionEntity } from '../model/connection.entity';
import { spawn, type ChildProcess } from 'child_process';
import { execSync } from 'child_process';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { shellQuote } from '../utils/shell';
import {
  assertLocalReadPath,
  assertLocalWritePath,
  assertLocalRemovePath,
  assertRemoteReadPath,
  assertRemoteWritePath,
  assertRemoteRemovePath,
} from '../utils/security';
import { stripAnsiEscapes } from '../utils/ansi';
import { assertServerShellPassword } from './server-shell.service';
import { listSessionMeta, upsertSessionMeta, deleteSessionMeta } from '../db/repositories/session.repo';
import {
  PROBE_SCRIPT,
  WINDOWS_PROBE_SCRIPT,
  detectFamily,
  localFamily,
  readSections,
  renderEnvInfo,
  scriptFor,
  scriptForWindowsWith,
} from '../utils/os-detect';
import type { OsFamily } from '../utils/os-detect';

// 尝试加载 node-pty，如果可用则使用 PTY 模式
let nodePty: any = null;
try {
  nodePty = require('node-pty');
} catch (e) {
  console.warn('[SSH] node-pty 不可用，默认服务器 Shell 将使用降级模式（无 PTY）');
}

/**
 * 会话接口（统一 SSH 和本地 shell）
 */
interface TerminalSession {
  id: string;
  connectionId: string;
  type: 'ssh' | 'local';
  name: string;
  // SSH 特有
  client?: Client;
  stream?: ClientChannel;
  // 本地 shell: node-pty 实例
  pty?: any;
  // 本地 shell 降级: child_process
  childProcess?: ChildProcess;
  createdAt: Date;
  /** 实时跟踪的当前工作目录（通过解析 cd 命令维护 + 后台 /proc 刷新） */
  cwd?: string;
  /** cwd 最后一次被成功解析的时间戳（用于判断缓存是否过期） */
  cwdAt?: number;
  /** 缓存的 cwd 是否可信（false = 只是「唯一读得到的进程」推断值，如 sudo su 后的登录 shell） */
  cwdReliable?: boolean;
  /** 未提交的输入行缓冲（xterm 逐字符发送，需累积成完整命令行才能解析 cd） */
  inputBuffer?: string;
  /** 累积的终端输出缓冲（供 Agent 的 read_terminal / shell.read 读取当前屏幕内容，避免空闲时抓不到输出） */
  outputBuffer?: string;
  /** 远端交互式 shell 的 PID（用于 /proc/<pid>/cwd 精确读取当前目录，不影响终端） */
  shellPid?: number;
  /** 复用的 SFTP 实例（每个会话只建一次，避免 channel 泄漏） */
  sftp?: any;
  /** 后台刷新 CWD 的防抖定时器 */
  cwdRefreshTimer?: NodeJS.Timeout;
  /** 上次后台刷新 CWD 的时间戳 */
  lastCwdRefreshAt?: number;
  /** 是否正在刷新 CWD（避免并发 exec） */
  cwdRefreshing?: boolean;
}

/**
 * CWD 缓存有效期：超过该时长没能再次成功解析目录，缓存即视为不可信。
 * 后台刷新在终端静默 700ms 后就会跑，正常情况下 cwd 时间戳远新于此值。
 */
const CWD_CACHE_TTL = 120000;

/**
 * cd 跟踪值的保护期：这段时间内后台探测结果不会覆盖它（见 refreshCwd）。
 */
const CWD_TRACK_GRACE = 5000;

/**
 * 后台 CWD 刷新的最小间隔：目录刚解析过就跳过，避免频繁 exec 占用 SSH channel。
 */
const CWD_REFRESH_MIN_INTERVAL = 15000;

/**
 * 无会话（一次性）通道的握手超时。
 * connect 配置里的 30s 是给「有人正盯着的终端」用的；后台采集每分钟一轮，
 * 不能有一台机器连不上就卡住 30 秒，否则同一轮里其它主机全被耽误。
 */
const ONESHOT_HANDSHAKE_TIMEOUT_MS = 12000;

/** 连接 → 系统家族的缓存有效期：操作系统不会在两次采集之间变，换目标地址靠缓存键自行失效 */
const CONNECTION_FAMILY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 远端进程探测脚本（通过独立 exec 通道执行，不会向交互式终端写入任何内容）。
 *
 * 输出格式（每行一条，可能 0~2 行）：
 *   SHELL:<pid>:<cwd>   本会话的交互式 shell
 *   XFER:<pid>:<cwd>    本会话正在运行的 rz/sz 进程（rz 的 cwd 即文件将写入的目录）
 *   NOCWD:<kind>:<pid>:<pri>:<dep>
 *                       属于本会话、但 cwd 读不到（sudo su 后属主变了，需要 ptrace 权限）。
 *                       出现即表示本次探测结果不可信，必须换用交互式 shell 探测。
 *
 * 设计要点：
 *   1) 只认与本 exec 通道同源（祖先链命中同一个 sshd 会话进程）的候选，
 *      避免同一台机器开多个标签页时串台读到别的终端目录；
 *   2) 排除 exec 通道自身、其祖先、以及**它的所有子孙进程**（见 is_exec_tree）——
 *      命令替换 $(...)/管道 fork 出的子 shell 与父进程同名、深度更大、cwd 恒为 $HOME，
 *      若不过滤就会被「最深优先」选中，这正是"文件被传到家目录"的根因；
 *   3) 不使用 exec 通道的 pwd 兜底，探测不到就返回空，宁可让用户手填。
 */
const SESSION_PROBE_SCRIPT = [
  'self=$$',
  // 无 /proc 的远端（macOS / BSD）：改用 lsof 读取 shell 的 cwd
  'if [ ! -d /proc ]; then',
  '  for cand in $(ps -eo pid=,ppid=,comm= 2>/dev/null | awk \'$3 ~ /^(bash|zsh|sh|fish|dash|ksh|ksh93|mksh|tcsh|csh)$/ {print $1":"$2}\'); do',
  '    pid=${cand%%:*}',
  '    pp=${cand##*:}',
  // 排除 exec 通道自身及其子进程：它们的 cwd 恒为 $HOME
  '    [ "$pid" = "$self" ] && continue',
  '    [ "$pp" = "$self" ] && continue',
  '    d=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n "s/^n//p" | head -n 1)',
  '    case "$d" in /*) echo "SHELL:$pid:$d"; break;; esac',
  '  done',
  '  exit 0',
  'fi',
  'ppid_of() { sed -n "s/^PPid:[[:space:]]*//p" "/proc/$1/status" 2>/dev/null | head -n 1; }',
  'name_of() { sed -n "s/^Name:[[:space:]]*//p" "/proc/$1/status" 2>/dev/null | head -n 1; }',
  'cwd_of() { readlink "/proc/$1/cwd" 2>/dev/null; }',
  // 收集 exec 通道自身的进程链（self + 祖先），这些必须排除
  'self_chain=" $self "',
  'p=$self',
  'i=0',
  'while [ $i -lt 12 ]; do',
  '  p=$(ppid_of "$p")',
  '  case "$p" in ""|0|1) break;; esac',
  '  self_chain="$self_chain$p "',
  '  i=$((i+1))',
  'done',
  // 是否属于 exec 通道自己的进程树（self 及其子孙）。
  // 只认 self 本身：self 的祖先（sshd 会话进程）是与交互式 shell 共享的，
  // 拿它们做判定会把真正的交互式 shell 也一起排除掉。
  'is_exec_tree() {',
  '  _et=$1',
  '  [ "$_et" = "$self" ] && return 0',
  '  _j=0',
  '  while [ $_j -lt 12 ]; do',
  '    _et=$(ppid_of "$_et")',
  '    case "$_et" in ""|0|1) break;; esac',
  '    [ "$_et" = "$self" ] && return 0',
  '    _j=$((_j+1))',
  '  done',
  '  return 1',
  '}',
  // 最近的 sshd 会话祖先：用于把候选限定在本 SSH 会话内
  'sshd_anc=""',
  'for q in $self_chain; do',
  '  n=$(name_of "$q")',
  '  case "$n" in sshd*) sshd_anc="$q"; break;; esac',
  'done',
  // 返回值即优先级：2 = 与 sshd 会话同源（最准），1 = 仅 stdin 是 tty（tmux/su 等兜底），0 = 不匹配
  // pri_src 记录判定依据：chain=进程链命中 / tty=stdin 是 tty / unknown=读不到（权限不足）
  'match_pri() {',
  '  pid=$1',
  '  pri_src=""',
  '  if [ -n "$sshd_anc" ]; then',
  '    q=$pid; j=0',
  '    while [ $j -lt 12 ]; do',
  '      q=$(ppid_of "$q")',
  '      case "$q" in ""|0|1) break;; esac',
  '      [ "$q" = "$sshd_anc" ] && { pri_src=chain; return 2; }',
  '      j=$((j+1))',
  '    done',
  '  fi',
  '  tty=$(readlink "/proc/$pid/fd/0" 2>/dev/null)',
  '  case "$tty" in /dev/pts/*|/dev/tty*|/dev/console) pri_src=tty; return 1;; esac',
  '  pri_src=unknown',
  '  return 0',
  '}',
  // 进程深度（到 PID 1 的层数）：多个候选时取最深的那个。
  // 用户的登录 shell 可能只是外层进程（tmux/byobu/su 后真正交互的是它的子孙），
  // 最内层的 shell 才是用户实际在执行命令的地方。
  'depth_of() {',
  '  d=0; q=$1',
  '  while [ $d -lt 20 ]; do',
  '    pp=$(ppid_of "$q")',
  '    case "$pp" in ""|0|1) break;; esac',
  '    q=$pp; d=$((d+1))',
  '  done',
  '  echo $d',
  '}',
  'best_shell=""; best_shell_key=0',
  'best_xfer=""; best_xfer_key=0',
  'for pid in $(ls /proc 2>/dev/null | grep -E "^[0-9]+$"); do',
  '  n=$(name_of "$pid")',
  '  case "$n" in',
  '    bash|sh|zsh|fish|dash|ksh|ksh93|mksh|tcsh|csh|ash|busybox) kind=shell;;',
  '    rz|sz|lrz|lsz|lrzsz) kind=xfer;;',
  '    *) continue;;',
  '  esac',
  // 先按名字过滤再判定，避免为每个进程都走一遍祖先链（省掉大量 fork）
  '  is_exec_tree "$pid" && continue',
  '  case "$self_chain" in *" $pid "*) continue;; esac',
  '  match_pri "$pid"',
  '  pri=$?',
  // sshd 会话祖先未知时无法用进程链判定，fd/0 又因权限读不到的候选按「可能同源」处理，
  // 否则 sudo su / su 之后会直接漏掉用户真正在用的那个 shell。
  '  if [ "$pri" = 0 ] && [ -z "$sshd_anc" ] && [ "$pri_src" = unknown ]; then pri=1; fi',
  '  [ "$pri" = 0 ] && continue',
  '  dep=$(depth_of "$pid")',
  '  c=$(cwd_of "$pid")',
  // cwd 读不到：sudo su / su 到别的用户后，/proc/<pid>/cwd 需要 ptrace 权限。
  // 必须上报而不是静默丢弃 —— 否则服务端会把唯一读得到的登录 shell 当成可信答案。
  '  if [ -z "$c" ]; then echo "NOCWD:$kind:$pid:$pri:$dep"; continue; fi',
  '  key=$((pri * 100 + dep))',
  '  echo "CAND:$kind:$pid:$c:$pri:$dep"',
  '  if [ "$kind" = shell ]; then',
  '    if [ "$key" -gt "$best_shell_key" ]; then best_shell="$pid:$c"; best_shell_key=$key; fi',
  '  else',
  '    if [ "$key" -gt "$best_xfer_key" ]; then best_xfer="$pid:$c"; best_xfer_key=$key; fi',
  '  fi',
  'done',
  '[ -n "$best_shell" ] && echo "SHELL:$best_shell"',
  '[ -n "$best_xfer" ] && echo "XFER:$best_xfer"',
  'exit 0',
].join('\n');

/** Session 元数据（用于在 server 端持久化 tab 信息） */
interface SessionMetadata {
  sessionId: string;
  /** 归属账号：列表、重命名、删除、文件操作都按它过滤 */
  ownerId: string;
  connectionId: string;
  type: 'ssh' | 'local';
  name: string;
  createdAt: Date;
  systemContext?: string;
}

/** 会话信息（用于返回给前端） */
export interface SessionInfo {
  sessionId: string;
  connectionId: string;
  type: 'ssh' | 'local';
  name: string;
  createdAt: Date;
  systemContext?: string;
}

/** 一次文件传输的审计记录（上传/下载都归到 tool=file-transfer 这一类） */
export interface TransferAuditRecord {
  ownerId: string;
  sessionId: string;
  sessionName: string;
  connectionId: string;
  direction: 'upload' | 'download';
  path: string;
  bytes: number;
  durationMs: number;
  ok: boolean;
  error: string;
}

export type TransferAuditLogger = (record: TransferAuditRecord) => void;

/** 传输类审计的 tool 固定值：管理员拉「只看传输记录」时按它过滤 */
export const TRANSFER_AUDIT_TOOL = 'file-transfer';

/** 远程文件信息（用于文件管理面板） */
export interface RemoteFileInfo {
  name: string;
  /** 完整路径 */
  path: string;
  size: number;
  /** 修改时间（毫秒时间戳） */
  mtime: number;
  atime: number;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  /** 数字权限位（如 0o755） */
  mode: number;
  /** ls -l 风格权限字符串（如 'rwxr-xr-x'） */
  permissions: string;
  owner: string;
  group: string;
}

/**
 * 提示符行特征：写进交互式终端抓回显时，shell 会在每段输出前后把提示符也打出来。
 * 只认这几类固定形状，普通数据行（`- Memory: 16 GB`、`MemTotal: ...`）一律保留。
 */
const PROMPT_LINE_RES = [
  // user@host:/path$ cmd 、 root@dev ~ # 、 [user@host ~]$
  /^[\w.-]+@[\w.-]+(?::\S*)?\s*(?:\][\s]*)?[#$>]\s?/,
  // PS C:\Users\admin> 、 C:\>
  /^(?:PS\s+)?[A-Za-z]:\\\S*>\s?/,
  // bash-5.1$ 、 sh-4.4# 、 msh 、 ohos_arm64:/ #
  /^(?:[a-z]+-[\d.]+[#$>]|[\w.-]+:\/\s*[#$>])[\s$#>]*$/,
  // 光剩一个提示符符尾
  /^[#$>]$/,
];

/**
 * 去掉回显里的提示符行，让 readSections 只看得到真正的输出。
 */
function stripPromptLines(raw: string): string {
  return String(raw || '')
    .split(/\r?\n/)
    .filter((line) => {
      const text = line.trim();
      if (!text) return true;
      return !PROMPT_LINE_RES.some((re) => re.test(text));
    })
    .join('\n');
}

/**
 * 无会话的一次性通道：连一次、跑几条命令、然后断开。
 * 只给后台采集这类「不需要人看输出」的场景用，不是终端会话的替代品。
 */
export interface OneShotChannel {
  /** 在该通道上跑一条命令（独立 exec 通道，不碰任何交互式终端） */
  exec: (command: string, timeoutMs?: number) => Promise<string>;
  /** 断开连接。必须调用，否则 sshd 侧的登录会话会一直挂着 */
  close: () => void;
}

/**
 * 终端会话管理服务
 * 支持 SSH 远程连接和默认服务器 Shell
 */
export class SSHService {
  private sessions: Map<string, TerminalSession> = new Map();
  private sessionMetadata: Map<string, SessionMetadata> = new Map();
  private connectionService: ConnectionService;
  private outputListeners: Map<string, (data: string) => void> = new Map();
  /** SSH 会话 MOTD 捕获 Promise（连接后自动后台采集） */
  private pendingMOTDCaptures: Map<string, Promise<string>> = new Map();
  /** 会话 → 识别出的系统家族：探一次就记住，Windows 探测要起 PowerShell，不能每轮都探 */
  private osFamilies = new Map<string, OsFamily>();
  /** 连接（含目标地址）→ 识别出的系统家族：无会话通道没有 sessionId 可用 */
  private connectionFamilies = new Map<string, { family: OsFamily; at: number }>();
  /** 进行中的家族探测：面板与 AI 同时发问时只探一次 */
  private osFamilyProbes = new Map<string, Promise<OsFamily>>();
  /** 是否曾在本实例创建过 session（用于区分主进程/渲染进程实例，仅主进程实例执行定时清理） */
  private hasCreatedSession: boolean = false;
  /**
   * 本实例创建过的会话 id。
   *
   * 僵尸清理只允许动这批：sessions 表可能被多个实例共用（同一台机器开两个服务、
   * 或者另一台机器连同一个库），别的实例正在用的终端在本进程的 sessions 里当然找不到，
   * 按「库里所有没有句柄的行」去删就会把对端的活会话删掉。
   */
  private createdSessionIds: Set<string> = new Set();
  /** 定时清理僵尸 session 的定时器 */
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** 「库里有 0 行、内存里还有活会话」这条告警的上次打印时间（节流用） */
  private lastMetaLostLog = 0;
  /** 正在建立中的 SFTP 连接（避免并发重复创建） */
  private sftpPromises: Map<string, Promise<any>> = new Map();
  /** 传输审计写入器：由 index.ts 注入，本模块不依赖 audit.service 的实例 */
  private transferLogger: TransferAuditLogger | null = null;

  constructor(connectionService: ConnectionService) {
    this.connectionService = connectionService;
    this.startPeriodicCleanup();
  }

  /**
   * 从 MySQL 载入 session 元数据。
   * 原先在构造函数里同步读 sessions.json，落表后必须等库就绪，
   * 所以拆出 init()，由 initServices() 在 request 之前 await 完成。
   */
  async init(): Promise<void> {
    await this.loadSessionsFromDb();
  }

  /**
   * 「默认服务器 Shell」的口令门禁。
   *
   * 抽成方法是因为有两条入口会在服务端主机上起 shell：虚拟连接 `__local__`，
   * 以及库里历史遗留的 `type='local'` 行。两条必须过同一道门，
   * 否则旧数据就是一条现成的绕过路径。
   *
   * 校验必须发生在任何进程创建之前——先给口令再开机，不能反过来。
   * 口令在链路上是密文（前端 src/utils/transport-crypto.ts），先解开再比对。
   */
  private async requireServerShellPassword(options?: { serverShellPassword?: string }): Promise<void> {
    // 判定与错误码在 server-shell.service 里只写一份：本地日志监控也走同一个门禁，
    // 两处各写一遍迟早会分叉（这正是 P1-7 出现的原因）。
    await assertServerShellPassword(options?.serverShellPassword);
  }

  /**
   * 创建会话（自动判断 SSH 或默认服务器 Shell）
   */
  async createSession(sessionId: string, connectionId: string, cols: number = 80, rows: number = 24, name?: string, onLog?: (msg: string) => void, ownerId: string = '', options?: { serverShellPassword?: string; clearScreen?: boolean }): Promise<TerminalSession> {
    // 标记本实例曾创建过 session（用于定时清理判断）
    this.hasCreatedSession = true;
    // 先进册再建：即使建到一半失败，最坏也只是多删一条本来就不存在的行
    this.createdSessionIds.add(sessionId);
    // 如果已存在同 ID 的会话，先关闭；但别人的 sessionId 不能被覆盖
    if (this.sessions.has(sessionId) || this.sessionMetadata.has(sessionId)) {
      const existingOwner = this.sessionMetadata.get(sessionId)?.ownerId;
      if (existingOwner && existingOwner !== ownerId) {
        throw new Error('会话 ID 已被占用');
      }
      this.closeSession(sessionId);
    }

    // 默认服务器 Shell 使用特殊 connectionId
    if (connectionId === '__local__') {
      await this.requireServerShellPassword(options);
      const localConn: ConnectionEntity = {
        id: '__local__',
        name: name || '默认服务器 Shell',
        type: 'local',
        host: '',
        port: 22,
        username: '',
        authType: 'password',
        shell: '',
        terminal: { cols: 80, rows: 24, fontSize: 14, fontFamily: '', theme: 'dark', cursorStyle: 'block' },
        options: {},
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const localSession = await this.createLocalSession(sessionId, connectionId, localConn, cols, rows, name, onLog, options?.clearScreen !== false);
      // 保存 session 元数据到 server 端
      this.sessionMetadata.set(sessionId, {
        sessionId,
        ownerId,
        connectionId,
        type: localSession.type,
        name: localSession.name,
        createdAt: localSession.createdAt,
        systemContext: this.collectLocalSystemInfo(),
      });
      await this.persistSession(sessionId);
      return localSession;
    }

    const connection = await this.connectionService.getConnectionById(ownerId, connectionId);
    if (!connection) {
      throw new Error('连接配置不存在');
    }

    let session: TerminalSession;
    if (connection.type === 'local') {
      // 库里历史遗留的 type='local' 行（新建/编辑已不再接受该类型，见 connection.repo.ts）。
      // 它同样是在服务端主机上起 shell，必须过同一道口令门禁，否则旧数据就是现成的绕过口。
      await this.requireServerShellPassword(options);
      session = await this.createLocalSession(sessionId, connectionId, connection, cols, rows, name, onLog, options?.clearScreen !== false);
    } else {
      session = await this.createSSHSession(sessionId, connectionId, connection, cols, rows, name, onLog);
    }

    // 保存 session 元数据（SSH 会话的 systemContext 通过 MOTD 自动采集）
    this.sessionMetadata.set(sessionId, {
      sessionId,
      ownerId,
      connectionId,
      type: session.type,
      name: session.name,
      createdAt: session.createdAt,
      systemContext: session.type === 'local' ? this.collectLocalSystemInfo() : '',
    });
    await this.persistSession(sessionId);

    // SSH 会话：后台自动捕获 MOTD 作为系统信息
    if (session.type === 'ssh') {
      // Skip MOTD capture for startup script sessions (jump host) - system info collected on demand
      if (!connection.startupScript?.trim()) {
        this.startMOTDCapture(sessionId);
      } else {
        console.log(`[SSH] Skipping MOTD capture for jump host session ${sessionId}, will collect on demand`);
      }
    }

    return session;
  }

  /**
   * 创建默认服务器 Shell 会话（优先使用 node-pty，降级使用 child_process.spawn）
   *
   * clearScreen=false 用于「刷新页面后恢复 tab」：启动时那条 cls 会把前端刚回放的
   * 历史抹掉，看起来就像什么都没恢复。
   */
  private createLocalSession(sessionId: string, connectionId: string, connection: ConnectionEntity, cols: number, rows: number, name?: string, onLog?: (msg: string) => void, clearScreen: boolean = true): Promise<TerminalSession> {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };
    return new Promise<TerminalSession>((resolve, reject) => {
      try {
        const sessionName = name || connection.name || '默认服务器 Shell';
        const shell = this.resolveLocalShell(connection);
        const homeDir = os.homedir();
        log(`启动默认服务器 Shell: ${shell}`);

        // 构建干净的 Shell 环境（过滤掉 Node.js / npm 相关变量，避免 nvm 等工具警告）
        const cleanEnv = this.buildShellEnv(cols, rows);

        // 优先使用 node-pty（支持真正的 PTY，有回显、提示符、颜色等）
        if (nodePty) {
          try {
            const isWindows = process.platform === 'win32';
            
            // Windows: 设置 UTF-8 代码页环境变量，避免中文乱码
            if (isWindows) {
              cleanEnv.CHCP = '65001';
            }
            
            const ptyProcess = nodePty.spawn(shell, 
              isWindows && shell.includes('powershell') ? ['-NoLogo'] : [],
              {
                name: isWindows ? 'xterm' : 'xterm-256color',
                cols,
                rows,
                cwd: homeDir,
                env: cleanEnv,
                useBinary: !isWindows, // Windows 不支持二进制模式
              });

            const session: TerminalSession = {
              id: sessionId,
              connectionId,
              type: 'local',
              name: sessionName,
              pty: ptyProcess,
              createdAt: new Date(),
              cwd: homeDir,
            };

            this.sessions.set(sessionId, session);

            // Windows: 启动时执行 chcp 65001 设置 UTF-8 编码
            if (isWindows) {
              setTimeout(() => {
                ptyProcess.write('chcp 65001\r\n');
                // PowerShell: 额外设置输出编码
                if (shell.includes('powershell')) {
                  ptyProcess.write('[Console]::OutputEncoding = [Text.Encoding]::UTF8\r\n');
                }
                if (clearScreen) ptyProcess.write('cls\r\n');
              }, 100);
            }

            ptyProcess.onExit(() => {
              this.sessions.delete(sessionId);
            });

            resolve(session);
            return;
          } catch (ptyErr) {
            console.warn('[SSH] node-pty 创建失败，降级到 pipe 模式:', (ptyErr as Error).message);
          }
        }

        // 降级模式：使用 child_process.spawn（无 PTY，功能受限）
        const child = spawn(shell, [], {
          cwd: homeDir,
          env: cleanEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        const session: TerminalSession = {
          id: sessionId,
          connectionId,
          type: 'local',
          name: sessionName,
          childProcess: child,
          createdAt: new Date(),
          cwd: homeDir,
        };

        this.sessions.set(sessionId, session);

        child.on('exit', () => {
          this.sessions.delete(sessionId);
        });

        child.on('error', (err) => {
          console.error(`[SSH] Local shell error:`, err);
          this.sessions.delete(sessionId);
        });

        resolve(session);
      } catch (e) {
        reject(new Error('创建默认服务器 Shell 失败: ' + (e as Error).message));
      }
    });
  }

  /**
   * 创建 SSH 会话
   */
  private createSSHSession(sessionId: string, connectionId: string, connection: ConnectionEntity, cols: number, rows: number, name?: string, onLog?: (msg: string) => void): Promise<TerminalSession> {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };
    return new Promise<TerminalSession>((resolve, reject) => {
      const sshConfig = this.connectionService.getSSHConfig(connection, onLog);
      const client = new Client();
      const sessionName = name || connection.name || 'SSH';

      log(`正在连接到 ${connection.host}:${connection.port || 22} (用户: ${connection.username})`);

      const timeout = setTimeout(() => {
        client.end();
        log(`连接超时 (30s)`);
        reject(new Error('SSH 连接超时'));
      }, 30000);

      client.on('ready', () => {
        clearTimeout(timeout);
        log(`SSH 认证成功，正在打开 shell...`);

        const shellOpts: any = {
          term: 'xterm-256color',
          cols,
          rows,
        };
        // Enable SSH agent forwarding in the shell session
        if (connection.forwardAgent) {
          shellOpts.agentForward = true;
        }

        client.shell(shellOpts, (err: Error | undefined, stream: ClientChannel) => {
          if (err) {
            log(`打开 shell 失败: ${err.message}`);
            client.end();
            reject(err);
            return;
          }

          log(`Shell 会话已建立`);

          const session: TerminalSession = {
            id: sessionId,
            connectionId,
            type: 'ssh',
            name: sessionName,
            client,
            stream,
            createdAt: new Date(),
          };

          this.sessions.set(sessionId, session);

          // 连接后后台探测初始 CWD（在 shell 初始化完成后），用于上传时定位当前目录
          setTimeout(() => {
            if (this.sessions.has(sessionId)) this.seedCwd(sessionId);
          }, 1500);

          // 终端输出静默后，在后台通过 exec 通道刷新一次 CWD。
          // 这样即便用户 cd 之后立刻执行 rz，session.cwd 也已是最新值，
          // 无需在 rz 等待接收文件时向交互式 shell 注入命令（那会打断 rz）。
          stream.on('data', () => this.scheduleCwdRefresh(sessionId));

          stream.on('close', () => {
            log(`Shell 流已关闭`);
            const closing = this.sessions.get(sessionId);
            if (closing?.cwdRefreshTimer) clearTimeout(closing.cwdRefreshTimer);
            this.sessions.delete(sessionId);
          });

          // Execute startup script if configured (e.g. jump host SSH hop)
          if (connection.startupScript && connection.startupScript.trim()) {
            const script = connection.startupScript.trim();
            log(`执行启动脚本: ${script.substring(0, 80)}`);
            // Delay slightly to let the remote shell fully initialize
            setTimeout(() => {
              if (this.sessions.has(sessionId)) {
                stream.write(script + '\n');
              }
            }, 800);
          }

          resolve(session);
        });
      }).on('error', (err: Error) => {
        clearTimeout(timeout);
        log(`连接错误: ${err.message}`);
        reject(err);
      }).connect(sshConfig);
    });
  }

  /**
   * 允许作为「默认服务器 Shell」启动的可执行文件。
   *
   * 只放系统自带的交互式 shell：connection.shell 是用户可提交的字段，
   * 不限制就等于「填一个 /usr/bin/python3 就能把服务端主机的解释器起起来」。
   */
  private static readonly LOCAL_SHELL_ALLOWLIST = new Set([
    '/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash', '/bin/ksh', '/bin/fish',
    '/usr/bin/sh', '/usr/bin/bash', '/usr/bin/zsh', '/usr/bin/dash', '/usr/bin/ksh', '/usr/bin/fish',
    'powershell.exe', 'pwsh.exe', 'cmd.exe', 'powershell', 'pwsh', 'cmd',
  ]);

  /**
   * 解析本地会话要启动的 shell。
   *
   * 没填就退回服务端自己配置的默认 shell（那是可信配置，不参与白名单）；
   * 填了就必须在白名单里，否则宁可报错也不能 spawn 任意可执行文件。
   */
  private resolveLocalShell(connection: ConnectionEntity): string {
    const requested = (connection.shell || '').trim();
    if (!requested) return this.getDefaultShell();
    if (!SSHService.LOCAL_SHELL_ALLOWLIST.has(requested.toLowerCase())) {
      throw new Error(`不允许的 Shell：${requested}（仅支持系统自带 shell）`);
    }
    return requested;
  }

  /**
   * 获取默认 Shell
   */
  private getDefaultShell(): string {
    if (process.platform === 'win32') {
      // 优先 PowerShell，降级到 cmd
      const pwsh = process.env.PWSH || process.env.PSModulePath;
      if (pwsh) {
        try {
          execSync('pwsh --version', { encoding: 'utf-8', timeout: 2000 });
          return 'pwsh.exe'; // PowerShell 7+
        } catch {
          // fall through
        }
      }
      return 'powershell.exe'; // Windows PowerShell 5.x
    }
    return process.env.SHELL || '/bin/sh';
  }

  /**
   * 构建子 shell 的环境变量。
   *
   * 关键约束：绝不能把进程里的密钥带进子 shell。终端是用户可交互的，
   * 敲一句 `env` 就能把 AETHEROPS_DB_PASSWORD / AETHEROPS_REDIS_PASSWORD /
   * AETHEROPS_ALERTS_WEBHOOK_SECRET / AETHEROPS_LAUNCH_TOKEN 全部打出来。
   *
   * 用黑名单而不是白名单：Windows 上 shell 依赖的系统变量太多
   * （SystemRoot / PATHEXT / PSModulePath / ProgramFiles / APPDATA ...），
   * 白名单漏一个就是「终端能开但命令全废」，而黑名单漏一个才是安全问题——
   * 宁可多拦一个，也不能把密钥放进终端。
   */
  private buildShellEnv(cols: number, rows: number): Record<string, string> {
    const skipPrefixes = [
      'npm_', 'NPM_', 'pnpm_', 'PNPM_',
      'NODE_', 'node_',
      // 应用自身的配置与密钥一律不进子 shell：子 shell 不需要它们，泄露的却全是凭据
      'AETHEROPS_',
    ];
    const skipExact = new Set([
      'INIT_CWD', 'PWD',
      // 名字里不带 PASSWORD / SECRET 但同样是凭据的
      'MYSQL_PWD', 'PGPWD',
    ]);
    // 名字里带这些片段的也拦掉：第三方服务注入的凭据同样不该从终端泄露
    const skipFragments = [
      'PASSWORD', 'PASSWD', 'SECRET', 'TOKEN', 'BEARER', 'CREDENTIAL',
      'APIKEY', 'API_KEY', 'PRIVATE_KEY', 'ACCESS_KEY', 'ENCRYPTION_KEY',
    ];

    const env: Record<string, string> = {};
    const dropped: string[] = [];
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (skipExact.has(key)) continue;
      if (skipPrefixes.some(p => key.startsWith(p))) continue;
      const upper = key.toUpperCase();
      if (skipFragments.some(f => upper.includes(f))) {
        dropped.push(key);
        continue;
      }
      env[key] = value;
    }

    // 只记变量名、不记值：这条日志是给人核对「漏了什么」的，
    // 带上值就等于把密钥写进 server.log 了。
    if (dropped.length) {
      console.log(`[SSH] 子 shell 环境已剔除 ${dropped.length} 个敏感变量: ${dropped.join(', ')}`);
    }

    // 设置终端必要变量
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    env.COLUMNS = String(cols);
    env.LINES = String(rows);

    return env;
  }

  /**
   * 获取会话信息列表（只返回当前账号的）
   */
  getSessions(ownerId?: string): SessionInfo[] {
    const sessions: SessionInfo[] = [];
    for (const [_, meta] of this.sessionMetadata) {
      if (ownerId && meta.ownerId && meta.ownerId !== ownerId) continue;
      sessions.push({
        sessionId: meta.sessionId,
        connectionId: meta.connectionId,
        type: meta.type,
        name: meta.name,
        createdAt: meta.createdAt,
        systemContext: meta.systemContext,
      });
    }
    return sessions;
  }

  /** 会话归属账号；未知名返回 undefined（调用方据此判断“不属于任何人/不存在”） */
  getSessionOwner(sessionId: string): string | undefined {
    return this.sessionMetadata.get(sessionId)?.ownerId;
  }

  /**
   * 重命名会话
   */
  renameSession(sessionId: string, name: string): void {
    // 更新内存中的 session 名称
    const session = this.sessions.get(sessionId);
    if (session) {
      session.name = name;
    }
    // 更新元数据
    const meta = this.sessionMetadata.get(sessionId);
    if (meta) {
      meta.name = name;
      void this.persistSession(sessionId);
    }
  }

  /**
   * 删除会话（关闭进程并从 DB 移除 metadata）
   *
   * 不再是 Electron 双进程各自持一份文件的那个结构（那才需要「先读文件再删」），
   * 现在库是唯一事实来源，直接删行即可。
   */
  async deleteSession(sessionId: string, ownerId?: string): Promise<void> {
    // 先关闭进程
    this.closeSession(sessionId);
    const had = this.sessionMetadata.has(sessionId);
    this.sessionMetadata.delete(sessionId);
    this.createdSessionIds.delete(sessionId);
    await deleteSessionMeta(sessionId, ownerId);
    console.log(`[SSH] deleteSession: ${sessionId}, had=${had}, remaining: ${this.sessionMetadata.size}`);
  }

  /**
   * 获取会话
   */
  getSession(sessionId: string): TerminalSession | undefined {
    return this.sessions.get(sessionId);
  }

  // ========== Session 元数据持久化 ==========

  /**
   * 从 MySQL 载入 session 元数据。
   * 原先在构造函数里同步读 sessions.json，落表后必须等库就绪，
   * 所以拆出 init()，由 initServices() 在 request 之前 await 完成。
   *
   * 是「合并」而不是「覆盖」：库里那行可能被别的实例删了（多个实例共用同一个库，
   * 对端的僵尸清理会把这里活着的行当僵尸），而本进程手里还有句柄的会话才是事实。
   * 丢了元数据，指标采集与 AI 上下文就会突然看不到这台主机，
   * 表现就是「终端明明开着，大屏却一片灰、读数全是 `-`」。
   */
  private async loadSessionsFromDb(): Promise<void> {
    try {
      const list = await listSessionMeta();
      // 先留一份本进程活着的会话，等下合并回去
      const live: Array<[string, SessionMetadata]> = [];
      for (const [sid, meta] of this.sessionMetadata) {
        if (this.sessions.has(sid)) live.push([sid, meta]);
      }
      this.sessionMetadata.clear();
      for (const item of list) {
        this.sessionMetadata.set(item.sessionId, {
          sessionId: item.sessionId,
          ownerId: item.ownerId,
          connectionId: item.connectionId,
          type: item.type,
          name: item.name,
          createdAt: item.createdAt,
          systemContext: item.systemContext,
        });
      }
      // 库里有行的以库为准（名字、系统上下文可能被另一个实例更新过），
      // 库里没行、内存里还活着的补回来
      for (const [sid, meta] of live) {
        if (!this.sessionMetadata.has(sid)) this.sessionMetadata.set(sid, meta);
      }
      console.log(`[SSH] Loaded ${list.length} session(s) from MySQL`);
      // 库里的行没了、内存里却还有活会话：采集与 AI 上下文都靠 sessionMetadata 找会话，
      // 这时它们会彻底看不见这些终端（大屏只剩灰卡片），必须在日志里说出来，
      // 否则现象就是「明明开着终端，指标一个字都不写」。
      if (!list.length && this.sessions.size > 0 && Date.now() - this.lastMetaLostLog > 5 * 60_000) {
        this.lastMetaLostLog = Date.now();
        console.warn(
          `[SSH] 会话元数据为空但内存里还有 ${this.sessions.size} 个活会话（${[...this.sessions.keys()].join(', ')}）：`
          + '指标采集与 AI 上下文将看不到它们',
        );
      }
    } catch (error: any) {
      console.error('[SSH] Failed to load sessions from MySQL:', error.message);
    }
  }

  /**
   * 持久化单条 session 元数据（不存在则插入）
   *
   * 失败只记日志：调用点大多是「名字改了」「MOTD 采到了」这类附带动作，
   * 写库失败不该把已经建好的终端给废掉。
   */
  private async persistSession(sessionId: string): Promise<void> {
    const meta = this.sessionMetadata.get(sessionId);
    if (!meta) return;
    try {
      await upsertSessionMeta({
        sessionId: meta.sessionId,
        ownerId: meta.ownerId,
        connectionId: meta.connectionId,
        type: meta.type === 'local' ? 'local' : 'ssh',
        name: meta.name || '',
        systemContext: meta.systemContext || '',
        createdAt: meta.createdAt instanceof Date ? meta.createdAt : new Date(meta.createdAt),
      });
    } catch (error: any) {
      console.error(`[SSH] Failed to persist session ${sessionId}:`, error.message);
    }
  }

  // ========== 系统环境自动采集 ==========

  /**
   * 获取会话的系统上下文（确保每次都有）
   * 如果 session 没有缓存的环境信息，自动采集并持久化
   * 对于 startupScript（跳板机）会话，始终主动采集以确保获取目标服务器信息
   */
  async getSystemContext(sessionId: string): Promise<string> {
    const meta = this.sessionMetadata.get(sessionId);

    // Check if this is a jump host session (has startupScript)
    let isJumpHost = false;
    if (meta?.connectionId) {
      try {
        const conn = await this.connectionService.getConnectionById(meta.ownerId, meta.connectionId);
        isJumpHost = !!conn?.startupScript?.trim();
      } catch { /* ignore */ }
    }

    // For jump host sessions, always actively collect (cached data may be from jump host, not target)
    if (isJumpHost) {
      // Wait for startup script SSH hop to complete before collecting.
      // The startup script is sent at 800ms after shell ready; the SSH hop itself takes 2-5s.
      // Without this delay, the echo command may run on the jump host before the hop completes.
      const sessionAge = Date.now() - meta!.createdAt.getTime();
      const JUMP_HOST_SETTLE_DELAY = 8000; // 8 seconds total after session creation
      if (sessionAge < JUMP_HOST_SETTLE_DELAY) {
        const waitMs = JUMP_HOST_SETTLE_DELAY - sessionAge;
        console.log(`[SSH] Jump host session ${sessionId}: waiting ${waitMs}ms for SSH hop to complete before collecting system info`);
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
      console.log(`[SSH] Jump host session ${sessionId}: actively collecting target server info`);
      const info = await this.activeCollectRemoteSystemInfo(sessionId);
      if (info && meta) {
        meta.systemContext = info;
        await this.persistSession(sessionId);
      }
      return info;
    }

    // Normal sessions: use cache if available
    if (meta?.systemContext) {
      return meta.systemContext;
    }

    // SSH 会话：等后台 MOTD 捕获完成
    const pending = this.pendingMOTDCaptures.get(sessionId);
    if (pending) {
      const motdInfo = await pending;
      // MOTD 抓不到东西太常见（Windows / 鸿蒙设备基本没有横幅）：
      // 按识别出的家族主动采集一次，别把空上下文交给 AI，否则它只能猜
      const info = motdInfo || await this.collectRemoteEnv(sessionId);
      if (meta) {
        meta.systemContext = info;
        await this.persistSession(sessionId);
      }
      this.pendingMOTDCaptures.delete(sessionId);
      return info;
    }

    // local 会话或未捕获的 SSH 会话
    let info: string;
    if (meta?.type === 'ssh') {
      // SSH 但没有 pending：走独立 exec 通道按家族采集，不再往交互式终端里插命令
      info = await this.collectRemoteEnv(sessionId);
    } else {
      info = this.collectLocalSystemInfo();
    }
    if (meta) {
      meta.systemContext = info;
      await this.persistSession(sessionId);
    }
    return info;
  }

  /**
   * 启动后台 MOTD 捕获（不阻塞 session 创建）
   */
  private startMOTDCapture(sessionId: string): void {
    const promise = this.captureMOTD(sessionId);
    this.pendingMOTDCaptures.set(sessionId, promise);
    promise.then((info) => {
      const meta = this.sessionMetadata.get(sessionId);
      if (meta && !meta.systemContext && info) {
        meta.systemContext = info;
        void this.persistSession(sessionId);
      }
    }).catch(() => {});
  }

  /**
   * 捕获 SSH 登录 MOTD 并解析为系统信息
   */
  private async captureMOTD(sessionId: string): Promise<string> {
    try {
      // 等待 3 秒收集 MOTD 输出（SSH 登录后自动显示）
      const output = await this.captureOutput(sessionId, 3000);
      if (output && output.trim()) {
        return this.parseMOTD(output);
      }
      return '';
    } catch {
      return '';
    }
  }

  /**
   * Active system info collection for SSH sessions (e.g. jump host)
   *
   * 跳板机场景下 exec 通道落在跳板机上，只能把命令写进交互式终端、等目标机跑完再抓回显。
   * 先探家族再发对应脚本：以前无条件写 bash 语法，碰上 Windows 目标机只会回显一串认不出的报错。
   */
  private async activeCollectRemoteSystemInfo(sessionId: string): Promise<string> {
    const family = await this.probeFamilyViaTerminal(sessionId);
    const raw = await this.runInTerminal(sessionId, scriptFor(family), 15000, 1500);
    const info = renderEnvInfo(family, readSections(stripPromptLines(raw)));
    if (info) {
      console.log(`[SSH] Active system info collected for ${sessionId} (${family}):\n${info}`);
    } else {
      console.warn(`[SSH] Active collection for ${sessionId} (${family}) 没解析出环境信息`);
    }
    return info;
  }

  /**
   * 交互式探测系统家族：判据与 exec 版一致，只是命令写进终端、靠回显拿答案。
   */
  private async probeFamilyViaTerminal(sessionId: string): Promise<OsFamily> {
    const posix = readSections(stripPromptLines(await this.runInTerminal(sessionId, PROBE_SCRIPT, 8000, 800)));
    const uname = (posix.UNAME || '').trim();
    if (uname) return detectFamily(posix);
    const winRaw = await this.runInTerminal(sessionId, WINDOWS_PROBE_SCRIPT, 8000, 800);
    return detectFamily(posix, winRaw);
  }

  /**
   * 把命令写进交互式终端并等输出平息（静默 idleMs 就收，最长 maxMs）。
   * 先挂监听再写命令，否则首帧会丢。
   */
  private async runInTerminal(sessionId: string, command: string, maxMs: number, idleMs: number): Promise<string> {
    const outputPromise = this.captureOutputIdle(sessionId, idleMs, maxMs);
    this.writeData(sessionId, command + '\r');
    return outputPromise;
  }

  /**
   * 解析 SSH 登录 MOTD，提取系统环境信息
   * 兼容 Ubuntu/Debian/CentOS/RHEL/Fedora/FreeBSD 等不同发行版格式
   */
  private parseMOTD(motd: string): string {
    const info: Record<string, string> = {};

    // === OS 和内核信息 ===
    // Ubuntu/Debian: "Welcome to Ubuntu 22.04 LTS (GNU/Linux 5.15.0-94-generic x86_64)"
    const welcomeMatch = motd.match(/Welcome to (.+?)\s*\(GNU\/Linux\s+(.+?)\s+(.+?)\)/);
    if (welcomeMatch) {
      info['OS'] = welcomeMatch[1];
      info['Kernel'] = welcomeMatch[2];
      info['Arch'] = welcomeMatch[3];
    }
    // CentOS/RHEL: "Welcome to CentOS Linux release 7.9.2009 (Core)" 或类似
    if (!info['OS']) {
      const centosMatch = motd.match(/Welcome to (.+?release\s+[\d.]+.*)/i);
      if (centosMatch) info['OS'] = centosMatch[1].trim();
    }
    // FreeBSD: "FreeBSD 13.2-RELEASE (GENERIC)"
    if (!info['OS']) {
      const bsdMatch = motd.match(/(FreeBSD|OpenBSD|NetBSD)\s+([\d.]+-\w+)/);
      if (bsdMatch) {
        info['OS'] = bsdMatch[1];
        info['Kernel'] = bsdMatch[2];
      }
    }
    // 通用 Linux: 尝试匹配任意 "Welcome to <OS>"
    if (!info['OS']) {
      const genericWelcome = motd.match(/Welcome to (.+?)(?:\s*[\(\n])/);
      if (genericWelcome) info['OS'] = genericWelcome[1].trim();
    }

    // === 系统指标（Ubuntu landscape 格式，键值对可能在不同行） ===
    // System load
    const loadMatch = motd.match(/System load:\s*(\S+)/);
    if (loadMatch) info['System load'] = loadMatch[1];
    
    // Processes
    const procMatch = motd.match(/Processes:\s*(\d+)/);
    if (procMatch) info['Processes'] = procMatch[1];
    
    // Disk usage - 支持多种格式
    const diskMatch = motd.match(/Usage of (?:\/.+?):\s*(.+?)$/m)
      || motd.match(/\/\s+(?:is\s+using\s+)?(\d+[%\w.]+\s*(?:of\s+[\d.]+\w+)?)/);
    if (diskMatch) info['Disk usage'] = diskMatch[1].trim();
    
    // Memory usage
    const memMatch = motd.match(/Memory usage:\s*(\S+)/);
    if (memMatch) info['Memory usage'] = memMatch[1];
    
    // Swap usage
    const swapMatch = motd.match(/Swap usage:\s*(\S+)/);
    if (swapMatch) info['Swap usage'] = swapMatch[1];
    
    // Temperature (部分系统有)
    const tempMatch = motd.match(/Temperature:\s*(\S+)/);
    if (tempMatch) info['Temperature'] = tempMatch[1];
    
    // IPv4 address - 可能有多个网卡
    const ipMatches = [...motd.matchAll(/IPv4 address for (\w+):\s*(\S+)/g)];
    if (ipMatches.length > 0) {
      if (ipMatches.length === 1) {
        info['IPv4'] = ipMatches[0][2];
      } else {
        info['IPv4'] = ipMatches.map(m => `${m[2]}(${m[1]})`).join(', ');
      }
    }
    // 也尝试匹配 "inet " 格式
    if (!info['IPv4']) {
      const inetMatch = motd.match(/inet\s+([\d.]+)(?!\s*127\.0\.0)/);
      if (inetMatch) info['IPv4'] = inetMatch[1];
    }
    
    // Users logged in
    const usersMatch = motd.match(/Users logged in:\s*(\d+)/);
    if (usersMatch) info['Users logged in'] = usersMatch[1];
    
    // Last login
    const loginMatch = motd.match(/Last login:.+?from\s+([\d.]+)/);
    if (loginMatch) info['Last login from'] = loginMatch[1];
    
    // New release available
    const releaseMatch = motd.match(/New release '(.+?)' available/);
    if (releaseMatch) info['New release available'] = releaseMatch[1];
    
    // Zombie processes
    const zombieMatch = motd.match(/(\d+)\s+zombie processes?/i);
    if (zombieMatch) info['Zombie processes'] = zombieMatch[1];

    // === 通用兜底：从文本中提取 key: value 对 ===
    // 适用于 CentOS/RHEL 等没有固定 landscape 格式的系统
    if (Object.keys(info).length <= 2) {
      const genericKV = motd.matchAll(/^\s*([A-Z][a-zA-Z\s]{1,20}):\s+(.+?)$/gm);
      for (const m of genericKV) {
        const key = m[1].trim();
        const val = m[2].trim();
        if (!val || val.length > 100) continue; // 跳过空值或过长的值
        // 映射常见 key
        const keyMap: Record<string, string> = {
          'System load': 'System load', 'Memory usage': 'Memory usage',
          'Swap usage': 'Swap usage', 'Processes': 'Processes',
          'Users logged in': 'Users logged in', 'Temperature': 'Temperature',
          'Kernel': 'Kernel', 'Hostname': 'Hostname',
          'Uptime': 'Uptime', 'Load average': 'Load average',
        };
        const label = keyMap[key] || key;
        if (!info[label]) info[label] = val;
      }
    }

    // === 最终兜底：如果只匹配到极少信息，保留原始 MOTD 作为上下文 ===
    if (Object.keys(info).length === 0) {
      // 完全没有匹配，返回清理后的原始文本（截取前 800 字符）
      const cleaned = stripAnsiEscapes(motd).replace(/\r/g, '').trim();
      return cleaned.substring(0, 800);
    }

    const lines = ['System environment info:'];
    for (const [key, val] of Object.entries(info)) {
      lines.push(`- ${key}: ${val}`);
    }
    return lines.join('\n');
  }

  /**
   * 采集本地系统环境信息（仅用于 local session）。
   * 与远端共用同一套家族识别与采集脚本，避开原先「Windows 一份、Unix 一份」
   * 且 Unix 那份带 $(...) 与 awk、Windows 那份带 chcp 的三处重复实现。
   */
  private collectLocalSystemInfo(): string {
    const family = localFamily();
    try {
      const raw = execSync(scriptFor(family), {
        encoding: 'utf-8',
        timeout: family === 'windows' ? 20000 : 8000,
        shell: family === 'windows' ? undefined : '/bin/bash',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const info = renderEnvInfo(family, readSections(raw));
      if (info) return info;
    } catch (error: any) {
      console.warn(`[SSH] collectLocalSystemInfo(${family}) 失败: ${error?.message || error}`);
    }
    // 脚本整体跑挂时至少给 Node 能直接读到的事实，别交空上下文让 AI 猜系统类型
    return [
      'System environment info (fallback):',
      `- OS: ${os.type()}`,
      `- Kernel: ${os.release()}`,
      `- Hostname: ${os.hostname()}`,
      `- Arch: ${os.arch()}`,
      `- CPU cores: ${os.cpus().length}`,
      `- Memory: ${os.totalmem()}`,
      `- Shell: ${process.env.SHELL || process.env.COMSPEC || ''}`,
      `- Node.js: ${process.version}`,
    ].join('\n');
  }

  /**
   * 向会话写入数据（用户输入）
   */
  writeData(sessionId: string, data: string | Buffer): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    // 通过解析用户发出的 cd/pushd/popd 命令，实时维护当前工作目录
    if (typeof data === 'string') {
      this.updateCwdFromInput(session, data);
    }

    try {
      if (session.pty) {
        session.pty.write(data);
      } else if (session.type === 'local' && session.childProcess?.stdin) {
        session.childProcess.stdin.write(data);
      } else if (session.stream) {
        session.stream.write(data);
      }
      return true;
    } catch (error) {
      console.error(`写入会话 ${sessionId} 失败:`, error);
      return false;
    }
  }

  /**
   * 根据用户输入的命令实时更新跟踪的 CWD。
   * 只处理简单形式的 cd/pushd/popd；遇到复杂结构（变量、管道、subshell 等）则重置为未知，
   * 由后台刷新 / 上传时的探测兜底。
   *
   * 注意：xterm 默认「逐字符」发送按键，writeData 每次收到的往往只是单个字符，
   * 因此必须先把输入累积成完整命令行、等回车提交后再解析，否则 cd 跟踪形同虚设。
   */
  private updateCwdFromInput(session: TerminalSession, data: string): void {
    let buf = (session.inputBuffer || '') + data;

    // Ctrl+U 清空行、Ctrl+C 取消当前输入：丢弃控制符之前的内容
    const uIdx = buf.lastIndexOf('\x15');
    if (uIdx >= 0) buf = buf.slice(uIdx + 1);
    const cIdx = buf.lastIndexOf('\x03');
    if (cIdx >= 0) buf = buf.slice(cIdx + 1);

    // 取最后一个换行/回车之前的内容作为「已提交的命令行」
    const idx = Math.max(buf.lastIndexOf('\r'), buf.lastIndexOf('\n'));
    if (idx < 0) {
      // 尚未提交：保留缓冲（限制长度，防止长时间输入导致内存膨胀）
      session.inputBuffer = buf.length > 4096 ? buf.slice(-2048) : buf;
      return;
    }
    const submitted = buf.slice(0, idx);
    session.inputBuffer = buf.slice(idx + 1);

    for (const raw of submitted.split(/[\r\n]+/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = line.match(/^(?:cd|pushd|popd)\b(.*)$/);
      if (!m) continue;
      const rest = m[1].trim();
      // Tab 补全（cd /data/se<Tab>）时输入流里只有补全前的片段，
      // 上下箭头调出的历史命令同理：输入的都不是完整路径，无法解析 -> 交给探测兜底。
      if (raw.includes('\t') || raw.includes('\x1b')) {
        console.log(`[SSH] cwd tracked: '${line}' skipped (completion/history, using probe)`);
        session.cwd = undefined;
        session.cwdAt = undefined;
        continue;
      }
      // 含 ; | && || $ ( ) ` ' " 等无法可靠解析的结构 -> 重置为未知
      if (/[;|&$()`'"]/.test(rest) || rest.includes('~')) {
        session.cwd = undefined;
        session.cwdAt = undefined;
        continue;
      }
      const target = rest.trim();
      if (!target || target === '-') {
        // cd 无参数回到 home，或 cd - 回到上一个目录：无法可靠跟踪，重置
        session.cwd = undefined;
        session.cwdAt = undefined;
        continue;
      }
      let next: string | undefined;
      if (target.startsWith('/')) {
        next = target;
      } else if (session.cwd && session.cwd.startsWith('/')) {
        next = path.posix.resolve(session.cwd, target);
      } else {
        // 当前目录未知，无法拼接相对路径，重置为未知
        next = undefined;
      }
      session.cwd = next;
      session.cwdAt = next ? Date.now() : undefined;
      console.log(`[SSH] cwd tracked: '${line}' -> ${next || '(unknown)'}`);
    }
  }

  /** 连接后后台探测一次会话身份（shell PID + CWD）并缓存（不阻塞，失败忽略） */
  private async seedCwd(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // 只探测 SSH 会话；本地会话的 cwd 由 cd 跟踪维护
    if (session.type !== 'ssh' || !session.client) return;
    if (session.shellPid && session.cwd && session.cwd.startsWith('/')) return;
    try {
      await this.refreshCwd(sessionId);
      if (session.cwd) console.log(`[SSH] seeded cwd for ${sessionId}: ${session.cwd} (pid=${session.shellPid || '-'})`);
    } catch {
      // 忽略，上传时再探测
    }
  }

  /**
   * 调度一次后台 CWD 刷新（终端输出静默后执行）。
   *
   * 目的：让 rz/上传触发时 session.cwd 已经是最新值，从而完全避免在 rz 运行期间
   * 向交互式 shell 注入命令（那会打断 rz，且输入会被 rz 吞掉导致探测失败）。
   * 刷新走独立 exec 通道，对终端零影响。
   */
  private scheduleCwdRefresh(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.type !== 'ssh' || !session.client) return;
    // 目录刚解析过就别再跑 exec 了：每次 exec 都要占用一个 channel，
    // 频繁调用会挤占 SFTP 的 channel 配额（MaxSessions）。
    if (session.cwdAt && (Date.now() - session.cwdAt) < CWD_REFRESH_MIN_INTERVAL) return;
    if (session.cwdRefreshTimer) clearTimeout(session.cwdRefreshTimer);
    session.cwdRefreshTimer = setTimeout(() => {
      session.cwdRefreshTimer = undefined;
      // 限流：距离上次刷新不足 1.5s 则跳过，避免高频 exec
      if (session.lastCwdRefreshAt && Date.now() - session.lastCwdRefreshAt < 1500) return;
      this.refreshCwd(sessionId).catch(() => {});
    }, 700);
  }

  /**
   * 刷新并缓存会话的当前工作目录（走 exec 通道，不干扰交互式终端）。
   * 优先用已缓存的 shell PID 直接读 /proc/<pid>/cwd（一次 readlink，极轻量），
   * 否则回退到完整进程探测。失败时保留旧值不清除。
   */
  private async refreshCwd(sessionId: string): Promise<string> {
    const session = this.sessions.get(sessionId);
    if (!session || session.type !== 'ssh' || !session.client) return session?.cwd || '';
    if (session.cwdRefreshing) return session.cwd || '';
    session.cwdRefreshing = true;
    try {
      let cwd = '';
      if (session.shellPid) {
        cwd = await this.readPidCwd(sessionId, session.shellPid);
        if (!cwd) session.shellPid = undefined; // 进程已退出或 PID 失效
      }
      if (!cwd) {
        const probe = await this.probeSessionProcess(sessionId);
        if (probe.shellPid) session.shellPid = probe.shellPid;
        cwd = probe.shellCwd;
      }
      if (cwd && cwd.startsWith('/')) {
        // 用户刚刚敲过 cd（cd 跟踪值很新鲜）时，不覆盖它：
        // cd 是用户的显式意图，比推断出的进程目录更可信，
        // 也能避免探测到错误进程时把正确目录改回成家目录。
        const trackedRecently = !!session.cwdAt && (Date.now() - session.cwdAt) < CWD_TRACK_GRACE;
        if (trackedRecently && session.cwd !== cwd) {
          console.log(`[SSH] refreshCwd: keep tracked cwd '${session.cwd}' (probe said '${cwd}')`);
        } else {
          session.cwd = cwd;
          session.cwdAt = Date.now();
        }
      }
      return session.cwd && session.cwd.startsWith('/') ? session.cwd : '';
    } catch {
      return session.cwd && session.cwd.startsWith('/') ? session.cwd : '';
    } finally {
      session.cwdRefreshing = false;
      session.lastCwdRefreshAt = Date.now();
    }
  }

  /**
   * 通过 exec 通道读取指定 PID 的工作目录（远端 Linux /proc）。
   * 同时校验进程名，避免 PID 复用导致读到无关进程的目录。
   */
  private async readPidCwd(sessionId: string, pid: number): Promise<string> {
    if (!Number.isInteger(pid) || pid <= 0) return '';
    const out = await this.execRemote(
      sessionId,
      `cat /proc/${pid}/comm 2>/dev/null; readlink /proc/${pid}/cwd 2>/dev/null; readlink /proc/${pid}/fd/0 2>/dev/null`,
      4000,
    );
    const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 3) return '';
    const comm = lines[0];
    const cwd = lines[1];
    const stdin = lines[2];
    if (!cwd.startsWith('/')) return '';
    if (!/^(bash|sh|zsh|fish|dash|ksh|ksh93|mksh|tcsh|csh|ash|busybox|rz|sz|lrz|lsz)$/.test(comm)) return '';
    // 交互式 shell / rz 的 stdin 一定是 tty；exec 通道（及其子 shell）是 pipe/socket，
    // 这里再校验一次，避免 PID 复用时读到无关进程的目录（通常是 $HOME）。
    if (!/^\/dev\/(pts|tty|console)/.test(stdin)) return '';
    return cwd;
  }

  /**
   * 探测本会话的交互式 shell 与正在运行的 rz/sz 进程。
   * 走独立 exec 通道，不向交互式终端写入任何内容。
   */
  private async probeSessionProcess(
    sessionId: string,
  ): Promise<{
    shellPid?: number;
    shellCwd: string;
    xferCwd: string;
    candidates: string[];
    /** 存在读不到 cwd 的同源进程（sudo su 等）时为 true：结果只是「唯一读得到的那个」，不可信 */
    unreadable: string[];
    reliable: boolean;
  }> {
    const result = {
      shellPid: undefined as number | undefined,
      shellCwd: '',
      xferCwd: '',
      candidates: [] as string[],
      unreadable: [] as string[],
      reliable: true,
    };
    const out = await this.execRemote(sessionId, SESSION_PROBE_SCRIPT, 5000);
    for (const raw of out.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('CAND:')) {
        // 诊断用：列出全部候选进程（kind:pid:cwd:pri:depth）
        result.candidates.push(line.substring(5));
        continue;
      }
      if (line.startsWith('NOCWD:')) {
        // 诊断 + 可信度：kind:pid:pri:depth（cwd 因权限读不到）
        result.unreadable.push(line.substring(6));
        continue;
      }
      const m = line.match(/^(SHELL|XFER):(\d+):(\/.*)$/);
      if (!m) continue;
      const pid = Number(m[2]);
      const cwd = m[3].trim();
      if (m[1] === 'SHELL') {
        result.shellPid = pid;
        result.shellCwd = cwd;
      } else {
        result.xferCwd = cwd;
      }
    }
    // 只要还有读不到的同源候选，本次结果就只能算「推断」：
    // 用户真正在用的 shell 很可能就是那个读不到的（sudo su 后的 root shell）。
    if (result.unreadable.length) result.reliable = false;
    console.log(
      `[SSH] probeSessionProcess: shell=${result.shellPid || '-'}:${result.shellCwd || '-'} ` +
      `xfer=${result.xferCwd || '-'} reliable=${result.reliable} ` +
      `cands=[${result.candidates.join(' | ')}] nocwd=[${result.unreadable.join(' | ')}]`,
    );
    return result;
  }

  /**
   * 在远端执行一条命令（独立 exec 通道），返回 stdout。
   * 不会向交互式终端写入任何内容，因此不会打断 rz/vim 等前台进程。
   */
  private execRemote(sessionId: string, command: string, timeoutMs = 5000): Promise<string> {
    const session = this.sessions.get(sessionId);
    if (!session?.client) return Promise.resolve('');
    return this.execOnClient(session.client, command, timeoutMs);
  }

  /**
   * 在给定 SSH 客户端上跑一条只读命令（独立 exec 通道）。
   * 会话路径（execRemote）与无会话路径（openOneShot）共用这一段：
   * 通道必须显式关闭，否则 OpenSSH 默认 MaxSessions=10 会被慢慢吃满。
   */
  private execOnClient(client: Client, command: string, timeoutMs = 8000): Promise<string> {
    return new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      let streamRef: ClientChannel | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { streamRef?.end(); } catch { /* ignore */ }
        resolve(stdout);
      };
      const timer = setTimeout(finish, timeoutMs);
      try {
        client.exec(command, (err: Error | undefined, stream: ClientChannel) => {
          if (err) {
            console.log('[SSH] exec error:', err.message);
            finish();
            return;
          }
          streamRef = stream;
          stream.on('data', (data: Buffer) => { stdout += data.toString('utf-8'); });
          stream.stderr.on('data', () => {});
          stream.on('close', finish);
          stream.on('error', finish);
        });
      } catch (e) {
        finish();
      }
    });
  }

  /**
   * 打开一条「无会话」通道：按连接配置连一次，可跑多条命令，用完必须 close()。
   *
   * 为什么不走 createSession：那条路要建 PTY、写会话元数据、还要过「默认服务器 Shell」的
   * 口令门禁，这些对后台采集都是多余的副作用；这里只要一条能 exec 的连接。
   *
   * 不执行 startupScript：它是往交互式 shell 里写跳转命令，一次性通道跑它只会把
   * 「跳转过程」执行在一个没有 PTY 的会话里，然后落在跳板机上。所以本通道采到的永远是
   * connection.host 那台机器 —— 与状态面板的 execReadonly 同一台，不会出现两套口径。
   *
   * 一轮采集里「探测系统家族 + 取指标」要跑 2~3 条命令，共用一次握手
   * 才能把每分钟的登录次数压到 1 次。
   */
  openOneShot(connection: ConnectionEntity): Promise<OneShotChannel> {
    return new Promise((resolve, reject) => {
      const sshConfig = this.connectionService.getSSHConfig(connection);
      // 握手超时必须比执行超时短得多：连不上就赶紧放弃，别让一轮采集卡在这里
      sshConfig.readyTimeout = ONESHOT_HANDSHAKE_TIMEOUT_MS;
      const client = new Client();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { client.end(); } catch { /* ignore */ }
        reject(new Error(`SSH 握手超时（${ONESHOT_HANDSHAKE_TIMEOUT_MS / 1000}s）`));
      }, ONESHOT_HANDSHAKE_TIMEOUT_MS + 3000);

      client.on('ready', () => {
        if (settled) {
          try { client.end(); } catch { /* ignore */ }
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({
          exec: (command, timeoutMs = 8000) => this.execOnClient(client, command, timeoutMs),
          close: () => { try { client.end(); } catch { /* ignore */ } },
        });
      }).on('error', (err: Error) => {
        // ready 之后的 error（连接中断）不在这里抛：调用方靠 exec 的空输出和超时判失败
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }).connect(sshConfig);
    });
  }

  /**
   * 一次性通道上的系统家族识别。
   * 结果按「连接 + 目标地址」缓存：探测 Windows 要起一次 PowerShell，
   * 每分钟重探一遍纯属浪费——操作系统不会在两次采集之间变。
   * 缓存键带 host/port，改过目标地址的连接会重新探测。
   */
  async detectFamilyVia(channel: OneShotChannel, connection: ConnectionEntity): Promise<OsFamily> {
    const key = `${connection.id}@${connection.host}:${connection.port || 22}`;
    const cached = this.connectionFamilies.get(key);
    if (cached && Date.now() - cached.at < CONNECTION_FAMILY_TTL_MS) return cached.family;

    const posix = readSections(await channel.exec(PROBE_SCRIPT, 8000));
    const uname = (posix.UNAME || '').trim();
    const family = uname
      ? detectFamily(posix)
      : detectFamily(posix, await channel.exec(WINDOWS_PROBE_SCRIPT, 8000));
    // unknown 不落缓存：这次探不到（网络抖动、账号权限不足）不代表下次也不行
    if (family !== 'unknown') this.connectionFamilies.set(key, { family, at: Date.now() });
    return family;
  }

  /**
   * 会话类型：服务器状态面板据此决定「远端采集」还是「本机采集」。
   */
  getSessionType(sessionId: string): 'ssh' | 'local' | undefined {
    return this.sessions.get(sessionId)?.type;
  }

  // ========== 系统家族识别（Windows / macOS / Linux / HarmonyOS / 其它 Unix） ==========

  /**
   * 这台机器属于哪个系统家族。面板与 AI 环境信息共用同一个结果，避免两套判断口径。
   * 本机会话直接看 process.platform，远程会话探测一次就缓存。
   */
  async detectOsFamily(sessionId: string): Promise<OsFamily> {
    const session = this.sessions.get(sessionId);
    if (!session) return this.osFamilies.get(sessionId) || 'unknown';
    if (session.type !== 'ssh') return localFamily();

    const cached = this.osFamilies.get(sessionId);
    if (cached) return cached;
    const pending = this.osFamilyProbes.get(sessionId);
    if (pending) return pending;

    const probe = this.probeOsFamily(sessionId);
    this.osFamilyProbes.set(sessionId, probe);
    try {
      const family = await probe;
      this.osFamilies.set(sessionId, family);
      return family;
    } finally {
      this.osFamilyProbes.delete(sessionId);
    }
  }

  /** 同步读已识别的结果：还没探过返回 undefined，调用方别拿它编一个出来 */
  getOsFamily(sessionId: string): OsFamily | undefined {
    return this.osFamilies.get(sessionId);
  }

  /**
   * 两轮探测：先问 POSIX 的问题，没声音再按 Windows 问一次。
   * 顺序不能反：Windows 探测在 cmd 里靠 %OS% 展开，拿到 PowerShell 默认 shell 时
   * 只会原样回显，真正能定性的是「uname 有没有输出」。
   */
  private async probeOsFamily(sessionId: string): Promise<OsFamily> {
    const posix = readSections(await this.execRemote(sessionId, PROBE_SCRIPT, 8000));
    const uname = (posix.UNAME || '').trim();
    if (uname) {
      const family = detectFamily(posix);
      console.log(`[SSH] detectOsFamily ${sessionId}: uname=${uname} -> ${family}`);
      return family;
    }
    const winRaw = await this.execRemote(sessionId, WINDOWS_PROBE_SCRIPT, 8000);
    const family = detectFamily(posix, winRaw);
    console.log(`[SSH] detectOsFamily ${sessionId}: 无 uname，Windows 探测${winRaw.trim() ? '命中' : '无结果'} -> ${family}`);
    return family;
  }

  /**
   * 按家族采集远端环境信息（给 AI 的上下文）。
   * 走独立 exec 通道：不打断终端里的前台进程，也不会像以前那样把 bash 语法
   * 写给 Windows 目标机，最后只回显一串看不懂的报错。
   */
  private async collectRemoteEnv(sessionId: string): Promise<string> {
    const family = await this.detectOsFamily(sessionId);
    if (family === 'unknown') return '';
    const timeoutMs = family === 'windows' ? 20000 : 8000;
    try {
      let sections = readSections(await this.execRemote(sessionId, scriptFor(family), timeoutMs));
      if (!Object.keys(sections).length && family === 'windows') {
        // 只装了 pwsh 的机器没有 powershell.exe，换一次再试
        sections = readSections(await this.execRemote(sessionId, scriptForWindowsWith(true), timeoutMs));
      }
      const info = renderEnvInfo(family, sections);
      if (!info) console.warn(`[SSH] collectRemoteEnv ${sessionId}(${family}) 没有解析出任何环境信息`);
      return info;
    } catch (error: any) {
      console.warn(`[SSH] collectRemoteEnv ${sessionId}(${family}) 失败:`, error?.message || error);
      return '';
    }
  }

  /**
   * 在会话对应主机上跑一条只读命令（独立 exec 通道）。
   * 不会向交互式终端写入任何内容，因此不会打断 rz/vim 等前台进程。
   * 只给监控这类旁路采集用：本地会话没有远端主机，调用方需自行降级。
   */
  execReadonly(sessionId: string, command: string, timeoutMs = 8000): Promise<string> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('会话不存在或已断开');
    if (session.type !== 'ssh') throw new Error('本地会话没有远端主机');
    return this.execRemote(sessionId, command, timeoutMs);
  }

  /**
   * 注册输出监听器（用于 Agent 捕获终端输出）
   * 注意：此方法不拦截现有 WebSocket 转发，仅添加额外监听
   */
  addOutputListener(sessionId: string, listener: (data: string) => void): void {
    this.outputListeners.set(sessionId, listener);
  }

  /**
   * 移除输出监听器
   */
  removeOutputListener(sessionId: string): void {
    this.outputListeners.delete(sessionId);
  }

  /**
   * 通知输出监听器（由 WebSocket 处理器在收到终端输出时调用）
   */
  notifyOutput(sessionId: string, data: string): void {
    // 累积到会话输出缓冲（供 Agent 的 read_terminal / shell.read 读取）
    const session = this.sessions.get(sessionId);
    if (session) {
      let buf = (session.outputBuffer || '') + data;
      // 限制缓冲上限，避免长会话无限增长（保留尾部约 32KB）
      if (buf.length > 32768) buf = buf.slice(-32768);
      session.outputBuffer = buf;
    }
    const listener = this.outputListeners.get(sessionId);
    if (listener) {
      try {
        listener(data);
      } catch (e) {
        // 忽略监听器错误
      }
    }
  }

  /**
   * 读取会话累积的输出缓冲（当前屏幕/历史内容），不依赖「调用后新到达」的采集窗口。
   * @param maxLines 最多返回末尾行数，默认 200
   */
  getOutputBuffer(sessionId: string, maxLines = 200): string {
    const session = this.sessions.get(sessionId);
    if (!session || !session.outputBuffer) return '';
    const cleaned = stripAnsiEscapes(session.outputBuffer);
    const lines = cleaned.split('\n');
    return lines.slice(-maxLines).join('\n');
  }

  /**
   * 采集输出并「空闲即停」：新数据停止到达超过 idleMs 后认为本次输出结束，
   * 最长不超过 maxMs。相比固定时间窗口，能完整拿到慢命令的输出，
   * 又不会像定长等待那样白白浪费时间。
   * @param sessionId 会话 ID
   * @param idleMs 判定输出结束的静默时长，默认 700ms
   * @param maxMs 最长等待（兜底），默认 10000ms
   * @returns 已去除 ANSI 转义序列的输出文本
   */
  captureOutputIdle(sessionId: string, idleMs = 700, maxMs = 10000): Promise<string> {
    return new Promise((resolve) => {
      const clean = (s: string) => stripAnsiEscapes(s);

      const session = this.sessions.get(sessionId);
      let raw = '';
      let settled = false;
      let lastLen = 0;
      let lastChangeAt = Date.now();
      let streamHandler: ((chunk: Buffer) => void) | null = null;
      let listener: ((data: string) => void) | null = null;
      let idleTimer: ReturnType<typeof setInterval> | null = null;
      let maxTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearInterval(idleTimer);
        if (maxTimer) clearTimeout(maxTimer);
        if (streamHandler && session?.stream) {
          session.stream.removeListener('data', streamHandler);
        } else if (listener) {
          this.removeOutputListener(sessionId);
        }
        resolve(clean(raw));
      };

      idleTimer = setInterval(() => {
        if (settled) return;
        const now = Date.now();
        if (raw.length !== lastLen) {
          lastLen = raw.length;
          lastChangeAt = now;
          return;
        }
        // 已有数据且静默超过 idleMs，判定本次输出结束
        if (raw.length > 0 && now - lastChangeAt >= idleMs) finish();
      }, 100);
      maxTimer = setTimeout(finish, maxMs);

      const onData = (text: string) => { raw += text; };
      if (session?.stream) {
        streamHandler = (chunk: Buffer) => onData(chunk.toString('utf-8'));
        session.stream.on('data', streamHandler);
      } else {
        // 本地 shell fallback：通过 notifyOutput 机制
        listener = onData;
        this.addOutputListener(sessionId, listener);
      }
    });
  }

  /**
   * 捕获会话在指定时间内的输出
   * @param sessionId 会话 ID
   * @param timeoutMs 等待时间（毫秒），默认 2000
   * @returns 捕获的输出文本（已去除 ANSI 转义序列）
   */
  captureOutput(
    sessionId: string,
    timeoutMs: number = 2000,
    stopWhen?: (text: string) => boolean,
  ): Promise<string> {
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      // 直接在 SSH stream 上监听（避免 notifyOutput 重复捕获导致数据翻倍）
      const session = this.sessions.get(sessionId);
      let streamHandler: ((chunk: Buffer) => void) | null = null;
      let listener: ((data: string) => void) | null = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (streamHandler && session?.stream) {
          session.stream.removeListener('data', streamHandler);
        } else if (listener) {
          this.removeOutputListener(sessionId);
        }
        resolve(stripAnsiEscapes(output));
      };

      const timer = setTimeout(finish, timeoutMs);
      const onData = (text: string) => {
        output += text;
        // 拿到目标内容就立刻返回，不必每次都等满 timeout（探测 CWD 时可省下数秒）
        if (stopWhen && stopWhen(output)) finish();
      };

      if (session?.stream) {
        streamHandler = (chunk: Buffer) => onData(chunk.toString('utf-8'));
        session.stream.on('data', streamHandler);
      } else {
        // 本地 shell fallback：通过 notifyOutput 机制
        listener = onData;
        this.addOutputListener(sessionId, listener);
      }
    });
  }

  /**
   * 调整终端窗口大小
   */
  resize(sessionId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    try {
      if (session.pty) {
        session.pty.resize(cols, rows);
      } else if (session.type === 'ssh' && session.stream) {
        session.stream.setWindow(rows, cols, 0, 0);
      }
      return true;
    } catch (error) {
      console.error(`调整终端大小 ${sessionId} 失败:`, error);
      return false;
    }
  }

  /**
   * 关闭会话
   */
  closeSession(sessionId: string): void {
    // 家族识别结果跟着会话一起丢：同一个 id 将来可能是另一台机器
    this.osFamilies.delete(sessionId);
    this.osFamilyProbes.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) {
      if (session.cwdRefreshTimer) {
        clearTimeout(session.cwdRefreshTimer);
        session.cwdRefreshTimer = undefined;
      }
      // 关闭复用的 SFTP channel，避免连接关闭后仍占用资源
      this.invalidateSftp(sessionId);
      this.sftpPromises.delete(sessionId);
      try {
        if (session.pty) {
          session.pty.kill();
        } else if (session.type === 'local' && session.childProcess) {
          session.childProcess.kill('SIGTERM');
        } else {
          session.stream?.end();
          session.client?.end();
        }
      } catch (error) {
        console.error(`关闭会话 ${sessionId} 失败:`, error);
      }
      this.sessions.delete(sessionId);
    }
  }

  /**
   * 关闭所有会话
   * 传 ownerId 时只关这个账号的会话：这是「关闭全部」按钮的实现，
   * 不传的调用方只允许是进程退出/销毁（全量清理）。
   */
  closeAllSessions(ownerId?: string): void {
    for (const [sessionId] of this.sessions) {
      if (ownerId && this.sessionMetadata.get(sessionId)?.ownerId !== ownerId) continue;
      this.closeSession(sessionId);
    }
  }

  /**
   * 紧急断开：关掉某个账号的全部终端，并抹掉它名下的 tab 记录。
   *
   * 与 closeAllSessions 的差别在于必须连元数据一起删：只关进程不删行，
   * 对方刷新页面时 restoreOrCreateTabs 还会把 tab 建回来并重连，等于没断开。
   * WebSocket 由调用方通过 socket-registry 关（本模块不知道宿主），令牌吊销也在路由层做。
   */
  async forceDisconnectUser(ownerId: string): Promise<number> {
    if (!ownerId) return 0;

    // 先把目标 id 收齐再动手：边遍历 Map 边删会跳过后续条目
    const targetIds = new Set<string>();
    for (const [sessionId, meta] of this.sessionMetadata) {
      if (meta.ownerId === ownerId) targetIds.add(sessionId);
    }
    for (const sessionId of this.sessions.keys()) {
      if (this.sessionMetadata.get(sessionId)?.ownerId === ownerId) targetIds.add(sessionId);
    }

    for (const sessionId of targetIds) {
      this.closeSession(sessionId);
    }
    for (const sessionId of targetIds) {
      this.sessionMetadata.delete(sessionId);
      this.createdSessionIds.delete(sessionId);
      try {
        await deleteSessionMeta(sessionId, ownerId);
      } catch (error: any) {
        // 删行失败不能中断断开：进程已经关了，残留一条刷新时会失败的记录可以接受
        console.error(`[SSH] forceDisconnect: 删除会话元数据 ${sessionId} 失败:`, error?.message || error);
      }
    }
    console.log(`[SSH] forceDisconnectUser: 账号 ${ownerId}，断开 ${targetIds.size} 个会话`);
    return targetIds.size;
  }

  /** 注入传输审计写入器（宿主只需在 index.ts 里接一次） */
  setTransferLogger(logger: TransferAuditLogger): void {
    this.transferLogger = logger;
  }

  /**
   * 落一条传输审计。
   * 没有归属账号就不写：那条记录谁都不会看到，写它只是制造噪声。
   */
  private recordTransfer(
    sessionId: string,
    direction: 'upload' | 'download',
    targetPath: string,
    bytes: number,
    startedAt: number,
    errorText: string,
  ): void {
    const logger = this.transferLogger;
    if (!logger) return;
    const meta = this.sessionMetadata.get(sessionId);
    if (!meta?.ownerId) return;
    logger({
      ownerId: meta.ownerId,
      sessionId,
      sessionName: meta.name || '',
      connectionId: meta.connectionId || '',
      direction,
      path: targetPath,
      bytes,
      durationMs: Math.max(0, Date.now() - startedAt),
      ok: !errorText,
      error: errorText,
    });
  }

  /**
   * 上传（带审计）。所有调用点一律走这个包装，不要直接调 uploadFileViaSftp：
   * 传输入口有四个（HTTP、WS 单消息、WS 分块、Electron IPC），
   * 在收口处记一次比在每个入口各记一遍可靠。
   */
  async uploadFileTracked(sessionId: string, remotePath: string, fileBuffer: Buffer): Promise<number> {
    const startedAt = Date.now();
    try {
      const bytes = await this.uploadFileViaSftp(sessionId, remotePath, fileBuffer);
      this.recordTransfer(sessionId, 'upload', remotePath, bytes, startedAt, '');
      return bytes;
    } catch (error: any) {
      this.recordTransfer(sessionId, 'upload', remotePath, 0, startedAt, error?.message || String(error));
      throw error;
    }
  }

  /** 同 uploadFileTracked，方向反过来 */
  async downloadFileTracked(sessionId: string, remotePath: string): Promise<Buffer> {
    const startedAt = Date.now();
    try {
      const buf = await this.downloadFile(sessionId, remotePath);
      this.recordTransfer(sessionId, 'download', remotePath, buf.length, startedAt, '');
      return buf;
    } catch (error: any) {
      this.recordTransfer(sessionId, 'download', remotePath, 0, startedAt, error?.message || String(error));
      throw error;
    }
  }

  /**
   * 获取 SSH 会话的当前工作目录。
   * 优先级（前 3 步都走独立 exec 通道，对交互式终端零影响）：
   *   1) 缓存的 session.cwd —— 由 cd 跟踪 + 后台刷新共同维护，绝大多数情况直接命中
   *   2) 缓存的 shell PID → readlink /proc/<pid>/cwd（一次调用，最准）
   *   3) 完整进程探测（shell + rz/sz）：rz 运行时的 cwd 就是文件将要写入的目录
   *   4) 向交互式 shell 注入 printf $PWD —— 会 Ctrl+C 打断前台进程，
   *      仅在 allowShellProbe 为真（即确认不在 rz/文件上传过程中）时使用
   *
   * @param opts.allowShellProbe 是否允许注入式探测。rz 正在等待接收文件时必须传 false，
   *                             否则 Ctrl+C 会打断 rz，且注入的命令会被 rz 当作数据吞掉。
   * @param opts.preferTransferProcess 优先采用 rz/sz 进程的 cwd（rz 写文件的目录就是它自己的
   *                                   cwd，比推断出来的 shell 目录更权威）。
   * @param opts.force 强制重新探测，忽略缓存（用户手动点"重新检测"、上传前兜底时使用）。
   *
   * 缓存有效期 CWD_CACHE_TTL：超过该时间没能再次成功解析目录，就认为缓存不可信
   * （例如后台 exec 探测一直失败），此时宁可返回空让前端提示手填，
   * 也不能把陈旧的（很可能是家目录的）路径当成当前目录 —— 那会导致文件传错位置。
   */
  async getSessionCwd(
    sessionId: string,
    opts: { allowShellProbe?: boolean; preferTransferProcess?: boolean; force?: boolean } = {},
  ): Promise<string> {
    return (await this.getSessionCwdDetailed(sessionId, opts)).cwd;
  }

  /**
   * 同 getSessionCwd，但额外返回可信度。
   *
   * reliable=false 的典型场景：`sudo su` / `su` 之后，用户真正在用的 shell 属于 root，
   * 而 exec 通道跑在登录用户下，/proc/<pid>/cwd 需要 ptrace 权限、读不到，
   * 探测结果退化成「唯一读得到的那个进程」（往往是登录 shell = 家目录）。
   * 调用方必须据此改向交互式 shell 询问或让用户确认，不能直接拿它当结论。
   */
  async getSessionCwdDetailed(
    sessionId: string,
    opts: { allowShellProbe?: boolean; preferTransferProcess?: boolean; force?: boolean } = {},
  ): Promise<{ cwd: string; reliable: boolean }> {
    const allowShellProbe = opts.allowShellProbe !== false;
    const session = this.sessions.get(sessionId);
    if (!session) return { cwd: '', reliable: false };

    const cached = session.cwd && session.cwd.startsWith('/') ? session.cwd : '';
    const cacheFresh = !!cached && !!session.cwdAt && (Date.now() - session.cwdAt) < CWD_CACHE_TTL;

    const commit = (cwd: string, reliable: boolean) => {
      session.cwd = cwd;
      session.cwdAt = Date.now();
      session.cwdReliable = reliable;
      console.log(`[SSH] getSessionCwd: '${cwd}' reliable=${reliable}`);
      return { cwd, reliable };
    };

    // 0) 强制刷新：按可信度从高到低依次尝试，拿到结果立即返回；
    //    全部失败时只在缓存仍然新鲜的情况下才用缓存兜底，绝不把不可信的猜测当当前目录。
    if (opts.force) {
      let probed = '';

      // 0.1) 向 shell 询问（最权威）。调用方（上传前兜底、用户点"重新检测"）已确保
      //      终端处于可打断状态；rz 把终端设为 raw 模式时 Ctrl+C 只是普通字节，
      //      探测会失败并落到 0.2，不会污染结果。
      if (allowShellProbe) {
        let probed = await this.probeCwdViaShell(sessionId);
        if (!probed) probed = await this.probeCwdViaShell(sessionId);
        if (probed.startsWith('/')) return commit(probed, true);
      }

      // 0.2) 进程探测：rz/sz 自己的 cwd 最权威（它就是文件要写入的目录）。
      if (session.type === 'ssh' && session.client) {
        const probe = await this.probeSessionProcess(sessionId);
        if (probe.shellPid) session.shellPid = probe.shellPid;
        if (probe.xferCwd.startsWith('/')) return commit(probe.xferCwd, true);

        // 可信的 shell 进程目录（能读到所有同源进程）：直接用，无需再麻烦用户。
        if (probe.shellCwd.startsWith('/') && probe.reliable) {
          return commit(probe.shellCwd, true);
        }
        // 不可信（sudo su 等只读到部分进程）：优先用「用户刚敲的 cd」跟踪值，
        // 它最贴近真实意图；最后才退回不可信的进程推断，绝不能把登录 shell 家目录
        // 当成当前目录（那会让文件传到错误的位置）。
        const trackedFresh = !!cached && !!session.cwdAt && (Date.now() - session.cwdAt) < CWD_TRACK_GRACE;
        if (trackedFresh) return commit(cached, true);
        if (probe.shellCwd.startsWith('/')) return commit(probe.shellCwd, probe.reliable);
      }

      const forcedFallback = cacheFresh ? cached : '';
      console.log(
        `[SSH] getSessionCwd: forced probe failed for ${sessionId} ` +
        `(allowShellProbe=${allowShellProbe}, staleCache=${cached || '-'}, returning='${forcedFallback}')`,
      );
      return { cwd: forcedFallback, reliable: false };
    }

    // 0.5) rz/sz 正在等待传输：直接取 rz 进程自身的 cwd。
    //      这是最权威的来源 —— rz 由用户所在的 shell 启动，其 cwd 就是文件要写入的目录，
    //      不会受"登录 shell 与实际交互 shell 不是同一个进程"的影响。
    if (opts.preferTransferProcess && session.type === 'ssh' && session.client) {
      const probe = await this.probeSessionProcess(sessionId);
      if (probe.shellPid) session.shellPid = probe.shellPid;
      const cwd = probe.xferCwd || probe.shellCwd;
      if (cwd) return commit(cwd, probe.reliable);
    }

    // 1) 缓存命中（且未过期、未强制刷新）
    //    注意：缓存值本身不可信时必须重新探测，不能直接用 ——
    //    那正是"sudo su 后上次探测只拿到登录 shell 家目录"的情况，
    //    若在这里直接返回，错误目录会被一直沿用，警告也就永远消不掉。
    if (cached && cacheFresh && session.cwdReliable !== false) {
      return { cwd: cached, reliable: true };
    }

    // 2) 已知 shell PID：直接读 /proc
    // inferredCwd：进程探测得到的推断值，可信则立即采用，不可信时留作最后兜底
    let inferredCwd = '';
    if (session.type === 'ssh' && session.client) {
      if (session.shellPid) {
        const cwd = await this.readPidCwd(sessionId, session.shellPid);
        if (cwd) return commit(cwd, true);
        session.shellPid = undefined;
      }

      // 3) 完整进程探测（默认 shell 优先，rz 场景下优先 rz 进程自身的 cwd）
      const probe = await this.probeSessionProcess(sessionId);
      if (probe.shellPid) session.shellPid = probe.shellPid;
      const cwd = (opts.preferTransferProcess && probe.xferCwd)
        ? probe.xferCwd
        : (probe.shellCwd || probe.xferCwd);
      // 只有结果可信才直接采用。不可信（sudo su 后只能读到登录 shell）时必须继续
      // 走第 4 步向交互式 shell 询问 —— 否则会把登录 shell 的家目录当成当前目录，
      // 文件就传到错误的位置了（这正是"老是传到 /home/ubuntu"的根因）。
      if (cwd && probe.reliable) return commit(cwd, true);
      // 不允许注入式探测（rz 正在等待接收）：只能用这个推断值，如实标记不可信，
      // 由前端提示用户核对或改走 ZMODEM 直发。
      if (cwd && !allowShellProbe) return commit(cwd, false);
      inferredCwd = cwd || '';
    }

    // 4) 注入式探测（会打断前台进程）
    if (allowShellProbe) {
      let cwd = await this.probeCwdViaShell(sessionId);
      if (!cwd) cwd = await this.probeCwdViaShell(sessionId);
      if (cwd.startsWith('/')) return commit(cwd, true);
    }

    // 注入式探测也失败：退回进程推断值（有总比没有强，前端会提示用户核对）
    if (inferredCwd) return commit(inferredCwd, false);

    // 全部失败：缓存已过期时返回空（让前端提示手填），避免把陈旧目录当当前目录使用
    const fallback = cacheFresh ? cached : '';
    console.log(
      `[SSH] getSessionCwd: probes failed for ${sessionId} ` +
      `(allowShellProbe=${allowShellProbe}, staleCache=${cached || '-'}, returning='${fallback}')`,
    );
    return { cwd: fallback, reliable: false };
  }

  /** 向交互式 shell 注入 printf $PWD 探测 CWD（会先 Ctrl+C 打断前台进程） */
  private async probeCwdViaShell(sessionId: string): Promise<string> {
    const marker = `__AetherOps_CWD_${Date.now()}__`;
    // 先发送 Ctrl+C 中断可能正在运行的前台进程（如 rz、vim、top 等），
    // 否则 printf 命令会被前台进程吞掉，shell 不会执行
    this.writeData(sessionId, '\x03');
    await new Promise(r => setTimeout(r, 200));
    // Ctrl+U 清空当前输入行：若行内还有残留字符，注入的命令会被拼接成无效命令而拿不到结果
    this.writeData(sessionId, '\x15');
    await new Promise(r => setTimeout(r, 150));

    // 启动捕获后发送命令（marker 行输出完整就立即返回，通常几百毫秒）
    const stopWhen = (text: string) => {
      const i = text.indexOf(marker);
      if (i < 0) return false;
      const after = text.slice(i + marker.length);
      return after.includes('\n') || after.length > 80;
    };
    const outputPromise = this.captureOutput(sessionId, 3000, stopWhen);
    this.writeData(sessionId, ` printf '\\n${marker}:%s\\n' "$PWD"\r`);
    const output = await outputPromise;
    // 更彻底的 ANSI 清理：OSC / CSI / 其它有界转义（不得使用会吞正文的贪婪兜底）
    const cleaned = stripAnsiEscapes(output).replace(/\r/g, '');
    const isCommandEcho = (text: string) => (
      text.includes('printf') ||
      text.includes('$PWD') ||
      text.includes('%s') ||
      text.includes('echo') ||
      text.includes('$(pwd)')
    );
    const isValidCwd = (cwd: string) => cwd.startsWith('/') && !isCommandEcho(cwd);

    for (const line of cleaned.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || isCommandEcho(trimmed)) continue;

      // 匹配 marker 开头的真实输出行，跳过命令回显行
      if (trimmed.startsWith(marker + ':')) {
        const cwd = trimmed.substring(marker.length + 1).trim();
        if (isValidCwd(cwd)) {
          console.log(`[SSH] probeCwdViaShell parsed: '${cwd}'`);
          return cwd;
        }
      }
      // 兜底：如果 marker 被 ANSI 序列打断，尝试用 includes 匹配
      if (trimmed.includes(marker + ':')) {
        const idx = trimmed.indexOf(marker + ':');
        const cwd = trimmed.substring(idx + marker.length + 1).trim();
        if (isValidCwd(cwd)) {
          console.log(`[SSH] probeCwdViaShell parsed (fallback): '${cwd}'`);
          return cwd;
        }
      }
    }
    console.log(`[SSH] probeCwdViaShell: no marker found: ${JSON.stringify(cleaned.substring(0, 500))}`);
    return '';
  }

  /**
   * 通过 SFTP 上传文件到远程服务器（绕过 PTY，速度快）
   * @param sessionId 会话 ID
   * @param remotePath 远程文件路径（相对路径或绝对路径）
   * @param base64Data 文件的 base64 编码数据
   * @returns 写入的字节数
   */
  async uploadFileViaSftp(sessionId: string, remotePath: string, fileBuffer: Buffer): Promise<number> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);

    // 本地会话：直接写文件。路径必须先过闸门（拦应用数据目录与文件系统根），
    // 相对路径沿用旧行为按 process.cwd() 解析。
    if (session.type === 'local') {
      const fullPath = assertLocalWritePath(remotePath);
      const buf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer);
      await fs.promises.writeFile(fullPath, buf);
      console.log(`[SSH] Local upload: ${buf.length} bytes -> ${fullPath}`);
      return buf.length;
    }

    if (session.type !== 'ssh' || !session.client) {
      throw new Error('File upload is only supported for SSH / local sessions');
    }

    console.log(`[SSH] SFTP upload: ${fileBuffer.length} bytes`);

    // 解析相对路径：必须通过交互式 shell 获取当前 CWD。
    // 注意：不能 fallback 到 SFTP realpath('.')，它通常是登录 home 目录，会导致文件传错位置。
    let fullPath = remotePath;
    if (!remotePath.startsWith('/')) {
      console.log(`[SSH] Getting shell CWD...`);
      const cwd = await this.getSessionCwd(sessionId);
      console.log(`[SSH] Shell CWD: '${cwd}'`);
      if (!cwd || !cwd.startsWith('/')) {
        throw new Error('无法获取当前终端目录，请确认终端处于正常 Shell 提示符状态后重试');
      }
      fullPath = `${cwd.replace(/\/$/, '')}/${remotePath}`;
    }
    console.log(`[SSH] SFTP upload path: ${remotePath} -> ${fullPath}`);

    // 使用 Promise + 超时包装（120秒，大文件需要更多时间）
    const SFTP_TIMEOUT = 120000;
    return new Promise<number>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; reject(new Error(`SFTP timeout after ${SFTP_TIMEOUT / 1000}s`)); }
      }, SFTP_TIMEOUT);

      const finish = (err: Error | null, bytes?: number) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(bytes!);
      };

      const doSftpWrite = (targetPath: string, callback: (err: Error | null) => void, isRetry = false) => {
        console.log(`[SSH] SFTP getting subsystem (reuse=${!!session.sftp})...`);
        this.getSftp(sessionId).then((sftp) => {
          if (done) return;
          console.log(`[SSH] SFTP writing ${fileBuffer.length} bytes to ${targetPath}...`);

          sftp.open(targetPath, 'w', (openErr: Error | undefined, fd: number) => {
            if (done) return;
            if (openErr) {
              console.error(`[SSH] SFTP open error: ${openErr.message}`);
              // channel 类故障（达到 MaxSessions 上限 / channel 已失效）：重建实例后重试一次
              if (!isRetry && /channel|not open|closed|failure/i.test(openErr.message)) {
                console.log('[SSH] SFTP channel broken, recreating subsystem and retrying once');
                this.invalidateSftp(sessionId);
                setTimeout(() => { if (!done) doSftpWrite(targetPath, callback, true); }, 300);
                return;
              }
              callback(new Error('SFTP open failed: ' + openErr.message));
              return;
            }

            sftp.write(fd, fileBuffer, 0, fileBuffer.length, 0, (writeErr: Error | undefined) => {
              if (done) return;
              if (writeErr) {
                console.error(`[SSH] SFTP write error: ${writeErr.message}`);
                sftp.close(fd, () => {});
                callback(new Error('SFTP write failed: ' + writeErr.message));
                return;
              }

              sftp.close(fd, (closeErr: Error | undefined) => {
                if (done) return;
                if (closeErr) {
                  callback(new Error('SFTP close failed: ' + closeErr.message));
                  return;
                }
                callback(null);
              });
            });
          });
        }).catch((initErr: any) => {
          if (done) return;
          // 建立 subsystem 就可能 "Channel open failure"（MaxSessions 上限）：重建后重试一次
          if (!isRetry && /channel|failure|closed|not open/i.test(initErr?.message || '')) {
            console.log('[SSH] SFTP init failed, recreating subsystem and retrying once');
            this.invalidateSftp(sessionId);
            setTimeout(() => { if (!done) doSftpWrite(targetPath, callback, true); }, 300);
            return;
          }
          callback(new Error(initErr?.message || 'SFTP init failed'));
        });
      };

      // 先尝试直接写入目标路径
      doSftpWrite(fullPath, (err) => {
        if (done) return;
        if (!err) {
          // 直接写入成功，验证文件
          console.log(`[SSH] SFTP direct write succeeded, verifying...`);
          this.getSftp(sessionId).then((sftp) => {
            if (done) return;
            sftp.stat(fullPath, (statErr: Error | undefined, stats: any) => {
              if (done) return;
              if (statErr || stats.size !== fileBuffer.length) {
                finish(new Error('SFTP verify failed'));
              } else {
                console.log(`[SSH] SFTP upload verified: ${fullPath} (${stats.size} bytes)`);
                finish(null, fileBuffer.length);
              }
            });
          }).catch((statInitErr: any) => {
            if (done) return;
            finish(new Error(statInitErr?.message || 'SFTP verify init failed'));
          });
          return;
        }

        // 权限不足 → fallback: 写入远端临时文件再用 shell mv（同用户，不提权）
        //
        // 只做「同用户」的 mv：目录可写但文件本身不归你时，SFTP 的 open('w') 会失败，
        // 而 rename 只要求目录写权限，所以 mv 能成。
        // 绝不自动 sudo —— 那等于把「上传」变成「静默提权」，sudo 的失败信息还会顺带泄露 sudoers 状态；
        // 权限不够就明确报错，让用户自己决定怎么处理。
        if (err.message.includes('Permission denied') || err.message.includes('permission')) {
          // 临时名必须不可预测：/tmp 是全局可写目录，可预测的名字会被别人先建一个软链抢注
          const tmpPath = `/tmp/.aetherops_upload_${crypto.randomBytes(16).toString('hex')}`;
          console.log(`[SSH] Permission denied on ${fullPath}, falling back to ${tmpPath} + mv`);

          doSftpWrite(tmpPath, async (tmpErr) => {
            if (done) return;
            if (tmpErr) {
              finish(new Error('SFTP fallback write failed: ' + tmpErr.message));
              return;
            }

            // 通过已有 shell stream 执行 mv（避免 exec channel 挂起）
            try {
              const mvCmd = `mv -f ${shellQuote(tmpPath)} ${shellQuote(fullPath)}`;
              console.log(`[SSH] Shell exec: ${mvCmd}`);
              const mvMarker = `__AetherOps_MV_${Date.now()}__`;
              const captureP = this.captureOutput(sessionId, 5000);
              this.writeData(sessionId, `${mvCmd} && echo ${mvMarker}:OK || echo ${mvMarker}:FAIL\r`);
              const mvOutput = await captureP;
              console.log(`[SSH] mv output: ${JSON.stringify(mvOutput.substring(0, 200))}`);

              if (mvOutput.includes(`${mvMarker}:OK`)) {
                console.log(`[SSH] SFTP upload via mv: ${fullPath} (${fileBuffer.length} bytes)`);
                finish(null, fileBuffer.length);
                return;
              }

              // mv 失败：把临时文件收掉，别在 /tmp 里留垃圾
              this.writeData(sessionId, `rm -f ${shellQuote(tmpPath)}\r`);
              finish(new Error(
                `上传失败：当前账号无权写入 ${fullPath}。`
                + '请确认目录权限，或改用有权限的账号登录后重试（不会自动提权）',
              ));
            } catch (mvErr: any) {
              finish(new Error('Shell mv failed: ' + mvErr.message));
            }
          });
        } else {
          finish(err);
        }
      });
    });
  }

 // ========== 定时清理僵尸 Session ==========

  /**
   * 启动定时清理任务（每 30 秒执行一次）
   * 清理磁盘上存在但进程已不存在的 session 元数据
   * 仅在本实例曾创建过 session 时才执行（避免渲染进程实例误删主进程的数据）
   */
  private startPeriodicCleanup(): void {
    const CLEANUP_INTERVAL = 30000; // 30 秒
    this.cleanupTimer = setInterval(() => {
      this.cleanupZombieSessions().catch((e) => console.error('[SSH] Periodic cleanup error:', e));
    }, CLEANUP_INTERVAL);
    // 避免定时器阻止 Node.js 进程正常退出
    if (this.cleanupTimer && typeof this.cleanupTimer === 'object' && 'unref' in this.cleanupTimer) {
      this.cleanupTimer.unref();
    }
  }

  /**
   * 清理僵尸 session：本实例创建过、句柄已经不在了的那些。
   *
   * 只清 createdSessionIds，不遍历库里的全部行：sessions 表可能被多个实例共用，
   * 别的实例正在用的终端在本进程里当然没有句柄，按旧写法会当成僵尸删掉 ——
   * 对端下一轮 loadSessionsFromDb 就会发现行没了，指标采集随之停摆，
   * 大屏上就是「终端开着但没数据」。
   */
  private async cleanupZombieSessions(): Promise<void> {
    // 仅当本实例曾创建过 session 时才执行清理（主进程实例）
    if (!this.hasCreatedSession) return;
    // 先把库里的最新状态合进来（名字/系统上下文可能被对端改过）
    await this.loadSessionsFromDb();

    const toRemove: string[] = [];
    for (const sid of this.createdSessionIds) {
      if (!this.sessions.has(sid)) toRemove.push(sid);
    }

    if (toRemove.length > 0) {
      for (const sid of toRemove) {
        this.sessionMetadata.delete(sid);
        this.createdSessionIds.delete(sid);
        await deleteSessionMeta(sid);
      }
      console.log(`[SSH] Periodic cleanup: removed ${toRemove.length} zombie session(s): ${toRemove.join(', ')}`);
    }
  }

  /**
   * 停止定时清理（应用退出时调用）
   */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.closeAllSessions();
  }

  /**
   * 获取活跃会话数量
   */
  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * 获取所有活跃会话 ID
   */
  getActiveSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  // ========== 文件管理（SFTP / 本地 fs） ==========

  /**
   * 获取（并复用）SFTP 客户端（ssh2 的 sftp 子系统）
   *
   * 必须复用：OpenSSH 默认 MaxSessions=10，而每次 client.sftp() 都会新开一个
   * subsystem channel。若每次调用都新建且不关闭，几次之后就会
   * "Channel open failure: open failed"，表现为上传时好时坏、重连后又正常。
   */
  private getSftp(sessionId: string): Promise<any> {
    const session = this.sessions.get(sessionId);
    if (!session || !session.client) {
      return Promise.reject(new Error('SFTP is only available for SSH sessions'));
    }
    if (session.sftp) return Promise.resolve(session.sftp);

    const pending = this.sftpPromises.get(sessionId);
    if (pending) return pending;

    const p = new Promise<any>((resolve, reject) => {
      session.client!.sftp((err: Error | undefined, sftp: any) => {
        this.sftpPromises.delete(sessionId);
        if (err || !sftp) {
          reject(new Error('SFTP init failed: ' + (err?.message || 'unknown')));
          return;
        }
        session.sftp = sftp;
        // 实例出错/关闭后丢弃，下次自动重建
        const drop = () => {
          if (session.sftp === sftp) session.sftp = undefined;
        };
        try {
          sftp.on('error', drop);
          sftp.on('close', drop);
        } catch { /* ignore */ }
        resolve(sftp);
      });
    });
    this.sftpPromises.set(sessionId, p);
    return p;
  }

  /** 丢弃并关闭失效的 SFTP 实例（下次使用时重建） */
  private invalidateSftp(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    const sftp = session?.sftp;
    if (!sftp) return;
    session!.sftp = undefined;
    this.sftpPromises.delete(sessionId);
    try { sftp.end(); } catch { /* ignore */ }
  }

  /**
   * 列出远程（或本地）目录内容
   */
  async listDirectory(sessionId: string, remotePath: string): Promise<RemoteFileInfo[]> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);

    if (session.type === 'ssh' && session.client) {
      // 空路径沿用旧默认（根目录）。远端分支此前完全没有路径校验：SFTP 读的是别人机器上的
      // 东西，而前端 / AI 的路径来源可能已被污染，所以与本地分支一样先过闸门。
      return this.listViaSftp(sessionId, assertRemoteReadPath(remotePath || '/'));
    }
    if (session.type === 'local') {
      // 空路径沿用旧默认（家目录），但家目录以外的东西一律要过闸门
      return this.listViaLocal(assertLocalReadPath(remotePath || process.env.HOME || os.homedir()));
    }
    throw new Error('File management is only supported for SSH / local sessions');
  }

  /**
   * 创建远程目录
   */
  async makeDirectory(sessionId: string, remotePath: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);
    if (session.type === 'ssh' && session.client) {
      const target = assertRemoteWritePath(remotePath);
      const sftp = await this.getSftp(sessionId);
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(target, (err: Error | undefined) => err ? reject(err) : resolve());
      });
      return;
    }
    if (session.type === 'local') {
      await fs.promises.mkdir(assertLocalWritePath(remotePath), { recursive: true });
      return;
    }
    throw new Error('File management is only supported for SSH / local sessions');
  }

  /**
   * 删除远程文件或目录（目录递归删除）
   */
  async removePath(sessionId: string, remotePath: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);
    if (session.type === 'ssh' && session.client) {
      const sftp = await this.getSftp(sessionId);
      // 递归删除没有撤销键：远端文件系统根与顶层目录一律拒绝（与本地分支同一口径）
      await this.removeRecursive(sftp, assertRemoteRemovePath(remotePath));
      return;
    }
    if (session.type === 'local') {
      // 递归删除没有撤销键：顶层目录 / 家目录 / 系统目录树 / 应用数据目录一律拒绝
      await fs.promises.rm(assertLocalRemovePath(remotePath), { recursive: true, force: true });
      return;
    }
    throw new Error('File management is only supported for SSH / local sessions');
  }

  /**
   * 重命名 / 移动远程文件或目录
   */
  async renamePath(sessionId: string, oldPath: string, newPath: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);
    if (session.type === 'ssh' && session.client) {
      const from = assertRemoteWritePath(oldPath);
      const to = assertRemoteWritePath(newPath);
      const sftp = await this.getSftp(sessionId);
      await new Promise<void>((resolve, reject) => {
        sftp.rename(from, to, (err: Error | undefined) => err ? reject(err) : resolve());
      });
      return;
    }
    if (session.type === 'local') {
      const from = assertLocalWritePath(oldPath);
      const to = assertLocalWritePath(newPath);
      await fs.promises.rename(from, to);
      return;
    }
    throw new Error('File management is only supported for SSH / local sessions');
  }

  /**
   * 下载远程文件，返回 Buffer
   */
  async downloadFile(sessionId: string, remotePath: string): Promise<Buffer> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);

    const MAX_DOWNLOAD_SIZE = 200 * 1024 * 1024; // 200MB

    if (session.type === 'ssh' && session.client) {
      const target = assertRemoteReadPath(remotePath);
      const sftp = await this.getSftp(sessionId);
      // 预检查文件大小，防止大文件 OOM
      const stat = await new Promise<any>((resolve, reject) => {
        sftp.stat(target, (err: Error | undefined, attrs: any) => err ? reject(err) : resolve(attrs));
      }).catch(() => null);
      if (stat && typeof stat.size === 'number' && stat.size > MAX_DOWNLOAD_SIZE) {
        throw new Error(`文件过大 (${(stat.size / 1024 / 1024).toFixed(1)}MB)，超过 200MB 限制，请使用终端 scp/sz 下载`);
      }
      return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const stream = sftp.createReadStream(target);
        stream.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', (e: Error) => reject(e));
      });
    }
    if (session.type === 'local') {
      const localPath = assertLocalReadPath(remotePath);
      // 预检查本地文件大小
      const localStat = await fs.promises.stat(localPath).catch(() => null);
      if (localStat && localStat.size > MAX_DOWNLOAD_SIZE) {
        throw new Error(`文件过大 (${(localStat.size / 1024 / 1024).toFixed(1)}MB)，超过 200MB 限制，请使用终端 scp/sz 下载`);
      }
      return fs.promises.readFile(localPath);
    }
    throw new Error('File management is only supported for SSH / local sessions');
  }

  /**
   * 读取文件开头若干字节（AI 的 read_file 走这条路）。
   *
   * 为什么不用 downloadFile：那个为了保存完整文件会把整个文件读进内存（上限 200MB），
   * 而这里只需要「看一眼」，拿一个 2GB 的日志会把进程打爆。先用 stat 拿大小，
   * 再按 byte range 只读前面一段，超出部分只回报 truncated。
   */
  async readFileHead(
    sessionId: string,
    remotePath: string,
    maxBytes = 64 * 1024,
  ): Promise<{ text: string; bytes: number; size: number; truncated: boolean }> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);
    const limit = Math.max(1, Math.min(maxBytes, 1024 * 1024));

    if (session.type === 'ssh' && session.client) {
      // AI 侧已先过 assertReadablePath，这里再收一次口：readFileHead 是公开方法，
      // 任何调用者（包括未来的新工具）都不该绕过凭据类路径的闸门。重复校验是幂等的。
      const target = assertRemoteReadPath(remotePath);
      const sftp = await this.getSftp(sessionId);
      const stat = await new Promise<any>((resolve, reject) => {
        sftp.stat(target, (err: Error | undefined, attrs: any) => err ? reject(err) : resolve(attrs));
      });
      if (typeof stat?.isDirectory === 'function' && stat.isDirectory()) {
        throw new Error('Not a regular file (it is a directory)');
      }
      const size = Number(stat?.size) || 0;
      if (size === 0) return { text: '', bytes: 0, size: 0, truncated: false };
      const buf = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const stream = sftp.createReadStream(target, { start: 0, end: Math.min(size, limit) - 1 });
        stream.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', (e: Error) => reject(e));
      });
      return {
        text: buf.toString('utf8'),
        bytes: buf.length,
        size,
        truncated: size > buf.length,
      };
    }

    if (session.type === 'local') {
      const localPath = assertLocalReadPath(remotePath);
      const stat = await fs.promises.stat(localPath);
      if (!stat.isFile()) throw new Error('Not a regular file');
      const size = stat.size;
      const length = Math.min(size, limit);
      const handle = await fs.promises.open(localPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, 0);
        return {
          text: buf.subarray(0, bytesRead).toString('utf8'),
          bytes: bytesRead,
          size,
          truncated: size > bytesRead,
        };
      } finally {
        await handle.close();
      }
    }

    throw new Error('File reading is only supported for SSH / local sessions');
  }

  /**
   * 获取会话默认目录（SSH: SFTP 起始目录 / 本地: 用户家目录）
   */
  async getDefaultDirectory(sessionId: string): Promise<string> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found: ' + sessionId);
    if (session.type === 'ssh' && session.client) {
      const sftp = await this.getSftp(sessionId);
      return new Promise<string>((resolve, reject) => {
        sftp.realpath('.', (err: Error | undefined, p: string) => err ? reject(err) : resolve(p));
      });
    }
    if (session.type === 'local') {
      return process.env.HOME || require('os').homedir();
    }
    throw new Error('File management is only supported for SSH / local sessions');
  }

  private async listViaSftp(sessionId: string, remotePath: string): Promise<RemoteFileInfo[]> {
    const sftp = await this.getSftp(sessionId);
    const list = await new Promise<any[]>((resolve, reject) => {
      sftp.readdir(remotePath, (err: Error | undefined, entries: any[]) => err ? reject(err) : resolve(entries));
    });
    const result: RemoteFileInfo[] = list
      .filter((e) => e.filename !== '.' && e.filename !== '..')
      .map((entry) => this.entryToInfo(entry, remotePath));
    return this.sortFileList(result);
  }

  private async listViaLocal(localPath: string): Promise<RemoteFileInfo[]> {
    const base = localPath || process.env.HOME || require('os').homedir();
    const names = await fs.promises.readdir(base);
    const result: RemoteFileInfo[] = [];
    for (const name of names) {
      const full = path.join(base, name);
      let stats;
      try {
        stats = await fs.promises.lstat(full);
      } catch {
        continue;
      }
      result.push(this.statToInfo(name, full, stats));
    }
    return this.sortFileList(result);
  }

  private entryToInfo(entry: any, parentPath: string): RemoteFileInfo {
    const attrs = entry.attrs || {};
    const mode = attrs.mode || 0;
    const isDirectory = (mode & 0o170000) === 0o040000;
    const isSymbolicLink = (mode & 0o170000) === 0o120000;
    return {
      name: entry.filename,
      path: parentPath.replace(/\/$/, '') + '/' + entry.filename,
      size: attrs.size ?? 0,
      mtime: (attrs.mtime ?? 0) * 1000,
      atime: (attrs.atime ?? 0) * 1000,
      isDirectory,
      isFile: (mode & 0o170000) === 0o100000,
      isSymbolicLink,
      mode,
      permissions: modeToPermissions(mode),
      owner: String(attrs.uid ?? ''),
      group: String(attrs.gid ?? ''),
    };
  }

  private statToInfo(name: string, full: string, stats: fs.Stats): RemoteFileInfo {
    const mode = stats.mode;
    const isDirectory = stats.isDirectory();
    const isSymbolicLink = stats.isSymbolicLink();
    return {
      name,
      path: full,
      size: stats.size,
      mtime: stats.mtimeMs,
      atime: stats.atimeMs,
      isDirectory,
      isFile: stats.isFile(),
      isSymbolicLink,
      mode,
      permissions: modeToPermissions(mode),
      owner: String(stats.uid),
      group: String(stats.gid),
    };
  }

  private sortFileList(list: RemoteFileInfo[]): RemoteFileInfo[] {
    return list.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  private async removeRecursive(sftp: any, p: string): Promise<void> {
    const stat = await new Promise<any>((resolve, reject) => {
      sftp.lstat(p, (err: Error | undefined, attrs: any) => err ? reject(err) : resolve(attrs));
    }).catch((e) => { console.warn(`[SSH] removeRecursive: lstat failed for ${p}:`, e?.message || e); return null; });
    if (!stat) {
      console.warn(`[SSH] removeRecursive: skipping ${p} (unable to stat)`);
      return;
    }
    const mode = stat.mode || 0;
    if ((mode & 0o170000) === 0o040000) {
      const list = await new Promise<any[]>((resolve, reject) => {
        sftp.readdir(p, (err: Error | undefined, entries: any[]) => err ? reject(err) : resolve(entries));
      });
      for (const item of list) {
        if (item.filename === '.' || item.filename === '..') continue;
        await this.removeRecursive(sftp, p.replace(/\/$/, '') + '/' + item.filename);
      }
      await new Promise<void>((resolve, reject) => {
        sftp.rmdir(p, (err: Error | undefined) => err ? reject(err) : resolve());
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(p, (err: Error | undefined) => err ? reject(err) : resolve());
      });
    }
  }
}

/** 将数字权限位转换为 ls -l 风格的字符串（如 'rwxr-xr-x'），处理 setuid/setgid/sticky 位 */
export function modeToPermissions(mode: number): string {
  const typeChar =
    (mode & 0o170000) === 0o040000 ? 'd'
    : (mode & 0o170000) === 0o120000 ? 'l'
    : '-';
  const symbols = 'rwxrwxrwx';
  let str = '';
  for (let i = 0; i < 9; i++) {
    str += (mode & (1 << (8 - i))) ? symbols[i] : '-';
  }
  // 处理特殊权限位：setuid(4)、setgid(2)、sticky(1)
  if (mode & 0o4000) str = str.slice(0, 2) + (str[2] === 'x' ? 's' : 'S') + str.slice(3);
  if (mode & 0o2000) str = str.slice(0, 5) + (str[5] === 'x' ? 's' : 'S') + str.slice(6);
  if (mode & 0o1000) str = str.slice(0, 8) + (str[8] === 'x' ? 't' : 'T');
  return typeChar + str;
}
