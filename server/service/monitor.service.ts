import { Client, type ClientChannel } from 'ssh2';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConnectionService } from './connection.service';
import { ConnectionEntity } from '../model/connection.entity';
import { assertServerShellPassword } from './server-shell.service';

/** 用户自定义匹配规则的长度上限：正则越长，回溯空间越大 */
const MAX_PATTERN_LENGTH = 200;

/** 参与正则匹配的单行长度上限：超长行截断后再测，把最坏情况的输入规模钉死 */
const MAX_MATCH_LINE_LENGTH = 2000;

/** 未指定规则时的默认规则（与旧行为一致） */
const DEFAULT_PATTERN = '(ERROR|FATAL|CRITICAL|Exception|Traceback|panic|FAIL)';

/**
 * 灾难性回溯的两种典型写法，命中即拒：
 *   - 量词套量词：`(a+)+` / `(\w+\s*)*` / `(a+){2,}`
 *   - 量词套在含分支的组上：`(a|a)+` / `(x|xy)+`
 * 这两种在单行日志上就能把事件循环钉死，截断行长也救不回来。
 */
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)\s*(?:[+*?]|\{\d)/;
const QUANTIFIED_ALTERNATION_RE = /\([^()]*\|[^()]*\)\s*(?:[+*]|\{\d)/;

/**
 * 监控会话
 */
interface MonitorSession {
  id: string;
  /** 归属账号：监控挂着别人的终端就会漏看对方日志 */
  ownerId: string;
  sessionId: string;
  connectionId: string;
  logPath: string;
  pattern: string;
  /** 启动时编译好的规则：不再每批数据重新 new RegExp */
  regex: RegExp;
  // SSH 模式
  sshClient?: Client;
  sshStream?: ClientChannel;
  // 本地模式
  childProcess?: ChildProcess;
  // 缓冲与分析
  lineBuffer: string[];
  alertBuffer: MonitorAlert[];
  lastAnalyzedAt: number;
  lineCount: number;
  running: boolean;
}

/**
 * 监控告警
 */
export interface MonitorAlert {
  id: string;
  timestamp: number;
  monitorId: string;
  level: 'error' | 'warning' | 'critical';
  message: string;
  lines: string[];
  aiAnalysis?: string;
}

/**
 * 监控事件回调
 */
export type MonitorEventCallback = (sessionId: string, event: {
  type: 'monitor-line' | 'monitor-alert' | 'monitor-error' | 'monitor-started' | 'monitor-stopped';
  monitorId?: string;
  lines?: string[];
  alert?: MonitorAlert;
  error?: string;
}) => void;

/**
 * 告警下沉入参（P5）。
 *
 * 监控只负责「这一行命中了规则」；去重、状态机、投递全在 AlertService。
 * 写成回调而不是让 monitor 直接 import AlertService：后者会把服务图拽成双向依赖，
 * 而 monitor 本身不需要知道告警存在哪里。
 */
export interface MonitorAlertSinkInput {
  ownerId: string;
  /** 可能是 '' / 'local'；AlertService 会统一成 __local__ */
  connectionId: string;
  monitorId: string;
  /** 规则标识 = 监控用的匹配正则，规则级静默按它生效 */
  rule: string;
  level: 'error' | 'warning' | 'critical';
  line: string;
  at: number;
}

export type MonitorAlertSink = (input: MonitorAlertSinkInput) => void;

/**
 * 实时日志监控服务
 * 支持 tail -f 远程/本地日志文件，AI 实时分析异常
 */
export class MonitorService {
  private monitors: Map<string, MonitorSession> = new Map();
  private connectionService: ConnectionService;
  private eventCallback: MonitorEventCallback | null = null;
  private alertSink: MonitorAlertSink | null = null;
  private analysisTimer: NodeJS.Timeout | null = null;
  /** 分析间隔（毫秒） */
  private analysisInterval = 5000;
  /** 单次分析最大行数 */
  private maxBatchLines = 30;

  constructor(connectionService: ConnectionService) {
    this.connectionService = connectionService;
    // 启动定期分析定时器
    this.startAnalysisTimer();
  }

  /**
   * 注册事件回调（由 server.js 调用，用于推送 WebSocket 事件）
   */
  onEvent(callback: MonitorEventCallback) {
    this.eventCallback = callback;
  }

  /**
   * 注册告警下沉（P5）：命中的行除实时推送外，还要落库成有状态的告警。
   * 回调实现必须自己吞错（AlertService.recordFromMonitor 就是），
   * 否则一次写库失败会把 tail 的数据回调打断。
   */
  setAlertSink(sink: MonitorAlertSink | null) {
    this.alertSink = sink;
  }

  /**
   * 启动日志监控
   *
   * isLocal 一律先过「默认服务器 Shell」口令门禁：本地 tail 读的是服务端主机上的文件，
   * 与开一个本地 shell 是同一级权限。不设门禁的话，只有 monitor 权限位的人就能绕过
   * P0-1 那道口令直接读主机上任意可读的文件。
   *
   * `__local__` 以前不在 isLocal 里，会被当成远程连接去拨号然后必然失败 ——
   * 把它归到本地的同一道门禁下，顺带修好了「默认服务器 Shell 监控不了日志」。
   */
  async startMonitor(
    ownerId: string,
    sessionId: string,
    connectionId: string,
    logPath: string,
    pattern?: string,
    options?: { serverShellPassword?: string },
  ): Promise<{ monitorId: string }> {
    const isLocal = !connectionId || connectionId === 'local' || connectionId === '__local__';
    // 门禁必须在任何路径探测与进程创建之前：先给口令再碰主机。
    // 放在 validateLogPath 前面，是为了不让没过口令的人拿报错去探测主机上有哪些文件。
    if (isLocal) await assertServerShellPassword(options?.serverShellPassword, '监控本机日志');

    const safeLogPath = this.validateLogPath(logPath, isLocal);
    const safePattern = String(pattern || '').trim() || DEFAULT_PATTERN;
    // 正则只在这里编译一次：写错就立刻报错，而不是每批数据都静默吞掉
    const regex = this.compilePattern(safePattern);

    // 检查是否已有监控
    for (const [id, m] of this.monitors) {
      if (m.ownerId === ownerId && m.sessionId === sessionId && m.logPath === safeLogPath && m.running) {
        return { monitorId: id };
      }
    }

    const monitorId = `mon_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const monitor: MonitorSession = {
      id: monitorId,
      ownerId,
      sessionId,
      connectionId,
      logPath: safeLogPath,
      pattern: safePattern,
      regex,
      lineBuffer: [],
      alertBuffer: [],
      lastAnalyzedAt: Date.now(),
      lineCount: 0,
      // 先置 running 再起进程：handleMonitorData 首行会丢弃 running=false 的数据，
      // 而 tail 的第一批输出往往在 await 返回之前就到了（原来这批首帧被整段丢掉）。
      running: true,
    };
    this.monitors.set(monitorId, monitor);

    try {
      // 判断连接类型
      if (isLocal) {
        await this.startLocalTail(monitor);
      } else {
        await this.startSSHTail(monitor);
      }
    } catch (e: any) {
      // 启动失败要把自己从注册表里摘干净，否则会留下一个永远 running 的僵尸监控
      this.teardownMonitor(monitor);
      this.emitEvent(sessionId, {
        type: 'monitor-error',
        monitorId,
        error: e?.message || 'Failed to start monitor',
      });
      throw e;
    }

    this.emitEvent(sessionId, {
      type: 'monitor-started',
      monitorId,
    });

    return { monitorId };
  }

  /**
   * 编译用户自定义的匹配规则。
   *
   * 规则来自前端，喂给 RegExp 就等于把「正则引擎的复杂度」交给用户控制：
   * 灾难性回溯在单行日志上就能把整个事件循环钉死（所有终端一起卡住）。
   * 这里做三件事：长度上限、拒绝指数级回溯的两种典型写法、编译一次存起来。
   *
   * 彻底的做法是换 re2（保证线性时间），但它要带原生依赖，
   * 与 node-pty / ssh2 这些已有原生模块的构建链叠加风险，先不引入。
   */
  private compilePattern(pattern: string): RegExp {
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new Error(`匹配规则过长（上限 ${MAX_PATTERN_LENGTH} 字符）`);
    }
    if (/\\[1-9]/.test(pattern)) {
      throw new Error('匹配规则不支持反向引用（\\1 ~ \\9）');
    }
    if (NESTED_QUANTIFIER_RE.test(pattern) || QUANTIFIED_ALTERNATION_RE.test(pattern)) {
      throw new Error('匹配规则包含嵌套量词（如 (a+)+ 、(a|a)+），会引发灾难性回溯');
    }
    try {
      return new RegExp(pattern, 'i');
    } catch (e: any) {
      throw new Error(`匹配规则不是合法正则：${e?.message || ''}`);
    }
  }

  /**
   * 收尾：置 running=false、关掉进程/连接、从注册表摘掉。
   * 启动失败与主动停止共用一套，避免两边清理逻辑各漏一半。
   */
  private teardownMonitor(monitor: MonitorSession): void {
    monitor.running = false;
    try { monitor.sshStream?.close(); } catch { /* ignore cleanup errors */ }
    try { monitor.sshClient?.end(); } catch { /* ignore cleanup errors */ }
    try { monitor.childProcess?.kill(); } catch { /* ignore cleanup errors */ }
    monitor.sshStream = undefined;
    monitor.sshClient = undefined;
    monitor.childProcess = undefined;
    this.monitors.delete(monitor.id);
  }

  /**
   * 停止日志监控
   * ownerId 不是可选参数：monitorId 由服务端签发但会回到前端，
   * 不校验归属等于「猜到 id 就能停掉别人的监控」。
   */
  stopMonitor(ownerId: string, monitorId: string): boolean {
    const monitor = this.monitors.get(monitorId);
    if (!monitor || monitor.ownerId !== ownerId) return false;

    this.teardownMonitor(monitor);

    this.emitEvent(monitor.sessionId, {
      type: 'monitor-stopped',
      monitorId,
    });

    return true;
  }

  /**
   * 停止指定 session 的所有监控
   * 内部清理用（会话关闭/进程退出），sessionId 本身就带归属，不需要再传 owner
   */
  stopSessionMonitors(sessionId: string) {
    for (const [id, m] of this.monitors) {
      if (m.sessionId === sessionId) {
        this.stopMonitor(m.ownerId, id);
      }
    }
  }

  /**
   * 获取活跃监控列表
   */
  getActiveMonitors(ownerId: string, sessionId?: string): Array<{
    monitorId: string;
    sessionId: string;
    connectionId: string;
    logPath: string;
    lineCount: number;
    alertCount: number;
    running: boolean;
  }> {
    const result: any[] = [];
    for (const [id, m] of this.monitors) {
      if (m.ownerId !== ownerId) continue;
      if (sessionId && m.sessionId !== sessionId) continue;
      result.push({
        monitorId: id,
        sessionId: m.sessionId,
        connectionId: m.connectionId,
        logPath: m.logPath,
        lineCount: m.lineCount,
        alertCount: m.alertBuffer.length,
        running: m.running,
      });
    }
    return result;
  }

  /**
   * 获取监控的告警列表
   */
  getAlerts(ownerId: string, monitorId: string, limit = 50): MonitorAlert[] {
    const monitor = this.monitors.get(monitorId);
    if (!monitor || monitor.ownerId !== ownerId) return [];
    return monitor.alertBuffer.slice(-limit);
  }

  /**
   * 获取监控的最近输出行
   */
  getRecentLines(ownerId: string, monitorId: string, limit = 100): string[] {
    const monitor = this.monitors.get(monitorId);
    if (!monitor || monitor.ownerId !== ownerId) return [];
    return monitor.lineBuffer.slice(-limit);
  }

  // ========== 内部方法 ==========

  /**
   * 本地 tail -f
   *
   * Windows 上没有 tail：改用 PowerShell 的 `Get-Content -Wait -Tail 0`（语义等价）。
   * 以前在这里直接 spawn('tail')，Windows 部署下本地监控 100% 失败。
   */
  private async startLocalTail(monitor: MonitorSession): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = process.platform === 'win32'
        ? spawn('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-Content -LiteralPath ${this.escapePowerShellArg(monitor.logPath)} -Wait -Tail 0`,
        ], { stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn('tail', ['-f', '-n', '0', monitor.logPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });

      if (!child.stdout) {
        reject(new Error('Failed to start tail process'));
        return;
      }

      monitor.childProcess = child;

      let stderrBuf = '';
      child.stderr?.on('data', (data: Buffer) => {
        stderrBuf += data.toString();
        // tail -f 首次可能报 "file not found"，等一下再看；PowerShell 的措辞不同，一并认
        if (/No such file|cannot open|Cannot find path|does not exist/i.test(stderrBuf)) {
          reject(new Error(`Log file not found: ${monitor.logPath}`));
        }
      });

      child.stdout.on('data', (data: Buffer) => {
        this.handleMonitorData(monitor, data.toString());
      });

      child.on('error', (err) => {
        if (monitor.running) {
          this.emitEvent(monitor.sessionId, {
            type: 'monitor-error',
            monitorId: monitor.id,
            error: err.message,
          });
        }
      });

      child.on('close', (code) => {
        if (!monitor.running) return;
        console.log(`[Monitor] 本地 tail 退出（code=${code}）: ${monitor.logPath}`);
        this.teardownMonitor(monitor);
        this.emitEvent(monitor.sessionId, {
          type: 'monitor-stopped',
          monitorId: monitor.id,
        });
      });

      // 短暂等待确认进程启动成功
      // 必须连 pid 一起看：spawn 失败（如 Windows 上没有 powershell.exe）时 exitCode 一直是 null，
      // 只判 exitCode 会把「根本没起来」当成启动成功，留下一个永远不产数据的僵尸监控
      setTimeout(() => {
        if (child.exitCode === null && child.pid) resolve();
        else reject(new Error(stderrBuf || 'tail process exited'));
      }, 500);
    });
  }

  /**
   * SSH 远程 tail -f
   */
  private async startSSHTail(monitor: MonitorSession): Promise<void> {
    // 按监控的归属人去取连接：SSH 凭据也是账号私有数据
    const conn = await this.connectionService.getConnectionById(monitor.ownerId, monitor.connectionId);
    if (!conn) throw new Error('Connection not found: ' + monitor.connectionId);

    return new Promise((resolve, reject) => {
      const client = new Client();
      monitor.sshClient = client;

      client.on('ready', () => {
        const startTail = () => {
          client.exec(`tail -f -n 0 ${this.escapeShellArg(monitor.logPath)}`, (err, stream) => {
            if (err) {
              client.end();
              reject(err);
              return;
            }

            monitor.sshStream = stream as ClientChannel;

            (stream as ClientChannel).on('data', (data: Buffer) => {
              this.handleMonitorData(monitor, data.toString());
            });

            (stream as ClientChannel).stderr.on('data', (data: Buffer) => {
              const msg = data.toString();
              if (msg.includes('No such file') || msg.includes('cannot open')) {
                reject(new Error(`Log file not found: ${monitor.logPath}`));
              }
            });

            (stream as ClientChannel).on('close', () => {
              if (monitor.running) {
                this.teardownMonitor(monitor);
                this.emitEvent(monitor.sessionId, {
                  type: 'monitor-stopped',
                  monitorId: monitor.id,
                });
              }
              client.end();
            });

            resolve();
          });
        };

        // 先解析真实路径再判黑名单：远程模式只做 normalize，一个指向 /etc/shadow 的软链
        // 就能绕过 isSensitiveLogPath（本地那边有 realpathSync，远程以前没有）。
        // 拿不到输出（没有 readlink / 权限不足）时记一条 warning 后按原路径继续，
        // 否则「没装 coreutils 的机器」会直接变成不可用。
        client.exec(`readlink -f -- ${this.escapeShellArg(monitor.logPath)}`, (err, stream) => {
          if (err) {
            console.warn(`[Monitor] 远端 readlink 不可用，按原路径继续: ${monitor.logPath}`);
            startTail();
            return;
          }
          let out = '';
          (stream as ClientChannel).on('data', (data: Buffer) => { out += data.toString(); });
          (stream as ClientChannel).stderr.on('data', () => { /* 只关心 stdout */ });
          (stream as ClientChannel).on('close', () => {
            const real = out.trim();
            if (!real || !real.startsWith('/')) {
              console.warn(`[Monitor] 远端 readlink 无有效输出，按原路径继续: ${monitor.logPath}`);
              startTail();
              return;
            }
            if (this.isSensitiveLogPath(real)) {
              client.end();
              reject(new Error(`Access to this log path is not allowed（真实路径 ${real}）`));
              return;
            }
            startTail();
          });
        });
      });

      client.on('error', (err) => {
        reject(new Error('SSH connection failed: ' + err.message));
      });

      // 连接 SSH
      const connectConfig: any = {
        host: conn.host,
        port: conn.port || 22,
        username: conn.username,
        readyTimeout: 10000,
      };

      if (conn.authType === 'password' && conn.password) {
        connectConfig.password = conn.password;
      } else if (conn.authType === 'privateKey' && conn.privateKey) {
        connectConfig.privateKey = conn.privateKey;
        if (conn.passphrase) connectConfig.passphrase = conn.passphrase;
      } else {
        // 自动检测密钥
        // 用 os.homedir() 而不是 process.env.HOME：
        // Windows 下 HOME 往往没定义，拼出来是 "undefined/.ssh/id_rsa"，三条路径全部落空。
        const sshDir = path.join(os.homedir(), '.ssh');
        const keyPaths = [
          path.join(sshDir, 'id_rsa'),
          path.join(sshDir, 'id_ed25519'),
          path.join(sshDir, 'id_ecdsa'),
        ];
        for (const kp of keyPaths) {
          try {
            if (fs.existsSync(kp)) {
              connectConfig.privateKey = fs.readFileSync(kp);
              break;
            }
          } catch { /* skip */ }
        }
      }

      client.connect(connectConfig);
    });
  }

  /**
   * 处理监控数据（新行到达）
   */
  private handleMonitorData(monitor: MonitorSession, data: string) {
    if (!monitor.running) return;

    const lines = data.split('\n').filter(l => l.trim());
    if (lines.length === 0) return;

    // 追加到缓冲区
    monitor.lineBuffer.push(...lines);
    monitor.lineCount += lines.length;

    // 限制缓冲区大小（保留最近 1000 行）
    if (monitor.lineBuffer.length > 1000) {
      monitor.lineBuffer = monitor.lineBuffer.slice(-1000);
    }

    // 检测匹配模式的行（规则在启动时已编译好，这里不再 new RegExp）
    const regex = monitor.regex;
    for (const line of lines) {
      // 超长行截断后再测：把最坏情况的输入规模钉在 MAX_MATCH_LINE_LENGTH
      const candidate = line.length > MAX_MATCH_LINE_LENGTH ? line.slice(0, MAX_MATCH_LINE_LENGTH) : line;
      if (!regex.test(candidate)) continue;

      const level = this.detectLevel(line);
      const alert: MonitorAlert = {
        id: `alert_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        timestamp: Date.now(),
        monitorId: monitor.id,
        level,
        message: line.substring(0, 500),
        lines: [line],
      };
      monitor.alertBuffer.push(alert);
      // 限制告警缓冲区
      if (monitor.alertBuffer.length > 200) {
        monitor.alertBuffer = monitor.alertBuffer.slice(-200);
      }
      // 下沉：实时面板用内存缓冲，历史与投递用 alerts 表（P5）
      if (this.alertSink) {
        try {
          this.alertSink({
            ownerId: monitor.ownerId,
            connectionId: monitor.connectionId,
            monitorId: monitor.id,
            rule: monitor.pattern,
            level,
            line,
            at: alert.timestamp,
          });
        } catch { /* 下沉失败不能打断 tail */ }
      }
      this.emitEvent(monitor.sessionId, {
        type: 'monitor-alert',
        monitorId: monitor.id,
        alert,
      });
    }

    // 推送新行事件（限制每次最多 50 行）
    const pushLines = lines.slice(0, 50);
    this.emitEvent(monitor.sessionId, {
      type: 'monitor-line',
      monitorId: monitor.id,
      lines: pushLines,
    });
  }

  /**
   * 检测日志级别
   */
  private detectLevel(line: string): 'error' | 'warning' | 'critical' {
    const lower = line.toLowerCase();
    if (lower.includes('fatal') || lower.includes('critical') || lower.includes('panic')) {
      return 'critical';
    }
    if (lower.includes('error') || lower.includes('exception') || lower.includes('traceback') || lower.includes('fail')) {
      return 'error';
    }
    return 'warning';
  }

  /**
   * 定期批量分析（供 AI 调用，暂不自动调用 AI，而是暴露数据给前端）
   */
  private startAnalysisTimer() {
    this.analysisTimer = setInterval(() => {
      // 目前仅做清理，AI 分析由前端按需触发
    }, this.analysisInterval);
    // 避免定时器阻止 Node.js 进程正常退出
    //（构建期也会加载本模块：不 unref 的话 vite 打完包后事件循环永不空闲，进程不退出）
    if (this.analysisTimer && typeof this.analysisTimer === 'object' && 'unref' in this.analysisTimer) {
      this.analysisTimer.unref();
    }
  }

  /**
   * 获取待分析的批量行（供 AI 分析接口使用）
   */
  getBatchForAnalysis(ownerId: string, monitorId: string): string[] {
    const monitor = this.monitors.get(monitorId);
    if (!monitor || monitor.ownerId !== ownerId) return [];

    const lines = monitor.lineBuffer.slice(-this.maxBatchLines);
    monitor.lastAnalyzedAt = Date.now();
    return lines;
  }

  /**
   * 校验日志路径，避免读取敏感文件、特殊设备或通过远程 shell 元字符注入命令。
   */
  private validateLogPath(logPath: string, isLocal: boolean): string {
    const normalized = String(logPath || '').trim();
    if (!normalized) {
      throw new Error('Log path is required');
    }
    if (normalized.length > 1024 || /[\0\r\n]/.test(normalized)) {
      throw new Error('Invalid log path');
    }
    if (!path.isAbsolute(normalized)) {
      throw new Error('Log path must be absolute');
    }
    if (this.isSensitiveLogPath(normalized)) {
      throw new Error('Access to this log path is not allowed');
    }

    if (!isLocal) {
      if (/[*?\[\]{}<>|;&`$()]/.test(normalized)) {
        throw new Error('Remote log path contains unsafe shell characters');
      }
      return path.posix.normalize(normalized);
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(normalized);
      const stat = fs.statSync(realPath);
      if (!stat.isFile()) {
        throw new Error('Log path must point to a regular file');
      }
    } catch (error: any) {
      throw new Error(error?.message || 'Invalid log file');
    }

    if (this.isSensitiveLogPath(realPath)) {
      throw new Error('Access to this log path is not allowed');
    }
    return realPath;
  }

  private isSensitiveLogPath(value: string): boolean {
    const normalized = value.replace(/\\/g, '/').toLowerCase();
    const sensitivePaths = [
      '/dev/',
      '/proc/',
      '/sys/',
      '/run/',
      '/private/etc/',
      '/etc/',
      '/var/run/',
      '/var/db/',
      '/var/root/',
      '/root/',
      '/.ssh/',
      '/.gnupg/',
      '/keychain',
      '/shadow',
      '/passwd',
      '/sudoers',
    ];
    return sensitivePaths.some((entry) => normalized === entry.slice(0, -1) || normalized.includes(entry));
  }

  /**
   * Shell 参数转义
   */
  private escapeShellArg(arg: string): string {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }

  /**
   * PowerShell 单引号字符串：内部的单引号写成两个。
   * 与 escapeShellArg 分开，是因为两套 shell 的转义规则不通用。
   */
  private escapePowerShellArg(arg: string): string {
    return `'${arg.replace(/'/g, "''")}'`;
  }

  /**
   * 发射事件
   */
  private emitEvent(sessionId: string, event: any) {
    if (this.eventCallback) {
      this.eventCallback(sessionId, event);
    }
  }

  /**
   * 销毁服务
   */
  destroy() {
    if (this.analysisTimer) {
      clearInterval(this.analysisTimer);
      this.analysisTimer = null;
    }
    for (const [id, m] of this.monitors) {
      this.stopMonitor(m.ownerId, id);
    }
  }
}
