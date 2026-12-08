/**
 * 删号清理覆盖度校验（P1-5）。
 *
 * 要钉住的事：
 * 1. 库里每一张带 owner_id 列的表，都必须登记在 user.repo 的 OWNER_TABLES 里；
 * 2. OWNER_TABLES 里的表必须真实存在 —— 少一张，删号就会在 DELETE 时抛错；
 * 3. purgeOwnerData 真的会把 ai_chats / ai_usage / ai_budget（曾经漏掉的三张）清干净；
 * 4. 别的账号的行不受影响。
 *
 * 为什么需要它：不建外键（0001 的约定）意味着「删干净」只靠一张手写清单，
 * 新增按账号维度的表极易漏登记（auth_watch_tokens、ai_chats、ai_usage、ai_budget 都漏过）。
 * 这套断言把它变成「加表时 CI 就会红」，而不是「某天删号才发现有残留」。
 *
 * 用法：node scripts/verify-owner-tables.mjs（先 pnpm build-server；需要可连的 MySQL）
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OWNER_TABLES, purgeOwnerData } = require('../dist/server/db/repositories/user.repo.js');
const { runMigrations } = require('../dist/server/db/migrate.js');
const { execute, query, closePool } = require('../dist/server/db/pool.js');

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}${extra ? ' -> ' + extra : ''}`);
  }
}

const OWNER = `verify-owner-${Date.now()}`;
const OTHER = `${OWNER}-keep`;
const CHAT_ID = `chat-${Date.now()}`;

/** 曾经漏登记的三张表：必须真的被清掉，而不只是清单里多了个名字 */
const PREVIOUSLY_MISSING = ['ai_chats', 'ai_usage', 'ai_budget'];

async function countOwnerRows(table, ownerId) {
  const rows = await query(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_id = ?`, [ownerId]);
  return Number(rows[0]?.n) || 0;
}

async function seed(ownerId) {
  const now = new Date();
  await execute(
    `INSERT INTO ai_chats (id, owner_id, connection_id, title, model_id, message_count, preview, created_at, updated_at)
     VALUES (?, ?, '', 'verify', 'auto', 1, 'p', ?, ?)`,
    [CHAT_ID, ownerId, now, now],
  );
  await execute(
    `INSERT INTO ai_usage (owner_id, chat_id, connection_id, model_id, model_label, auto_routed,
        prompt_tokens, completion_tokens, total_tokens, cost_usd, ok, created_at)
     VALUES (?, ?, '', 'm', 'm', 0, 1, 1, 2, 0, 1, ?)`,
    [ownerId, CHAT_ID, now],
  );
  await execute(
    `INSERT INTO ai_budget (owner_id, chat_token_limit, daily_token_limit, daily_cost_limit, updated_at)
     VALUES (?, 1, 2, 3, ?)`,
    [ownerId, now],
  );
}

async function cleanup() {
  for (const table of OWNER_TABLES) {
    try {
      await execute(`DELETE FROM ${table} WHERE owner_id IN (?, ?)`, [OWNER, OTHER]);
    } catch {
      /* 表不存在或已清理：清理失败不能盖掉断言结论 */
    }
  }
}

try {
  await runMigrations();

  // ================= 一、清单与真实 schema 对账 =================
  const rows = await query(
    `SELECT TABLE_NAME AS t FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'owner_id'`,
  );
  const dbTables = rows.map((r) => String(r.t));
  const listed = new Set(OWNER_TABLES);

  const unregistered = dbTables.filter((t) => !listed.has(t));
  check(
    '所有带 owner_id 的表都已登记在 OWNER_TABLES',
    unregistered.length === 0,
    `漏登记: ${unregistered.join(', ')}`,
  );

  const missingInDb = OWNER_TABLES.filter((t) => !dbTables.includes(t));
  check(
    'OWNER_TABLES 里的表都真实存在（否则删号会在 DELETE 时抛错）',
    missingInDb.length === 0,
    `库里没有: ${missingInDb.join(', ')}`,
  );

  check(
    '曾经漏掉的三张表已在清单里',
    PREVIOUSLY_MISSING.every((t) => listed.has(t)),
    PREVIOUSLY_MISSING.filter((t) => !listed.has(t)).join(', '),
  );

  // ================= 二、真的能清干净 =================
  await seed(OWNER);
  await seed(OTHER);

  for (const table of PREVIOUSLY_MISSING) {
    check(`清空前 ${table} 有测试行`, (await countOwnerRows(table, OWNER)) === 1);
  }

  await purgeOwnerData(OWNER);

  for (const table of PREVIOUSLY_MISSING) {
    check(`purgeOwnerData 清掉 ${table}`, (await countOwnerRows(table, OWNER)) === 0,
      `剩余 ${await countOwnerRows(table, OWNER)} 行`);
  }

  for (const table of PREVIOUSLY_MISSING) {
    check(`不误伤其他账号的 ${table}`, (await countOwnerRows(table, OTHER)) === 1);
  }
} catch (e) {
  check('脚本执行', false, String(e?.message || e));
} finally {
  await cleanup().catch(() => {});
  await closePool().catch(() => {});
}

console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
