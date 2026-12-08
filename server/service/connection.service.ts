import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { ConnectionEntity } from '../model/connection.entity';
import { loadOrCreateSecretKey } from '../utils/secret-key';
import { loadConfig } from '../utils/config';
import {
  listConnections,
  listConnectionsForSampling,
  getConnectionById as getConnectionRow,
  insertConnection,
  replaceConnection,
  deleteConnectionRow,
  isConnectionNameTaken,
} from '../db/repositories/connection.repo';
import { query } from '../db/pool';
import { execSync } from 'child_process';

const ENCRYPTED_PREFIX = 'enc:v1:';
const SECRET_FIELDS: Array<keyof ConnectionEntity> = ['password', 'privateKey', 'passphrase'];

/** 凭据回显占位值：前端拿到它只代表「这里有值」，不代表值本身 */
export const MASKED_SECRET = '********';

/**
 * 用户可通过 options 覆盖的 ssh2 参数白名单（值 = 允许的上限）。
 *
 * options 是连接表单整包提交的 JSON。原先 `return { ...config, ...connection.options }`
 * 等于让用户改 host / port / username / agent / algorithms —— 端口扫描式 SSRF、
 * 强制弱算法、把 agent 指到攻击者自己的套接字都只需要保存一次连接。
 * 这里只放「不影响连到哪台机器、用什么身份」的非身份参数。
 */
const ALLOWED_OPTION_LIMITS: Record<string, number> = {
  keepaliveInterval: 600_000,
  keepaliveCountMax: 1_000,
  readyTimeout: 120_000,
};

/** 云元数据主机名：一次请求就能读到实例凭据，SSH 拨号永远不该去这些地址 */
const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal', 'metadata', 'instance-data', 'instance-data.ec2.internal',
]);

/**
 * 拨号目标是否属于「不该连」的地址。返回原因文本，null 表示放行。
 *
 * 故意不拦 RFC1918（10/8、172.16/12、192.168/16）：这个产品就是拿来连内网主机的，
 * 拦掉等于废掉主功能；能连内网的人本来就持有 connections 权限。
 * 真正的增量风险是云元数据与链路本地地址 —— 那些地址背后不是「一台服务器」，
 * 而是「一份实例凭据」。
 *
 * 局限：只看字面量。域名解析到元数据地址的情况拦不住（要拦得先 DNS 解析，
 * 而解析本身就是一个可被滥用的探测面）。
 */
export function blockedDialTarget(host: unknown): string | null {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!h) return '主机地址为空';
  if (METADATA_HOSTNAMES.has(h)) return `云元数据主机名（${h}）`;

  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return '非法 IPv4 地址';
    if (a === 169 && b === 254) return '链路本地 / 云元数据地址段（169.254.0.0/16）';
    if (a === 100 && b === 100 && c === 100 && d === 200) return '云元数据地址（100.100.100.200）';
    if (a === 0) return '未指定地址（0.0.0.0/8）';
    return null;
  }
  if (h.includes(':')) {
    if (h.startsWith('fe80')) return 'IPv6 链路本地地址（fe80::/10）';
    if (h === 'fd00:ec2::254') return '云元数据地址（fd00:ec2::254）';
  }
  return null;
}

/** 把凭据字段换成占位值：任何 HTTP 响应体都不该带明文口令 / 私钥 */
export function maskConnectionSecrets<T extends Record<string, any>>(connection: T): T {
  const masked: any = { ...connection };
  for (const field of SECRET_FIELDS) {
    if (masked[field]) masked[field] = MASKED_SECRET;
  }
  return masked as T;
}

/**
 * 读 OpenSSH 私钥 blob 里的 ciphername：'none' 表示未加密，
 * 其它（aes256-ctr / chacha20-poly1305 …）表示受口令保护。
 *
 * 只读头部几个字节，不做完整解析；解析失败返回 null，由调用方按「未知」保守处理。
 */
function readOpenSSHCipherName(privateKey: string): string | null {
  try {
    const m = privateKey.match(/-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/);
    if (!m) return null;
    const blob = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    const magic = 'openssh-key-v1\0';
    if (blob.subarray(0, magic.length).toString('latin1') !== magic) return null;
    const len = blob.readUInt32BE(magic.length);
    return blob.subarray(magic.length + 4, magic.length + 4 + len).toString('latin1');
  } catch {
    return null;
  }
}

/**
 * SSH 连接管理服务
 * 负责管理 SSH 连接配置的 CRUD，数据存在 MySQL 的 connections 表。
 * 敏感字段仍是「入库前用 connections.key 加密」：数据库不再等于本机，
 * 把明文密码放进去等于把风险从文件权限上升到整个实例。
 */
export class ConnectionService {

  private cachedKey: Buffer | null = null;

  /**
   * 初始化：库连接与建表已在启动阶段完成（server.js -> ensureDatabaseReady），
   * 这里只做一次可用性确认，不再创建/检查本地目录。
   */
  async init() {
    // 启动时还没人登录，不能按 owner 查；这里只需要确认表可读
    const rows = await query<any>('SELECT COUNT(*) AS n FROM connections');
    console.log(`[ConnectionService] init: connections 表可读，现有 ${Number(rows[0]?.n || 0)} 条连接`);
    await this.selfCheckEncryptionKey();
  }

  /**
   * 启动自检：拿一条已存凭据试解密，确认「当前密钥」与「库里的密文」是配对的。
   *
   * 密钥与密文不匹配（换过数据目录、密钥文件被换、备份被误用）时，静默失败的表现是
   * 所有连接密码变空、用户只会看到「认证失败」，根本查不到根因。这里把它变成一行明确的告警。
   * 只告警不阻断：AI、监控等其它能力不依赖连接凭据，不该因为它起不来。
   */
  private async selfCheckEncryptionKey(): Promise<void> {
    try {
      const rows = await query<any>(
        `SELECT id, name, password FROM connections WHERE password LIKE '${ENCRYPTED_PREFIX}%' LIMIT 1`,
      );
      if (!rows.length) return; // 没有任何加密凭据，无需自检
      const row = rows[0];
      if (this.decryptSecret(String(row.password || ''))) return;
      console.error(
        `[ConnectionService] 密钥自检失败：连接「${row.name || row.id}」的密码用当前密钥解不开。` +
        `请核对数据目录下的 connections.key 是否与库中密文匹配（备份文件为 connections.key.backup）。`,
      );
    } catch (e: any) {
      console.warn(`[ConnectionService] 密钥自检跳过: ${e?.message || e}`);
    }
  }

  /**
   * 获取当前账号的所有 SSH 连接配置
   */
  async getAllConnections(ownerId: string): Promise<ConnectionEntity[]> {
    const rows = await listConnections(ownerId);
    return rows.map(conn => this.decryptConnection(conn));
  }

  /**
   * 根据 ID 获取 SSH 连接配置（限本账号）
   */
  async getConnectionById(ownerId: string, id: string): Promise<ConnectionEntity | null> {
    const row = await getConnectionRow(ownerId, id);
    return row ? this.decryptConnection(row) : null;
  }

  /**
   * 跨账号列出全部连接（已解密），只给定时采集用。
   *
   * 与 getAllConnections 的区别在于归属：定时器没有「当前登录人」，
   * 每条都要带上自己的 ownerId，否则写库时不知道该记到谁名下。
   * 解密在这里做而不是在仓储层：密钥由本服务持有。
   */
  async listForSampling(): Promise<Array<{ ownerId: string; connection: ConnectionEntity }>> {
    const rows = await listConnectionsForSampling();
    return rows.map((row) => ({ ownerId: row.ownerId, connection: this.decryptConnection(row.connection) }));
  }

  /**
   * 添加 SSH 连接配置
   */
  async addConnection(ownerId: string, connection: ConnectionEntity): Promise<ConnectionEntity> {
    if (connection.type === 'local') {
      throw new Error('不支持创建本地连接：服务端主机 Shell 请使用「默认服务器 Shell」入口（需管理员口令）');
    }
    // 掩码值是「读到了但没看到」，把它当口令存进去等于给这条连接配了一个谁都知道的密码
    for (const field of SECRET_FIELDS) {
      if ((connection as any)[field] === MASKED_SECRET) {
        throw new Error('凭据不能使用占位值：请填写真实的密码 / 私钥，或留空');
      }
    }
    // 名称判重改成带条件的 COUNT：判重范围限本账号
    if (connection.name && await isConnectionNameTaken(ownerId, connection.name)) {
      throw new Error('连接名称已存在');
    }

    const created: ConnectionEntity = {
      ...connection,
      id: this.generateId(),
      createdAt: new Date(),
      updatedAt: new Date(),
      enabled: connection.enabled !== undefined ? connection.enabled : true,
    } as ConnectionEntity;

    await insertConnection(ownerId, this.encryptConnection(created));
    return created;
  }

  /**
   * 更新 SSH 连接配置（限本账号）
   */
  async updateConnection(ownerId: string, id: string, updates: Partial<ConnectionEntity>): Promise<ConnectionEntity> {
    if (updates.type === 'local') {
      throw new Error('不支持将连接改为本地类型：服务端主机 Shell 请使用「默认服务器 Shell」入口（需管理员口令）');
    }
    const existing = await getConnectionRow(ownerId, id);
    if (!existing) {
      throw new Error('连接配置不存在');
    }

    if (updates.name && updates.name !== existing.name && await isConnectionNameTaken(ownerId, updates.name, id)) {
      throw new Error('连接名称已存在');
    }

    // 保护敏感字段：如果更新中密码/私钥为空，不覆盖已有值
    // 避免因解密失败（密钥文件权限问题等）导致密码被空值覆盖而永久丢失。
    // 占位值同理：前端拿到的是掩码，回传时必须当成「没改」，否则会把真口令换成 ********。
    for (const field of SECRET_FIELDS) {
      const value = (updates as any)[field];
      if (!value || value === MASKED_SECRET) {
        delete (updates as any)[field];
      }
    }

    // existing 里的密文字段直接沿用：没被 updates 覆盖的就保持原密文，
    // 不需要先解密再加密（避免密钥不可用时把密文写坏）
    const merged: ConnectionEntity = { ...existing, ...updates, id, updatedAt: new Date() } as ConnectionEntity;
    if (!merged.terminal) merged.terminal = existing.terminal;
    // sampling 同理：连接表单不认识这个字段，回传时不会带它。
    // 只有显式传 'skip' 才算设置，显式传 null / '' 才是清除，
    // 否则「保存一次表单就把 skip 标记弄丢」这种事故查都不知道从哪查。
    if ((updates as any).sampling === null || (updates as any).sampling === '') {
      merged.sampling = undefined;
    } else if (merged.sampling !== 'skip') {
      merged.sampling = existing.sampling;
    }
    await replaceConnection(ownerId, this.encryptConnection(merged));
    return this.decryptConnection(merged);
  }

  /**
   * 删除 SSH 连接配置（限本账号）
   */
  async deleteConnection(ownerId: string, id: string): Promise<void> {
    const affected = await deleteConnectionRow(ownerId, id);
    if (!affected) {
      throw new Error('连接配置不存在');
    }
  }

  /**
   * 测试 SSH 连接（只拨号，不读库）
   *
   * ownerId 不做归属校验（表单里的连接可能还没保存），只用于把「谁在探测哪台主机」
   * 落到日志与审计里 —— 路由层已经要求 connections 权限。
   */
  async testConnection(ownerId: string, connection: ConnectionEntity): Promise<boolean> {
    for (const field of SECRET_FIELDS) {
      if ((connection as any)[field] === MASKED_SECRET) {
        throw new Error('凭据不会回显：请重新填写密码 / 私钥后再测试');
      }
    }
    const blocked = blockedDialTarget(connection.host);
    if (blocked) throw new Error(`不允许测试该目标：${blocked}`);
    console.log(`[ConnectionService] 连接测试: owner=${ownerId} target=${connection.username || ''}@${connection.host}:${connection.port || 22}`);

    try {
      const { Client } = require('ssh2');
      return new Promise<boolean>((resolve) => {
        const conn = new Client();
        const timeout = setTimeout(() => {
          conn.end();
          resolve(false);
        }, 10000);

        conn.on('ready', () => {
          clearTimeout(timeout);
          conn.end();
          resolve(true);
        }).on('error', (err: Error) => {
          clearTimeout(timeout);
          console.error('SSH 连接测试失败:', err.message);
          resolve(false);
        }).connect(this.getSSHConfig(connection));
      });
    } catch (error) {
      console.error('SSH 连接测试异常:', error);
      return false;
    }
  }

  /**
   * 从连接实体提取 ssh2 连接配置
   * @param onLog 可选的日志回调，用于将连接过程信息推送到前端终端
   */
  getSSHConfig(connection: ConnectionEntity, onLog?: (msg: string) => void): any {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };

    const blocked = blockedDialTarget(connection.host);
    if (blocked) throw new Error(`不允许连接该目标：${blocked}`);

    const config: any = {
      host: connection.host,
      port: connection.port || 22,
      username: connection.username,
      readyTimeout: 30000,
      // 保活配置：优先使用连接配置中的设置，否则使用默认值
      keepaliveInterval: connection.options?.keepaliveInterval ?? 10000,
      keepaliveCountMax: connection.options?.keepaliveCountMax ?? 3,
    };

    if (connection.authType === 'privateKey' && connection.privateKey) {
      log(`使用私钥认证`);
      config.privateKey = this.convertToPEM(connection.privateKey, undefined, onLog, connection.passphrase);
      if (connection.passphrase) {
        log(`使用密钥口令保护`);
        config.passphrase = connection.passphrase;
      }
    } else if (connection.password) {
      log(`使用密码认证`);
      config.password = connection.password;
    } else {
      // 没有配置密码和证书，尝试使用本机 SSH 密钥
      log(`未配置密码或私钥，尝试使用本机 SSH 密钥`);
      const localKeyResult = this.getLocalSSHKey(onLog);
      if (localKeyResult) {
        config.privateKey = localKeyResult.key;
      } else {
        log(`未找到可用的认证方式`);
      }
    }

    // SSH Agent forwarding (for jump host scenarios)
    if (connection.forwardAgent) {
      const agentSock = this.getSSHAgentSocket(onLog);
      if (agentSock) {
        config.agent = agentSock;
        log(`Agent forwarding 已启用: ${agentSock}`);
      } else {
        log(`Agent forwarding 已请求但未检测到 SSH agent`);
      }
    }

    // ssh2 协议级 debug：默认不向前端推送（避免握手/KEX/keepalive 等噪音刷屏）；
    // 仅当配置 debug.sshDebug 为真（或环境变量 AETHEROPS_SSH_DEBUG=1）时转发，便于排障。
    // 进程侧始终记录到 stdout。
    const forwardSSHDebug = loadConfig().debug.sshDebug;
    config.debug = (msg: string) => {
      if (forwardSSHDebug && onLog) {
        onLog(`[debug] ${msg.trim()}`);
      }
    };

    return { ...config, ...this.pickSafeOptions(connection.options) };
  }

  /**
   * 从用户提交的 options 里挑出白名单字段。
   * 不在白名单里的键一律丢弃并记一行日志（只记键名，不记值）。
   */
  private pickSafeOptions(options: unknown): Record<string, number> {
    const safe: Record<string, number> = {};
    if (!options || typeof options !== 'object' || Array.isArray(options)) return safe;
    const dropped: string[] = [];
    for (const [key, raw] of Object.entries(options as Record<string, unknown>)) {
      const limit = ALLOWED_OPTION_LIMITS[key];
      const value = Number(raw);
      if (limit === undefined || !Number.isFinite(value) || value < 0) {
        dropped.push(key);
        continue;
      }
      safe[key] = Math.min(value, limit);
    }
    if (dropped.length) {
      console.warn(`[SSH] 连接 options 中 ${dropped.length} 个字段不在白名单内，已忽略: ${dropped.join(', ')}`);
    }
    return safe;
  }

  /**
   * 获取本机 SSH 密钥（自动扫描 ~/.ssh 目录下的私钥文件）
   */
  private getLocalSSHKey(onLog?: (msg: string) => void): { key: string; keyPath: string } | null {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };
    const sshDir = path.join(os.homedir(), '.ssh');
    
    try {
      if (!fs.existsSync(sshDir)) {
        log(`SSH 目录不存在: ${sshDir}`);
        return null;
      }

      // 读取 ~/.ssh 目录下所有文件
      const files = fs.readdirSync(sshDir);
      log(`扫描 SSH 目录: ${sshDir} (${files.length} 个文件)`);
      
      // 过滤出可能的私钥文件（排除 .pub、known_hosts、config、authorized_keys 等）
      const privateKeyFiles = files.filter(f => 
        !f.endsWith('.pub') && 
        !['known_hosts', 'known_hosts.old', 'config', 'authorized_keys', 'authorized_keys2'].includes(f) &&
        !f.startsWith('.')
      );

      if (privateKeyFiles.length === 0) {
        log(`~/.ssh 目录下未找到私钥文件`);
        return null;
      }

      log(`候选私钥文件: ${privateKeyFiles.join(', ')}`);

      // 尝试每个私钥文件
      for (const keyFile of privateKeyFiles) {
        const keyPath = path.join(sshDir, keyFile);
        try {
          const stats = fs.statSync(keyPath);
          if (!stats.isFile()) continue;
          
          const key = fs.readFileSync(keyPath, 'utf8');
          // 简单验证是否是有效的私钥文件（包含 BEGIN ... PRIVATE KEY）
          if (key.includes('BEGIN') && key.includes('PRIVATE KEY')) {
            log(`使用本机密钥: ${keyPath}`);
            // 受口令保护的本机密钥拿不到 passphrase：跳过它去看下一把，
            // 而不是剥掉口令保护硬用（那等于把用户以为有保护的私钥变成裸私钥）。
            try {
              const convertedKey = this.convertToPEM(key, keyPath, onLog);
              return { key: convertedKey, keyPath };
            } catch (e) {
              log(`跳过 ${keyPath}: ${(e as Error).message}`);
              continue;
            }
          }
        } catch (e) {
          log(`读取密钥文件失败 ${keyPath}: ${(e as Error).message}`);
        }
      }

      log(`未找到可用的本机 SSH 私钥`);
      return null;
    } catch (e) {
      log(`扫描 SSH 目录失败: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Detect SSH agent socket for agent forwarding
   * - Linux/macOS: SSH_AUTH_SOCK environment variable
   * - Windows: OpenSSH agent pipe
   */
  private getSSHAgentSocket(onLog?: (msg: string) => void): string | null {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };
    // Standard Unix SSH agent
    if (process.env.SSH_AUTH_SOCK) {
      log(`Agent socket found: ${process.env.SSH_AUTH_SOCK}`);
      return process.env.SSH_AUTH_SOCK;
    }
    // Windows OpenSSH agent - return pipe path directly, let ssh2 handle connection
    if (process.platform === 'win32') {
      const pipe = '\\\\.\\pipe\\openssh-ssh-agent';
      log(`Windows: using OpenSSH agent pipe: ${pipe}`);
      log(`If agent is not running, execute in PowerShell (Admin):`);
      log(`  Start-Service ssh-agent; Set-Service ssh-agent -StartupType Automatic`);
      log(`  ssh-add ~\\.ssh\\id_rsa`);
      return pipe;
    }
    log(`No SSH agent detected. Agent forwarding will not work.`);
    log(`Linux/macOS: eval $(ssh-agent) && ssh-add ~/.ssh/id_rsa`);
    return null;
  }

  /**
   * 处理私钥格式
   * ssh2 库对 OpenSSH 格式支持不完善，需要转换为 PEM 格式
   */
  private convertToPEM(privateKey: string, keyPath?: string, onLog?: (msg: string) => void, passphrase?: string): string {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };
    // 如果已经是 PEM 格式（PKCS#1 或 PKCS#8），直接返回
    if (privateKey.includes('BEGIN RSA PRIVATE KEY') || privateKey.includes('BEGIN PRIVATE KEY')) {
      log(`私钥已是 PEM 格式，无需转换`);
      return privateKey;
    }

    // OpenSSH 格式：尝试多种方式转换
    if (privateKey.includes('BEGIN OPENSSH PRIVATE KEY')) {
      log(`检测到 OpenSSH 格式私钥，需要转换为 PEM 格式`);
      const cipher = readOpenSSHCipherName(privateKey);
      const encrypted = !!cipher && cipher !== 'none';
      if (encrypted && !passphrase) {
        // 绝不能为了「让它能连」就悄悄剥掉口令保护：用户以为私钥有口令，实际没有。
        throw new Error(`私钥受口令保护（${cipher}），请在连接中填写「私钥口令」后重试`);
      }

      // 方式1: Node.js crypto（带口令，不落临时文件）
      try {
        const keyObject = crypto.createPrivateKey(passphrase ? { key: privateKey, passphrase } : privateKey);
        const result = keyObject.export({ type: 'pkcs1', format: 'pem' }).toString();
        log(`使用 Node.js crypto 成功转换私钥格式为 PEM`);
        return result;
      } catch (e) {
        log(`crypto.createPrivateKey 转换失败: ${(e as Error).message}`);
      }

      // 方式2: ssh-keygen —— 只对「本来就没有口令」的私钥用，此时 -N "" 不会剥掉任何保护
      if (keyPath && !encrypted) {
        const converted = this.convertWithSSHKeygen(keyPath, onLog);
        if (converted) return converted;
      }

      // 方式3: 直接返回，让 ssh2 尝试解析
      log(`无法转换 OpenSSH 格式私钥，尝试直接传递给 ssh2`);
      return privateKey;
    }
    
    // 其他未知格式：尝试用 Node.js crypto 解析并导出为 PEM
    try {
      const keyObject = crypto.createPrivateKey(passphrase ? { key: privateKey, passphrase } : privateKey);
      const result = keyObject.export({ type: 'pkcs8', format: 'pem' }).toString();
      log(`使用 Node.js crypto 成功转换未知格式私钥为 PEM`);
      return result;
    } catch (e) {
      log(`转换私钥格式失败，使用原始私钥: ${(e as Error).message}`);
      return privateKey;
    }
  }

  /**
   * 使用 ssh-keygen 将 OpenSSH 格式私钥转换为 PEM 格式
   * 通过复制到临时文件来避免修改原始密钥
   */
  private convertWithSSHKeygen(keyPath: string, onLog?: (msg: string) => void): string | null {
    const log = (msg: string) => { console.log(`[SSH] ${msg}`); onLog?.(msg); };
    // 随机临时目录 + 0700：固定路径在多用户 / 并发下会被互相覆盖，也能被符号链接抢注
    let tmpDir = '';
    try {
      log(`使用 ssh-keygen 转换私钥: ${keyPath}`);
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aetherops-key-'));
      try { fs.chmodSync(tmpDir, 0o700); } catch { /* Windows 上 chmod 语义有限 */ }

      const tmpKeyPath = path.join(tmpDir, 'key');
      fs.copyFileSync(keyPath, tmpKeyPath);
      if (process.platform !== 'win32') {
        fs.chmodSync(tmpKeyPath, 0o600);
      }

      // 调用方已经确认这把私钥没有口令，所以 -N "" 不会剥掉任何保护
      execSync(`ssh-keygen -p -m PEM -f "${tmpKeyPath}" -N ""`, {
        timeout: 5000,
        stdio: 'pipe'
      });

      const convertedKey = fs.readFileSync(tmpKeyPath, 'utf8');
      if (convertedKey.includes('BEGIN RSA PRIVATE KEY') || convertedKey.includes('BEGIN PRIVATE KEY')) {
        log(`使用 ssh-keygen 成功转换私钥格式为 PEM`);
        return convertedKey;
      }

      log(`ssh-keygen 转换后未得到 PEM 格式密钥`);
      return null;
    } catch (e) {
      log(`ssh-keygen 转换失败: ${(e as Error).message}`);
      return null;
    } finally {
      if (tmpDir) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
      }
    }
  }

  private encryptConnection(connection: ConnectionEntity): ConnectionEntity {
    const encrypted: any = { ...connection };
    for (const field of SECRET_FIELDS) {
      const value = encrypted[field];
      if (typeof value === 'string' && value && !value.startsWith(ENCRYPTED_PREFIX)) {
        encrypted[field] = this.encryptSecret(value);
      }
    }
    return encrypted as ConnectionEntity;
  }

  private decryptConnection(connection: ConnectionEntity): ConnectionEntity {
    const decrypted: any = { ...connection };
    for (const field of SECRET_FIELDS) {
      const value = decrypted[field];
      if (typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX)) {
        decrypted[field] = this.decryptSecret(value);
      }
    }
    return decrypted as ConnectionEntity;
  }

  private getEncryptionKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    // 密钥读不出来时直接抛错：重建密钥 = 全部已存口令永久作废，
    // 兜底密钥 = 加密降级成编码。两种「自愈」都不可接受，详见 utils/secret-key.ts。
    this.cachedKey = loadOrCreateSecretKey('connections.key', 'ConnectionService');
    return this.cachedKey;
  }

  private encryptSecret(value: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENCRYPTED_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString('base64')}`;
  }

  private decryptSecret(value: string): string {
    try {
      const payload = Buffer.from(value.slice(ENCRYPTED_PREFIX.length), 'base64');
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const encrypted = payload.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.getEncryptionKey(), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    } catch (error: any) {
      console.warn(`[ConnectionService] Failed to decrypt secret: ${error.message}`);
      return '';
    }
  }

  /**
   * 生成唯一 ID
   */
  private generateId(): string {
    return Date.now().toString(36) + Math.random().toString(36).substr(2);
  }
}
