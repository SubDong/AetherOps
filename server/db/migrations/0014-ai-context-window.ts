/**
 * 0014 —— 每个模型配置自己的上下文窗口。
 *
 * 为什么需要这一列：
 * agent-core 的上下文预算是构造引擎时固定的，不传就一律按 100000 算。结果是
 * 200k 的模型只用一半窗口，32k 的模型必须等 API 报 context_length_exceeded
 * 再压缩重试 —— 预算这件事本来就不该是一个常数。
 *
 * 语义照抄 cost_tier：NULL = 自动（按定价目录里的 context_length 推断，
 * 查不到则用保守默认值），非 NULL = 用户手填（不再被自动覆盖）。
 * 单独一列而不是塞进 sys_config：窗口是「这个模型」的属性，不是全局开关。
 *
 * 两条语句各司其职：
 * - MySQL 侧沿用 0002/0008 的 information_schema 探测 + PREPARE 写法。迁移只在整个
 *   文件成功后才登记，所以「ALTER 成功但登记失败」下次启动会重跑这个版本 ——
 *   裸 ALTER 会在那一刻撞 ER_DUP_FIELDNAME 把启动卡死，探针让它可重入。
 * - SQLite 没有 information_schema，也翻译不了动态 DDL，所以走 sqliteSql 里的裸
 *   ALTER。那边不需要探针：DDL 在事务里，失败即回滚，不存在半成品 schema。
 * 不加 AFTER：列留在表尾，与已经应用过这条迁移的库保持一致，避免同一版本在
 * 不同环境里列序不同。
 */

export const AI_CONTEXT_WINDOW_SQL = `
-- ------------------------------------------------------------
-- ai_config：每个模型配置自己的上下文窗口（token）
-- NULL = 自动（按定价目录的 context_length 推断，查不到用保守默认值）
-- ------------------------------------------------------------
SET @ddl = IF((SELECT COUNT(*) FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_config' AND COLUMN_NAME = 'context_window') = 0,
  'ALTER TABLE ai_config ADD COLUMN context_window INT NULL COMMENT ''上下文窗口（token）；NULL=按定价目录推断''',
  'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
`;

/** SQLite 版：没有信息模式，也没有 COMMENT；列可空，NULL 即自动 */
export const AI_CONTEXT_WINDOW_SQLITE_SQL = `
ALTER TABLE ai_config ADD COLUMN context_window INTEGER NULL;
`;
