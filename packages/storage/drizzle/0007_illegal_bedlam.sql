-- 迁移记账表（D-54）。
--
-- ── 为什么必须 IF NOT EXISTS ──
-- 这张表由 `applyMigrations` 在**执行任何迁移之前**自己创建
-- （否则无法判断该跑哪些迁移 —— 先有鸡还是先有蛋）。
-- 所以轮到这条迁移时，表必然已经存在。
--
-- 不写 IF NOT EXISTS 的话：首次引入记账机制时，这条迁移会被当成
-- "未应用"去执行，立刻撞 `relation already exists`。虽然
-- `applyMigrations` 的 already-exists 兜底能救它，但那样每次启动
-- 都要为"预期内的失败"付一次代价，且日志里看不出这是正常的。
-- 显式幂等更诚实：这条迁移的正确语义就是"确保表存在"。
CREATE TABLE IF NOT EXISTS "schema_migrations" (
	"name" text PRIMARY KEY NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
