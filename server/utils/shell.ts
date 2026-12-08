import * as crypto from 'crypto';

export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

/**
 * 命令风险档位。
 *
 * - `safe`    —— 常规命令，直接跑；
 * - `confirm` —— 会造成事实损失、但属于运维日常（`rm -rf /var/log/nginx`）：不直接拦，
 *                交给人类在界面上点一下确认，AI 自己点不了；
 * - `blocked` —— 不可逆的毁灭性操作（`rm -rf /`、`mkfs`、`dd of=/dev/sda`）：没有确认入口。
 *
 * 三档而不是两档的原因：二元判断把「删一个日志目录」和「格式化磁盘」同等对待，
 * 结果是为了不误伤而整体放宽，闸门等于没有。
 */
export type CommandRiskLevel = 'safe' | 'confirm' | 'blocked';

export interface CommandRisk {
  /**
   * 是否「不需要硬拦」。**注意它不是「可以直接执行」**：
   * `confirm` 档同样是 true，因为批量面板等处是人在界面上点执行，人工点击本身就是确认。
   * 机器自动跑（AI 工具）必须以 `level` 判断，只看 `safe` 会把确认档当放行。
   */
  safe: boolean;
  level: CommandRiskLevel;
  /** 命中的规则代号：前端按它显示本地化说明，不去解析 reason 里的英文 */
  code?: string;
  reason?: string;
}

interface RiskRule {
  code: string;
  pattern: RegExp;
}

/**
 * 硬拦：造成的数据不可恢复，且几乎不可能是正常运维意图。
 * 这些不给确认入口 —— 需要人工执行请打开终端自己敲。
 */
const BLOCKED_RULES: RiskRule[] = [
  { code: 'rm-root', pattern: /(?:^|[;&|(]\s*)rm\s+[^\n]*\s(?:\/|\/\*|--no-preserve-root)(?:\s|$)/i },
  { code: 'mkfs', pattern: /(?:^|[;&|(]\s*)mkfs(?:\.|\s)/i },
  { code: 'dd-device', pattern: /(?:^|[;&|(]\s*)dd\s+[^\n]*(?:of=\/dev\/|if=\/dev\/zero)/i },
  // shred 普通文件落 confirm（下面有规则），只有抹设备才硬拦
  { code: 'shred-device', pattern: /(?:^|[;&|(]\s*)shred\s+[^\n]*\/dev\//i },
  // 只拦「整盘」：/var/www 上是运维常见（且可恢复）的权限事故，落 confirm 就够
  { code: 'chmod-root', pattern: /(?:^|[;&|(]\s*)chmod\s+-R\s+777\s+\/\*?(?:\s|$)/i },
  { code: 'chown-root', pattern: /(?:^|[;&|(]\s*)chown\s+-R\s+[^\n]+\s+\/\*?(?:\s|$)/i },
  { code: 'format-drive', pattern: /(?:^|[;&|(]\s*)format\s+[a-z]:/i },
  { code: 'clear-disk', pattern: /(?:^|[;&|(]\s*)Clear-Disk\b/i },
  { code: 'remove-drive', pattern: /(?:^|[;&|(]\s*)Remove-Item\s+[^\n]*(?:-Recurse\s+[^\n]*)?[a-z]:\\\s*$/i },
  { code: 'fork-bomb', pattern: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/ },
  { code: 'pipe-to-shell', pattern: /(?:curl|wget)\s+[^\n|;]+\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python|node)/i },
  // 不带锚点：> /dev/sda 前面总是还有 echo / cat 这类命令
  { code: 'write-device', pattern: />\s*\/dev\/(?:sd|hd|nvme|vd|xvd)/i },
];

/**
 * 需要人类确认：会丢数据、断服务、改系统配置，但在运维里是正常动作。
 *
 * 只做「命令文本层面」的识别，不做语义分析 —— 一条 `bash -c "$(cat file)"`
 * 就能绕过，所以它是闸门，不是沙箱。
 */
const CONFIRM_RULES: RiskRule[] = [
  { code: 'rm-recursive', pattern: /(?:^|[;&|(]\s*)rm\s+-[a-z]*r[a-z]*\s/i },
  { code: 'find-delete', pattern: /(?:^|[;&|(]\s*)find\s+[^\n]*-delete/i },
  { code: 'truncate', pattern: /(?:^|[;&|(]\s*)truncate\s+-s\s*0\b/i },
  { code: 'shred', pattern: /(?:^|[;&|(]\s*)shred\s+/i },
  { code: 'dd-write', pattern: /(?:^|[;&|(]\s*)dd\s+[^\n]*of=/i },
  { code: 'service-stop', pattern: /(?:^|[;&|(]\s*)(?:systemctl|service)\s+(?:stop|disable|mask|kill)\s/i },
  { code: 'kill-wide', pattern: /(?:^|[;&|(]\s*)(?:killall|pkill)\s|(?:^|[;&|(]\s*)kill\s+-9\s+-1\b/i },
  { code: 'firewall-flush', pattern: /(?:^|[;&|(]\s*)(?:iptables\s+-F|iptables\s+-X|ufw\s+disable|firewall-cmd\s+--panic)/i },
  { code: 'etc-write', pattern: /(?:>|>>)\s*\/etc\/|(?:^|[;&|(]\s*)sed\s+-i[^\n]*\s\/etc\/|(?:^|[;&|(]\s*)(?:cp|mv)\s+[^\n]*\s\/etc\//i },
  { code: 'perm-recursive', pattern: /(?:^|[;&|(]\s*)(?:chmod|chown)\s+-R/i },
  { code: 'pkg-remove', pattern: /(?:^|[;&|(]\s*)(?:apt|apt-get|yum|dnf|zypper|apk)\s+(?:remove|purge|erase|autoremove)|(?:^|[;&|(]\s*)pacman\s+-R/i },
  { code: 'power', pattern: /(?:^|[;&|(]\s*)(?:reboot|shutdown|poweroff|halt)\b|(?:^|[;&|(]\s*)init\s+[06]\b/i },
  { code: 'user-cron', pattern: /(?:^|[;&|(]\s*)(?:userdel|visudo)\s|(?:^|[;&|(]\s*)passwd\s|(?:^|[;&|(]\s*)crontab\s+-r/i },
  { code: 'docker-prune', pattern: /(?:^|[;&|(]\s*)docker\s+system\s+prune|(?:^|[;&|(]\s*)docker\s+(?:rm|rmi)\s+-f/i },
  { code: 'git-rewind', pattern: /(?:^|[;&|(]\s*)git\s+(?:reset\s+--hard|clean\s+-[a-z]*f)/i },
];

/**
 * 间接执行：闸门看不进引号 / 脚本 / 解释器内部，所以这类命令一律要人点确认。
 *
 * 放 confirm 档而不是 blocked：这些写法本身是正常运维动作（`bash -c "..."` 很常见），
 * 需要的是「让人看一眼」而不是「禁止」。真正危险的内容由 BLOCKED_RULES 在
 * splitSegments 拆出来的片段上判定 —— 拆段之后 `bash -c "rm -rf /"` 的引号内容
 * 会被当成独立片段，直接命中 rm-root。
 */
const INDIRECT_RULES: RiskRule[] = [
  { code: 'shell-c', pattern: /(?:^|[;&|(]\s*)(?:ba|z|k|da)?sh\s+(?:-\w+\s+)*-c\b/i },
  { code: 'eval', pattern: /(?:^|[;&|(]\s*)eval\s/i },
  { code: 'source', pattern: /(?:^|[;&|(]\s*)(?:source|\.)\s+[/~$]/i },
  { code: 'interp-c', pattern: /(?:^|[;&|(]\s*)(?:python3?|perl|ruby|node|php)\s+(?:-\w+\s+)*-(?:c|e)\b/i },
  { code: 'decode-exec', pattern: /(?:^|[;&|(]\s*)base64\s+(?:-\w+\s+)*(?:-d|--decode)/i },
  { code: 'script-exec', pattern: /(?:^|[;&|(]\s*)(?:(?:ba|z|k|da)?sh|python3?|perl|ruby|node|pwsh|powershell)(?:\s+-\S+)*\s+\S*\.(?:sh|bash|ps1|py|pl|rb|js)\b/i },
  { code: 'script-write', pattern: /(?:>|>>)\s*\S*\.(?:sh|bash|ps1|py|pl|rb|js)\b/i },
];

/** 逐段判定时用的完整 confirm 规则集 */
const CONFIRM_ALL_RULES: RiskRule[] = [...CONFIRM_RULES, ...INDIRECT_RULES];

/**
 * 单条命令超过这个长度就不再逐段判定。
 *
 * 逐段判定是 O(段数 × 规则数)，超长命令既是 DoS 面，也是「把危险片段藏到第 N 段之后」
 * 的绕过面。正常运维命令不会到这个量级，直接硬拦比留个确认入口更安全。
 */
const MAX_ASSESS_LENGTH = 100_000;

/**
 * 把一条命令拆成「可独立执行」的片段，逐段送规则判定。
 *
 * 为什么必须拆：BLOCKED_RULES / CONFIRM_RULES 的锚点都是 `(?:^|[;&|(]\s*)`，
 * 也就是只对「字符串开头」或「; & | ( 之后」的命令生效；而归一化会把 \s+ 折叠成空格、
 * 正则也没有 m 标志 —— 于是换行后的命令一律逃过判定。实测 `echo ok\nrm -rf /`
 * 会被判成 safe 并直接执行。
 *
 * 拆法：
 * 1. 引号里的内容单独成段 —— `bash -c "rm -rf /"` 的引号里藏的是另一条命令；
 * 2. 按 shell 分隔符切分 —— 换行、;、&&、||、|、&、$(、反引号。
 *
 * 代价：会误伤 `echo "rm -rf /"` 这类只是把危险字符串打印出来的命令。这是有意的取舍：
 * 闸门宁可多拦一次 echo，也不能放过 bash -c 里的 rm -rf /。
 */
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = (value || '').trim();
    if (trimmed) segments.push(trimmed);
  };

  const quoted = /"([^"]*)"|'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(command)) !== null) {
    push(match[1] ?? match[2]);
  }

  for (const part of command.split(/\r?\n|;|&&|\|\||\||&|\$\(|`/)) {
    push(part);
  }

  return segments;
}

/** 折叠行接续、压掉多余空白、剥掉 sudo —— 每一段都要单独做一遍 */
function normalizeSegment(value: string): string {
  return value
    .replace(/\\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(^|[;&|(]\s*)sudo\s+/gi, '$1');
}

export function assessDangerousCommand(command: string): CommandRisk {
  const trimmed = String(command || '').trim();
  if (!trimmed) return { safe: false, level: 'blocked', code: 'empty', reason: 'Empty command' };
  if (trimmed.length > MAX_ASSESS_LENGTH) {
    return {
      safe: false,
      level: 'blocked',
      code: 'command-too-long',
      reason: 'BLOCKED: command is too long to be screened safely',
    };
  }

  // 逐段判定（原因见 splitSegments）。整条也判一遍：pipe-to-shell / write-device
  // 这类规则跨分隔符，拆开反而匹配不到。
  let confirmHit: RiskRule | undefined;
  for (const candidate of [trimmed, ...splitSegments(trimmed)]) {
    const normalized = normalizeSegment(candidate);

    for (const rule of BLOCKED_RULES) {
      if (rule.pattern.test(normalized)) {
        return {
          safe: false,
          level: 'blocked',
          code: rule.code,
          reason: 'BLOCKED: high-risk destructive command requires manual execution',
        };
      }
    }

    if (confirmHit) continue;
    for (const rule of CONFIRM_ALL_RULES) {
      if (rule.pattern.test(normalized)) {
        confirmHit = rule;
        break;
      }
    }
  }

  if (confirmHit) {
    return {
      safe: true,
      level: 'confirm',
      code: confirmHit.code,
      reason: 'CONFIRM: this command needs a human confirmation before it runs',
    };
  }

  return { safe: true, level: 'safe' };
}

export function randomId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}
