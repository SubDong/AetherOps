/**
 * 安全响应头（CSP + nosniff 等）。
 *
 * 放在 server/utils 而不是各宿主各写一份：Web（server.js）、Vite dev（vite.config.ts）、
 * Electron（app:// 协议）加载的是同一份前端产物，CSP 写歪一处就是「某个宿主白屏」。
 *
 * script-src 用 hash 而不是 'unsafe-inline'：index.html 里有两段构建期就固定的内联脚本
 * （读 __INITIAL_STATE__、监听 vite:preloadError）。hash 按当前 index.html 现算并按 mtime 缓存，
 * 构建产物变了自动跟着变，不会像硬编码 hash 那样悄悄失效。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';

/** 会被浏览器执行、因此需要进 CSP hash 的 <script type>；其余（text/template、application/json）只是数据块 */
const EXECUTABLE_TYPES = new Set(['', 'text/javascript', 'module']);

/**
 * 基础指令。
 *
 * style-src 必须带 'unsafe-inline'：Vue 的 :style 绑定、xterm 的 DOM 渲染、bootstrap modal
 * 都直接写 style 属性，砍掉会整片样式失效。脚本侧才是 XSS 的主战场，这里已经收紧。
 *
 * base-uri 用 'self' 而不是更严格的 'none'：index.html 靠 <base href> 承载部署前缀，
 * 'none' 会让浏览器直接忽略这个标签，相对路径随之解析错位。
 */
const BASE_DIRECTIVES: Array<[string, string]> = [
  ['default-src', "'self'"],
  ['style-src', "'self' 'unsafe-inline'"],
  ['img-src', "'self' data: blob:"],
  ['font-src', "'self' data:"],
  ['connect-src', "'self' ws: wss:"],
  ['worker-src', "'self' blob:"],
  ['object-src', "'none'"],
  ['base-uri', "'self'"],
  ['form-action', "'self'"],
  ['frame-ancestors', "'self'"],
];

/** dev 下 Vite 会注入 HMR 内联脚本并用 eval 做 sourcemap，只能放宽 */
const DEV_SCRIPT_SRC = "'self' 'unsafe-inline' 'unsafe-eval'";

function cspDisabled(): boolean {
  const value = String(process.env.AETHEROPS_CSP || '').toLowerCase();
  return value === 'off' || value === 'false' || value === '0';
}

/**
 * 提取 HTML 里可执行内联脚本的 sha256。
 *
 * <script> 是 raw text 元素，内容不做实体解码，所以直接对原文取哈希；
 * 只把 CRLF 归一成 LF —— HTML 解析器本来就会这么规范化。
 */
function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] || '').toLowerCase();
    if (!EXECUTABLE_TYPES.has(type)) continue;
    const body = match[2].replace(/\r\n/g, '\n');
    if (!body) continue;
    hashes.push(`'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  return hashes;
}

let cached: { key: string; mtimeMs: number; csp: string } | null = null;

function serialize(directives: Array<[string, string]>): string {
  return directives.map(([name, value]) => `${name} ${value}`).join('; ');
}

/**
 * 生成 CSP。
 *
 * 读不到 index.html 时不带任何 hash，也不退回 'unsafe-inline'：
 * 宁可让内联脚本被拦（页面立刻暴露问题），也不要静默开一个等于没有的 CSP。
 */
export function buildCsp(htmlPath?: string, dev = false): string {
  if (dev) return serialize([...BASE_DIRECTIVES, ['script-src', DEV_SCRIPT_SRC]]);

  let hashes: string[] = [];
  if (htmlPath) {
    try {
      const stat = fs.statSync(htmlPath);
      if (cached && cached.key === htmlPath && cached.mtimeMs === stat.mtimeMs) return cached.csp;
      hashes = inlineScriptHashes(fs.readFileSync(htmlPath, 'utf8'));
      const csp = serialize([...BASE_DIRECTIVES, ['script-src', ["'self'", ...hashes].join(' ')]]);
      cached = { key: htmlPath, mtimeMs: stat.mtimeMs, csp };
      return csp;
    } catch {
      /* 落到下面的无 hash 版本 */
    }
  }
  return serialize([...BASE_DIRECTIVES, ['script-src', "'self'"]]);
}

export interface SecurityHeaderOptions {
  /** 页面 HTML 路径：用于计算内联脚本 hash */
  htmlPath?: string;
  /** Vite dev server 需要放宽 script-src */
  dev?: boolean;
}

/** 三个宿主共用的一组响应头 */
export function securityHeaders(options: SecurityHeaderOptions = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };
  // AETHEROPS_CSP=off 是应急出口：CSP 改错会白屏，留一个不用改代码就能回滚的开关
  if (!cspDisabled()) headers['Content-Security-Policy'] = buildCsp(options.htmlPath, options.dev);
  return headers;
}
