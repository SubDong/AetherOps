/**
 * @file Electron 主进程入口
 * @description 创建桌面窗口，通过 IPC 直接处理终端通信（无需 HTTP/WebSocket 服务）
 *
 * 生产模式：加载本地 HTML，API 和终端都通过主进程 IPC 通信
 * 开发模式：连接 Vite 开发服务器（API 走 HTTP，终端走 WebSocket）
 */

const { app, BrowserWindow, shell, ipcMain, protocol, net, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { initAutoUpdater } = require('./updater');

// ========== 日志输出到文件（生产模式调试用） ==========
const logDir = path.join(os.homedir(), '.aetherops');
try { if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true }); } catch (e) { /* ignore */ }
const logFile = path.join(logDir, 'electron.log');
const logStream = (() => {
  try {
    return fs.createWriteStream(logFile, { flags: 'w' });
  } catch (e) { return null; }
})();
const origLog = console.log;
const origError = console.error;
const origWarn = console.warn;
function ts() { return new Date().toISOString(); }
console.log = function(...args) {
  origLog.apply(console, args);
  if (logStream) logStream.write(`[${ts()}] LOG ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`);
};
console.error = function(...args) {
  origError.apply(console, args);
  if (logStream) logStream.write(`[${ts()}] ERR ${args.map(a => typeof a === 'string' ? a : (a instanceof Error ? a.message + '\n' + a.stack : JSON.stringify(a))).join(' ')}\n`);
};
console.warn = function(...args) {
  origWarn.apply(console, args);
  if (logStream) logStream.write(`[${ts()}] WRN ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`);
};
console.log(`[Electron] Log file: ${logFile}`);
console.log(`[Electron] App starting, packaged: ${app.isPackaged}, platform: ${process.platform}, arch: ${process.arch}`);
console.log(`[Electron] __dirname: ${__dirname}, cwd: ${process.cwd()}`);

// ========== 注册自定义协议（必须在 app.whenReady 之前） ==========
// 解决 file:// 协议下绝对路径（/public/xxx.js）无法加载的问题
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// 解析命令行参数
const args = process.argv.slice(app.isPackaged ? 1 : 2);
const devUrl = args.find(a => a.startsWith('--dev-url='))?.split('=')[1];
const isDev = !!devUrl;

let mainWindow = null;

// ========== 服务实例（延迟加载） ==========
let _services = null;

function serverDist(...parts) {
  return path.join(__dirname, '..', 'dist', 'server', ...parts);
}

function getServices() {
  if (_services) return _services;
  if (isDev) {
    console.warn('[Electron] Dev mode: services are provided by Vite dev server, IPC disabled');
    return null;
  }
  try {
    const serverPath = serverDist('index.js');
    console.log(`[Electron] Loading server module from: ${serverPath}`);
    console.log(`[Electron] __dirname: ${__dirname}`);
    console.log(`[Electron] File exists: ${require('fs').existsSync(serverPath)}`);
    const serverModule = require(serverPath);
    console.log(`[Electron] Server module loaded, keys: ${Object.keys(serverModule).join(', ')}`);
    _services = {
      serverModule,
      sshService: serverModule.sshService,
      connectionService: serverModule.connectionService,
      aiService: serverModule.aiService,
      monitorService: serverModule.monitorService,
    };
    // 检查各服务是否正常
    for (const [name, svc] of Object.entries(_services)) {
      console.log(`[Electron] Service '${name}': ${svc ? 'OK' : 'NULL'}`);
    }
    return _services;
  } catch (e) {
    console.error(`[Electron] Failed to load server module: ${e.message}`);
    console.error(e.stack);
    return null;
  }
}

/**
 * 启动依赖：存储探活 + 跑迁移 +（企业级）Redis 探活 + 初始化服务。
 * 不能只 require 一下就开窗口：表结构 / 初始管理员 / 按账号懒加载的 AI 配置
 * 都依赖这一步；跳过它的话首次登录会直接报「表不存在」。
 */
let servicesReady = null;
function ensureServicesReady() {
  if (servicesReady) return servicesReady;
  servicesReady = (async () => {
    if (isDev) return null;
    const { ensureDatabaseReady } = require(serverDist('db', 'migrate.js'));
    await ensureDatabaseReady();
    // lite 模式下登录令牌就在同一个 SQLite 文件里，没有 Redis 可探。
    // 配置读取失败时 fail-safe 走“探 Redis”：连不上自然是 enterprise 的配置或真故障。
    let mode = 'enterprise';
    try {
      mode = require(serverDist('utils', 'config.js')).resolveStorageMode();
    } catch (e) {
      console.warn('[Electron] 读取存储模式失败，按 enterprise 处理: ' + (e && e.message ? e.message : e));
    }
    if (mode === 'enterprise') {
      const { probeRedis } = require(serverDist('db', 'redis.js'));
      await probeRedis();
    }
    const services = getServices();
    if (services) {
      await services.serverModule.initServices();
      setupMonitorEvents();
    }
    return services;
  })().catch((e) => {
    console.error('[Electron] 依赖初始化失败: ' + (e && e.message ? e.message : e));
    servicesReady = null;
    return null;
  });
  return servicesReady;
}

/* ------------------------------------------------------------------ */
/* IPC 鉴权                                                            */
/* ------------------------------------------------------------------ */

/**
 * Electron 生产模式没有 HTTP 网关在门口鉴权，IPC 就是唯一门禁。
 * 每条消息都验一次太贵（终端输入每秒好几条），所以按 sender 缓存 15s：
 * 单点登录踢人在桌面端的生效延迟最多 15s，这是刻意的取舍。
 */
const AUTH_CACHE_MS = 15000;
const authCache = new Map();

/**
 * 与 resolveUser 同一套逻辑，但把「鉴权后端不可用」和「令牌无效」分开返回。
 *
 * authenticate 现在每次回查 users 行，数据库抖一下就会抛错；把它当成「令牌无效」
 * 回 401，前端会清掉本地令牌并回登录页（src/service/base.ts 只看 status === 401），
 * 而 Redis 里的令牌其实还剩一个多小时 —— 一次抖动等于全员重输口令。
 * unavailable 仍然是 fail-closed（不放行），只是不牵连前端删令牌。
 */
async function resolveAuth(token, senderId, options = {}) {
  const raw = String(token || '');
  if (!raw) return { user: null, unavailable: false };
  const cached = senderId != null ? authCache.get(senderId) : null;
  if (cached && cached.token === raw && Date.now() - cached.at < AUTH_CACHE_MS) {
    return { user: cached.user, unavailable: false };
  }
  try {
    const { authenticate } = require(serverDist('service', 'auth.service.js'));
    // allowWatch：只读监控令牌只在 /api/watch/* 上被认，与 server.js / vite 中间件同一套语义
    const user = await authenticate(raw, options);
    if (senderId != null) {
      if (user) authCache.set(senderId, { token: raw, user, at: Date.now() });
      else authCache.delete(senderId);
    }
    return { user, unavailable: false };
  } catch (e) {
    // 既不写缓存也不 delete：这次查不到账号状态不代表令牌失效，下一条消息该重试。
    console.error('[IPC] 令牌校验失败: ' + (e && e.message ? e.message : e));
    return { user: null, unavailable: true };
  }
}

/** 不关心「不可用 vs 无效」区别的调用点（剪贴板、账号路由）继续用它 */
async function resolveUser(token, senderId, options = {}) {
  return (await resolveAuth(token, senderId, options)).user;
}

/** 与 server.js 的 assertSessionAccess 同一套语义 */
async function assertSessionAccess(token, sessionId, permissionKeys) {
  const { user, unavailable } = await resolveAuth(token);
  if (!user) {
    return unavailable
      ? { ok: false, status: 503, error: 'Auth backend unavailable' }
      : { ok: false, status: 401, error: 'Unauthorized' };
  }
  const permissions = user.permissions || {};
  if (!permissionKeys.some((k) => permissions[k])) {
    return { ok: false, status: 403, error: 'Forbidden: missing permission' };
  }
  let owner = '';
  try {
    const services = getServices();
    owner = services?.sshService?.getSessionOwner(String(sessionId)) || '';
  } catch { /* ignore */ }
  if (owner && owner !== user.userId) {
    return { ok: false, status: 403, error: 'Forbidden: session belongs to another user' };
  }
  // user 一并带出去：调用方（上传限流）需要 userId 做限流维度，
  // 单独再 resolveUser 一次会多跑一遍 authenticate
  return { ok: true, user };
}

/**
 * 上传相关的两条共享规则：文件名归一化 + 单文件字节上限。
 *
 * server.js 与 vite dev 都从 server/utils/security 取同一份实现，Electron 这条 IPC 以前
 * 两个都没接 —— 等于同一个「上传」功能在三个宿主里只有两个做了限制。
 * 这里也走 dist 产物，保证三宿主用的确实是同一份代码。
 */
function normalizeUploadName(name) {
  return require(serverDist('utils', 'security.js')).normalizeUploadName(name);
}

let _uploadLimitBytes = null;
function uploadLimitBytes() {
  if (_uploadLimitBytes == null) {
    _uploadLimitBytes = require(serverDist('utils', 'security.js')).maxUploadBytes();
  }
  return _uploadLimitBytes;
}

/**
 * 速率限制（P2-12）：与 server.js / vite dev 用同一份实现。
 * 模块缺失时降级为不限流并告警一次 —— 限流是加固项，不该因为产物不完整就让上传直接不可用。
 */
let _rateLimit = null;
function rateLimit() {
  if (_rateLimit) return _rateLimit;
  try {
    _rateLimit = require(serverDist('utils', 'rate-limit.js'));
  } catch (e) {
    console.warn('[security] 速率限制模块不可用，本次启动不限流: ' + (e && e.message ? e.message : e));
    _rateLimit = {
      UPLOAD_BUCKET: { capacity: 0, refillPerSecond: 0 },
      AI_BUCKET: { capacity: 0, refillPerSecond: 0 },
      takeToken: () => ({ allowed: true, retryAfterSeconds: 0 }),
    };
  }
  return _rateLimit;
}

// ========== API IPC 处理（替代渲染进程 require） ==========

function setupApiIPC() {
  ipcMain.handle('api:request', async (_event, payload) => {
    const services = await ensureServicesReady();
    if (!services) {
      return { status: 500, data: { ret: 500, msg: 'Services not available' } };
    }
    const pathname = String(payload?.pathname || '');
    const body = payload?.body || {};
    const token = String(payload?.token || '');

    try {
      // 账号相关端点：登录时还没有令牌，必须交给 handleAccountRoutes 自己判
      if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/users/') || pathname.startsWith('/oauth/')) {
        const { handleAccountRoutes } = require(serverDist('routes', 'auth.routes.js'));
        const user = await resolveUser(token);
        const result = await handleAccountRoutes(pathname, body, { token, user, ip: 'ipc' });
        if (!result) return { status: 404, data: { error: 'not_found', error_description: pathname } };
        return { status: result.status, data: result.body };
      }

      if (!pathname.startsWith('/api/')) {
        return { status: 400, data: { ret: 400, msg: 'Invalid API path' } };
      }
      // 业务接口必须登录：三个参数里第三个就是登录人，所有仓储都按它隔离
      // 只读监控令牌只在 /api/watch/* 上被认
      const { user, unavailable } = await resolveAuth(token, null, { allowWatch: pathname.startsWith('/api/watch/') });
      if (!user) {
        // 503 = 鉴权后端不可用（与 server.js / vite 同一套口径）：前端不会因此清令牌
        if (unavailable) {
          return { status: 503, data: { ret: 503, msg: 'Auth backend unavailable', error: 'auth_unavailable' } };
        }
        return { status: 401, data: { ret: 401, msg: 'Unauthorized' } };
      }
      const data = await services.serverModule.handleRoutes(pathname, body, user);
      return { status: 200, data };
    } catch (err) {
      const status = err?.statusCode || err?.status || 500;
      console.error('[IPC] API request failed:', err?.message || err);
      const data = { ret: status, msg: err?.message || 'Internal error' };
      // 与 server.js 保持同一份口径：只有 ApiError 显式带的 code 才回给渲染进程
      if (err?.name === 'ApiError' && typeof err.code === 'string') data.code = err.code;
      return { status, data };
    }
  });

  // 文件上传 IPC 处理（app:// 协议下 fetch 不可用）
  ipcMain.handle('file:upload', async (_event, payload) => {
    const services = await ensureServicesReady();
    if (!services) {
      return { success: false, error: 'Services not available' };
    }
    try {
      const { sessionId, fileName, fileData, token } = payload;
      if (!sessionId || !fileName || !fileData) {
        return { success: false, error: 'Missing sessionId, fileName, or fileData' };
      }
      // 文件名先过共享的归一化（去 ../ 与 NUL）：HTTP / WS 两条路都过，这里以前是漏的
      let safeName = '';
      try {
        safeName = normalizeUploadName(fileName);
      } catch (e) {
        return { success: false, error: e.message || 'Invalid file name' };
      }
      const access = await assertSessionAccess(token, sessionId, ['files', 'terminal']);
      if (!access.ok) return { success: false, error: access.error };
      // 上传次数限流（P2-12）：与 HTTP / WS 两条路同一个桶。排在量体积 / 转 Buffer 之前，
      // 超限的请求不该白拷一份
      const limiter = rateLimit();
      const uploadVerdict = limiter.takeToken(
        'upload',
        String(access.user.userId),
        limiter.UPLOAD_BUCKET.capacity,
        limiter.UPLOAD_BUCKET.refillPerSecond,
      );
      if (!uploadVerdict.allowed) {
        return { success: false, error: `上传过于频繁，请 ${uploadVerdict.retryAfterSeconds} 秒后再试`, fileName: safeName };
      }
      // 大小上限与 HTTP / WS 同一份配置：先量再转 Buffer，省得白拷一份超限数据
      const incomingBytes = fileData.byteLength || fileData.length || 0;
      const limit = uploadLimitBytes();
      if (incomingBytes > limit) {
        return { success: false, error: `File too large, limit ${limit} bytes`, fileName: safeName };
      }
      console.log(`[IPC] File upload: session=${sessionId}, file=${safeName}, size=${incomingBytes}`);
      const buffer = Buffer.from(fileData);
      // tracked 版本会顺手把这次传输记进审计（管理员在账号管理页看得到）
      const bytes = await services.sshService.uploadFileTracked(sessionId, safeName, buffer);
      return { success: true, bytes, fileName: safeName };
    } catch (err) {
      console.error('[IPC] File upload error:', err);
      return { success: false, error: err.message };
    }
  });

  // 文件下载 IPC 处理（app:// 协议下 fetch 不可用；直接在主进程保存到用户选择路径）
  ipcMain.handle('file:download', async (_event, payload) => {
    const services = await ensureServicesReady();
    if (!services) {
      return { success: false, error: 'Services not available' };
    }
    try {
      const { sessionId, remotePath, fileName, token } = payload || {};
      if (!sessionId || !remotePath) {
        return { success: false, error: 'Missing sessionId or remotePath' };
      }
      // 保存对话框的默认名只取基名：带着目录段会被 path.join 拼到家目录里的任意子路径
      let safeName = '';
      if (fileName) {
        try {
          safeName = path.basename(normalizeUploadName(fileName));
        } catch (e) {
          return { success: false, error: e.message || 'Invalid file name' };
        }
      }
      const access = await assertSessionAccess(token, sessionId, ['files', 'terminal']);
      if (!access.ok) return { success: false, error: access.error };
      const buffer = await services.sshService.downloadFileTracked(sessionId, remotePath);
      const { dialog } = require('electron');
      const defaultName = safeName || path.basename(remotePath) || 'download';
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save file as',
        defaultPath: path.join(os.homedir(), defaultName),
      });
      if (canceled || !filePath) {
        return { success: false, canceled: true };
      }
      fs.writeFileSync(filePath, buffer);
      return { success: true, filePath, size: buffer.length };
    } catch (err) {
      console.error('[IPC] File download error:', err);
      return { success: false, error: err.message };
    }
  });

  // 查询当前终端所在目录（Electron 模式：上传前由前端拉取，确保文件落到当前目录）
  //
  // 这条通道不传文件名，所以没有 normalizeUploadName 可接 —— 报告里把它与上传/下载并列
  // 是按行号归类的笔误；它需要的鉴权（assertSessionAccess）本来就在。
  ipcMain.handle('terminal:get-cwd', async (_event, payload) => {
    const services = await ensureServicesReady();
    if (!services) {
      return { cwd: '', error: 'Services not available' };
    }
    try {
      // zmodem=true 表示远端 rz 正在等待接收文件：禁止注入式探测，避免打断 rz
      // force=true 表示忽略缓存重新探测（用户手动重新检测 / 上传前兜底）
      const { sessionId, zmodem, force, token } = payload || {};
      if (!sessionId) {
        return { cwd: '', error: 'Missing sessionId' };
      }
      const access = await assertSessionAccess(token, sessionId, ['files', 'terminal']);
      if (!access.ok) return { cwd: '', error: access.error };
      const { cwd, reliable } = await services.sshService.getSessionCwdDetailed(sessionId, {
        allowShellProbe: !zmodem,
        preferTransferProcess: !!zmodem,
        force: !!force,
      });
      return { cwd, reliable };
    } catch (err) {
      console.error('[IPC] get-cwd error:', err);
      return { cwd: '', error: err.message };
    }
  });
}

// ========== 剪贴板 IPC 处理（sandbox 模式兜底） ==========

function setupClipboardIPC() {
  const { clipboard } = require('electron');
  ipcMain.on('clipboard:write', (_event, text) => {
    clipboard.writeText(text);
  });
  // 读剪贴板与其它 IPC 一样先验令牌：剪贴板里常有口令 / 私钥，
  // 以前这个通道完全无鉴权，等于任何能在渲染进程跑脚本的人都能把它整段拿走。
  ipcMain.handle('clipboard:read', async (event, payload) => {
    const token = typeof payload === 'string' ? payload : String(payload?.token || '');
    const user = await resolveUser(token, event.sender.id);
    if (!user) return '';
    return clipboard.readText();
  });
}

// ========== 终端 IPC 处理（替代 WebSocket） ==========

// 跟踪每个窗口的 sessionId 列表（用于窗口关闭时清理）
const windowSessions = new Map();

function setupTerminalIPC() {
  ipcMain.on('terminal:message', async (event, msg) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;

    const send = (response) => {
      if (!win.isDestroyed()) {
        win.webContents.send('terminal:event', response);
      }
    };

    const { type, sessionId: sid, data } = msg;
    const services = getServices();
    if (!services) {
      send({ type: 'error', data: 'Services not available (dev mode - use Vite WebSocket instead)' });
      return;
    }
    const { sshService, aiService, monitorService } = services;

    try {
      // 渲染进程在每条消息里都附了 token：Electron 生产模式没有网关，IPC 就是门禁
      const { user, unavailable } = await resolveAuth(msg.token, event.sender.id);
      if (!user) {
        send({ type: 'error', sessionId: sid, data: unavailable ? 'Auth backend unavailable' : 'Unauthorized' });
        return;
      }
      if (type !== 'ai-agent-run' && type !== 'ai-agent-stop' && type !== 'ai-agent-confirm' && !user.permissions?.terminal) {
        send({ type: 'error', sessionId: sid, data: 'Forbidden: missing permission' });
        return;
      }
      // 会话归属：create 是新建，其余按 sessionId 校（AI 会话用 aiSessionId）
      const targetSessionId = type === 'ai-agent-run' ? (data && data.aiSessionId) : sid;
      if (targetSessionId && type !== 'create') {
        const owner = sshService.getSessionOwner(targetSessionId);
        if (owner && owner !== user.userId) {
          send({ type: 'error', sessionId: targetSessionId, data: 'Forbidden: session belongs to another user' });
          return;
        }
      }

      switch (type) {
        case 'create': {
          const { connectionId, cols, rows, name, serverShellPassword, clearScreen } = data || {};
          if (!connectionId) {
            send({ type: 'error', data: 'Missing connectionId' });
            return;
          }
          const sessionId = sid || `ssh-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;

          // 跟踪此窗口的 session
          if (!windowSessions.has(win.id)) windowSessions.set(win.id, new Set());
          windowSessions.get(win.id).add(sessionId);

          const session = await sshService.createSession(sessionId, connectionId, cols || 80, rows || 24, name, (msg) => {
            send({ type: 'conn-log', sessionId, data: msg });
          }, user.userId, { serverShellPassword, clearScreen });

          // 绑定输出
          const sendOutput = (chunk) => {
            if (win.isDestroyed()) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const hasBinary = buf.some(b => b > 127);
            if (!hasBinary) {
              try { sshService.notifyOutput(sessionId, buf.toString('utf-8')); } catch (e) { /* ignore */ }
            }
            if (hasBinary) {
              send({ type: 'terminal', sessionId, data: buf.toString('base64'), binary: true });
            } else {
              send({ type: 'terminal', sessionId, data: buf.toString('utf-8') });
            }
          };
          const sendClose = (source) => () => {
            console.log(`[IPC] ${source} closed: ${sessionId}`);
            send({ type: 'close', sessionId });
          };

          if (session.pty) {
            session.pty.onData(sendOutput);
            session.pty.onExit(sendClose('Local PTY'));
          } else if (session.childProcess) {
            session.childProcess.stdout.on('data', sendOutput);
            session.childProcess.stderr.on('data', sendOutput);
            session.childProcess.on('close', sendClose('Local shell'));
          } else if (session.stream) {
            session.stream.on('data', sendOutput);
            session.stream.on('close', sendClose('SSH stream'));
          }

          send({ type: 'status', sessionId, data: 'connected' });
          break;
        }

        case 'reconnect': {
          if (sid) {
            sshService.closeSession(sid);
          }
          // 复用 create 逻辑
          const { connectionId, cols, rows, name, serverShellPassword, clearScreen } = data || {};
          if (!connectionId) {
            send({ type: 'error', data: 'Missing connectionId' });
            return;
          }
          const sessionId = sid || `ssh-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;

          if (!windowSessions.has(win.id)) windowSessions.set(win.id, new Set());
          windowSessions.get(win.id).add(sessionId);

          const session = await sshService.createSession(sessionId, connectionId, cols || 80, rows || 24, name, (msg) => {
            send({ type: 'conn-log', sessionId, data: msg });
          }, user.userId, { serverShellPassword, clearScreen });

          const sendOutput = (chunk) => {
            if (win.isDestroyed()) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const hasBinary = buf.some(b => b > 127);
            if (!hasBinary) {
              try { sshService.notifyOutput(sessionId, buf.toString('utf-8')); } catch (e) { /* ignore */ }
            }
            if (hasBinary) {
              send({ type: 'terminal', sessionId, data: buf.toString('base64'), binary: true });
            } else {
              send({ type: 'terminal', sessionId, data: buf.toString('utf-8') });
            }
          };
          const sendClose = (source) => () => {
            send({ type: 'close', sessionId });
          };

          if (session.pty) {
            session.pty.onData(sendOutput);
            session.pty.onExit(sendClose('Local PTY'));
          } else if (session.childProcess) {
            session.childProcess.stdout.on('data', sendOutput);
            session.childProcess.stderr.on('data', sendOutput);
            session.childProcess.on('close', sendClose('Local shell'));
          } else if (session.stream) {
            session.stream.on('data', sendOutput);
            session.stream.on('close', sendClose('SSH stream'));
          }

          send({ type: 'status', sessionId, data: 'connected' });
          break;
        }

        case 'terminal': {
          if (sid && data) {
            if (msg.binary) {
              sshService.writeData(sid, Buffer.from(data, 'base64'));
            } else {
              sshService.writeData(sid, data);
            }
          }
          break;
        }

        case 'resize': {
          if (sid && data) {
            sshService.resize(sid, data.cols, data.rows);
          }
          break;
        }

        case 'close': {
          if (sid) {
            sshService.deleteSession(sid);
            const sessions = windowSessions.get(win.id);
            if (sessions) sessions.delete(sid);
          }
          break;
        }

        case 'ai-agent-run': {
          // 与 server.js / vite.config.ts 的 WS 处理保持同一套参数：
          // chatId 是对话存储 key，aiSessionId 是命令要跑在哪个终端，两者不是一回事。
          const { aiSessionId, chatId, message, context, skillId, locale, modelId, approvalTokens } = data || {};
          if (!user.permissions?.ai) {
            send({ type: 'ai-agent-event', event: { type: 'error', error: 'Forbidden: missing permission' } });
            return;
          }
          // aiSessionId 允许为空：终端关掉时纯问答仍然有意义，
          // 执行命令由 ai.service 的 terminalGuard 拦住并说明「先打开终端」
          if (!message) {
            send({ type: 'ai-agent-event', event: { type: 'error', error: 'Missing params: message' } });
            return;
          }
          // AI 限流（P2-12）：与 server.js / vite 的 WS 以及 REST 的 /api/ai/* 共用同一个桶，
          // 三宿主不同步就会变成「桌面能刷、上线不能」或者反过来
          const aiLimiter = rateLimit();
          const aiVerdict = aiLimiter.takeToken(
            'ai',
            String(user.userId),
            aiLimiter.AI_BUCKET.capacity,
            aiLimiter.AI_BUCKET.refillPerSecond,
          );
          if (!aiVerdict.allowed) {
            send({ type: 'ai-agent-event', event: { type: 'error', error: `AI 请求过于频繁，请 ${aiVerdict.retryAfterSeconds} 秒后再试`, code: 'rate_limited' } });
            return;
          }
          const terminalSid = typeof aiSessionId === 'string' ? aiSessionId : '';
          const conversationId = chatId || terminalSid;
          if (!conversationId) {
            send({ type: 'ai-agent-event', event: { type: 'error', error: 'Missing params: chatId' } });
            return;
          }
          console.log(`[IPC] AI Agent run: chat=${conversationId}, terminal=${terminalSid || 'none'}, model=${modelId || 'auto'}, skill=${skillId || 'none'}`);
          aiService.agentRun(user.userId, conversationId, terminalSid, message, context, (agentEvent) => {
            send({ type: 'ai-agent-event', sessionId: terminalSid, chatId: conversationId, event: agentEvent });
            // 与 server.js / vite.config.ts 一致：工具侧按权限位自己判，漏传等于全拒
          }, { skillId, locale, modelId, permissions: user.permissions || {},
            // 用户刚确认的中风险命令：一次性 token，只在紧接着的这一轮生效
            approvalTokens: Array.isArray(approvalTokens)
              ? approvalTokens.filter((token) => typeof token === 'string')
              : [],
          }).catch((err) => {
            send({ type: 'ai-agent-event', sessionId: terminalSid, chatId: conversationId, event: { type: 'error', error: err.message } });
          });
          break;
        }

        case 'ai-agent-stop': {
          const { aiSessionId: stopSid, chatId: stopChatId } = data || {};
          // 中止的粒度是对话而不是终端；带 ownerId 才不会拿别人的 id 中止对方的 Agent
          const stopTarget = stopChatId || stopSid;
          if (stopTarget) aiService.stopAgent(user.userId, stopTarget);
          break;
        }

        case 'ai-agent-confirm': {
          // 中风险命令的人类确认：工具正停在原地等这次点击（归属与对话由 ai.service 按 userId 校验）；
          // 拒绝也要把结果送回去，否则那一轮要干等到卡片过期
          const { approvalId, chatId: confirmChatId, aiSessionId: confirmSid } = data || {};
          const confirmTarget = confirmChatId || confirmSid;
          const decision = data?.decision === 'deny' ? 'deny' : 'approve';
          if (!user.permissions?.ai) {
            send({ type: 'ai-agent-event', event: { type: 'confirm_denied', error: 'Forbidden: missing permission', code: 'forbidden' } });
            break;
          }
          if (!approvalId || !confirmTarget) {
            send({ type: 'ai-agent-event', event: { type: 'confirm_denied', error: 'Missing params: approvalId / chatId', code: 'bad_request' } });
            break;
          }
          const result = aiService.resolveApproval(user.userId, confirmTarget, approvalId, decision);
          console.log(`[IPC] AI Agent confirm: id=${approvalId} decision=${decision} ok=${result.ok}${result.code ? ` code=${result.code}` : ''}`);
          send({
            type: 'ai-agent-event',
            sessionId: confirmSid || '',
            chatId: confirmTarget,
            event: result.ok
              // blocking：工具已经续完了，前端不要再发一轮，否则同一条命令会跑两次
              ? { type: 'confirm_approved', approval: { ...result.approval, token: result.token }, blocking: !!result.blocking }
              : { type: 'confirm_denied', approval: result.approval, error: result.error, code: result.code },
          });
          break;
        }

        default:
          send({ type: 'error', data: `Unknown message type: ${type}` });
      }
    } catch (err) {
      console.error('[IPC] Error processing message:', err);
      send({ type: 'error', data: err.message || 'Internal error', code: err.code });
    }
  });
}

// ========== 注册监控事件回调 ==========

function setupMonitorEvents() {
  const services = getServices();
  if (services?.monitorService) {
    services.monitorService.onEvent((sid, event) => {
      // 广播到所有窗口（简化处理）
      BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
          win.webContents.send('terminal:event', { type: 'monitor-event', sessionId: sid, event });
        }
      });
    });
  }
}

// ========== 窗口关闭清理 ==========

function cleanupWindow(win) {
  const sessions = windowSessions.get(win.id);
  if (sessions) {
    const services = getServices();
    if (services) {
      sessions.forEach(sid => {
        try {
          services.monitorService.stopSessionMonitors(sid);
          // 仅关闭连接，不删除元数据（保留 sessions.json 供下次启动恢复）
          services.sshService.closeSession(sid);
        } catch (e) { /* ignore */ }
      });
    }
    windowSessions.delete(win.id);
  }
}

// ========== 创建窗口 ==========

function createWindow(loadTarget) {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    title: 'AetherOps - AI Terminal',
    icon: path.join(__dirname, '..', 'public', process.platform === 'darwin' ? 'favicon.icns' : process.platform === 'win32' ? 'favicon.ico' : 'favicon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // 三个开关是渲染进程与 Node 之间的全部隔离手段，缺一个就是「网页里的 JS 能直接碰文件系统」：
      // contextIsolation 隔开 preload 与页面全局，nodeIntegration 关掉页面侧 require，sandbox 把渲染进程关进 OS 沙箱
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (loadTarget.startsWith('http')) {
    mainWindow.loadURL(loadTarget);
  } else if (loadTarget.startsWith('app://')) {
    mainWindow.loadURL(loadTarget);
  } else {
    mainWindow.loadFile(loadTarget);
  }

  mainWindow.on('closed', () => {
    if (mainWindow) {
      cleanupWindow(mainWindow);
      mainWindow = null;
    }
  });

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // 生产模式下可通过快捷键打开 DevTools 调试
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if ((input.meta || input.control) && input.shift && input.key.toLowerCase() === 'i') {
      mainWindow.webContents.toggleDevTools();
    }
  });
}

// ========== 应用菜单 ==========

function setupMenu() {
  const isMac = process.platform === 'darwin';

  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { label: 'About AetherOps', click: () => shell.openExternal('https://aigcwhere.com/opensource/aetherops') },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Connection', accelerator: 'CmdOrCtrl+N', click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('menu:action', 'new-connection');
          }
        }},
        { type: 'separator' },
        { role: 'quit', label: 'Quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Documentation', click: () => shell.openExternal('https://github.com/SubDong/AetherOps') },
        { label: 'Report Issue', click: () => shell.openExternal('https://github.com/SubDong/AetherOps/issues') },
        { type: 'separator' },
        { label: 'About', click: () => shell.openExternal('https://aigcwhere.com/opensource/aetherops') },
        { type: 'separator' },
        { label: 'Check for Updates...', click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('menu:action', 'check-update');
          }
        }},
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ========== 应用生命周期 ==========

app.whenReady().then(() => {
  // 安全响应头：与 server.js / vite dev 同一份实现（server/utils/csp）
  const viewIndexPath = path.join(__dirname, '..', 'dist', 'view', 'index.html');
  let securityHeadersFn = null;
  try {
    securityHeadersFn = require(serverDist('utils', 'csp.js')).securityHeaders;
  } catch (e) {
    console.warn('[Electron] CSP 模块不可用，本次启动不下发安全响应头: ' + e.message);
  }

  /** 只给 HTML 响应包头；包装失败就原样返回，绝不因为加个头把页面搞成加载失败 */
  async function withSecurityHeaders(responsePromise) {
    const response = await responsePromise;
    if (!securityHeadersFn) return response;
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) return response;
    try {
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(securityHeadersFn({ htmlPath: viewIndexPath }))) headers.set(key, value);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (e) {
      console.warn('[Electron] 包装安全响应头失败: ' + e.message);
      return response;
    }
  }

  // 注册 app:// 协议处理器（生产模式加载本地文件）
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    // app://local/xxx → 项目根目录/dist/xxx
    const filePath = path.join(__dirname, '..', 'dist', pathname);
    // 前端是 history 路由：/login、/users 这类地址不是文件，
    // 不回落就会拿到一个不存在的路径（登录页白屏、刷新白屏）。
    // Web 那边有 server.js 的 SPA fallback 兼底，桌面端只能在这里自己做。
    const isFile = path.extname(pathname) !== '';
    if (!isFile || !fs.existsSync(filePath)) {
      return withSecurityHeaders(net.fetch('file://' + path.join(__dirname, '..', 'dist', 'view', 'index.html')));
    }
    return withSecurityHeaders(net.fetch('file://' + filePath));
  });

  setupApiIPC();
  setupTerminalIPC();
  setupClipboardIPC();
  setupMenu();

  // 初始化服务（仅生产模式加载模块，开发模式由 Vite 提供）
  // 必须等依赖就绪：连库、迁移、Redis、初始管理员都在这一里，
  // 否则首个登录请求会报「表不存在」或没有初始账号。
  ensureServicesReady().then((services) => {
    if (services) console.log('[Electron] Services initialized (production mode)');
    else console.log('[Electron] Services skipped (dev mode - using Vite dev server)');
  });

  let target;
  if (isDev) {
    target = devUrl;
    console.log(`[Electron] Dev mode, connecting to ${target}`);
  } else {
    target = 'app://local/view/index.html';
    console.log(`[Electron] Production mode, loading ${target}`);
  }

  createWindow(target);

  // 初始化自动更新（生产模式启用，开发模式自动禁用）
  initAutoUpdater({ isDev });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(target);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
