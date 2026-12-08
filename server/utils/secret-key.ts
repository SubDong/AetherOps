import * as fs from 'fs';
import * as crypto from 'crypto';
import { getDataPath } from './data-dir';

/**
 * 数据目录下的 AES 主密钥读取器（connections.key / ai-config.key 共用）。
 *
 * 旧实现是一条「降级链」：读失败 → chmod → 仍失败就 unlink 重建 → 再失败用
 * `sha256(hostname + homedir + 固定盐)` 兜底。三个分支都会造成不可逆损失：
 *  - 重建：所有 `enc:v1:` 密文永久作废，SSH 口令与 AI Key 只能逐条重填；
 *  - 兜底：密钥可由本机任意进程推导，等于把加密降级成编码；
 *  - 触发条件又极普通（一次 IO 抖动、权限被改、磁盘满）。
 *
 * 现在的规则：
 *  1. 主密钥可读 → 直接用，并补写一份 `<name>.backup`（只补写，绝不覆盖已有备份）；
 *  2. 主密钥不可用 → 用备份恢复；
 *  3. 两个文件都不存在 → 首次启动，生成并同时写备份；
 *  4. 文件存在但读不出来 → **直接抛错**：不重建、不兜底，把处置权交还给运维。
 */
type KeyFileState = 'ok' | 'missing' | 'unreadable';

interface KeyFileResult {
  state: KeyFileState;
  content: string;
  error?: string;
}

function deriveKey(content: string): Buffer {
  return crypto.createHash('sha256').update(content).digest();
}

function writeKeyFile(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch { /* Windows 上 chmod 语义有限，忽略 */ }
}

/**
 * 读一个密钥文件。
 *
 * 只允许「修权限后重读一次」这一种自愈动作：删除与重建都被禁止，
 * 因为我们无法区分「文件坏了」和「权限被改了」，而前者的重建代价是全部凭据。
 */
function readKeyFile(filePath: string): KeyFileResult {
  try {
    fs.statSync(filePath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { state: 'missing', content: '' };
    return { state: 'unreadable', content: '', error: e?.message };
  }

  const read = () => fs.readFileSync(filePath, 'utf8').trim();
  try {
    const content = read();
    if (!content) return { state: 'unreadable', content: '', error: '密钥文件为空' };
    return { state: 'ok', content };
  } catch (e: any) {
    try {
      fs.chmodSync(filePath, 0o600);
      const content = read();
      if (!content) return { state: 'unreadable', content: '', error: '密钥文件为空' };
      return { state: 'ok', content };
    } catch (e2: any) {
      return { state: 'unreadable', content: '', error: e2?.message || e?.message };
    }
  }
}

/**
 * 读取（必要时首次创建）数据目录下的密钥文件，返回 32 字节 AES 密钥。
 *
 * @param fileName 密钥文件名，如 `connections.key`
 * @param label    日志前缀，如 `ConnectionService`
 * @throws 密钥文件存在但读不出来时抛错（不重建、不兜底）
 */
export function loadOrCreateSecretKey(fileName: string, label: string): Buffer {
  const keyPath = getDataPath(fileName);
  const backupPath = `${keyPath}.backup`;
  const primary = readKeyFile(keyPath);
  const backup = readKeyFile(backupPath);

  if (primary.state === 'ok') {
    if (backup.state === 'missing') {
      try {
        writeKeyFile(backupPath, primary.content);
        console.log(`[${label}] 已补写密钥备份: ${backupPath}`);
      } catch (e: any) {
        console.warn(`[${label}] 写密钥备份失败（不影响主密钥）: ${e?.message}`);
      }
    } else if (backup.state === 'ok' && backup.content !== primary.content) {
      console.warn(
        `[${label}] 密钥备份与主密钥不一致（${backupPath}），以主密钥为准；` +
        `请人工确认哪一份是对的，再决定是否覆盖备份`,
      );
    }
    return deriveKey(primary.content);
  }

  if (backup.state === 'ok') {
    console.warn(
      `[${label}] 主密钥不可用（${primary.error || '文件不存在'}），改用备份密钥 ${backupPath}`,
    );
    return deriveKey(backup.content);
  }

  if (primary.state === 'unreadable' || backup.state === 'unreadable') {
    throw new Error(
      `加密密钥文件无法读取：${keyPath}（${primary.error || backup.error || '未知原因'}）。` +
      `为避免已保存的凭据永久失效，服务不会自动重建密钥。` +
      `请修复该文件的权限/属主后重启；若密钥确实已丢失，请从备份 ${backupPath} 恢复，` +
      `确认无备份后再手动删除密钥文件重新开始（届时旧凭据需要逐条重填）。`,
    );
  }

  // 主密钥与备份都不存在：首次启动
  const secret = crypto.randomBytes(32).toString('base64url');
  writeKeyFile(keyPath, secret);
  try {
    writeKeyFile(backupPath, secret);
  } catch (e: any) {
    console.warn(`[${label}] 写密钥备份失败（不影响主密钥）: ${e?.message}`);
  }
  console.log(`[${label}] 已创建新的加密密钥: ${keyPath}（备份: ${backupPath}）`);
  return deriveKey(secret);
}
