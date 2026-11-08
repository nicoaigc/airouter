import { defineConfig } from 'drizzle-kit';

// M0：schema 是唯一事实源，迁移由 drizzle-kit generate 产出，禁止手写 DDL 漂移。
export default defineConfig({
  schema: './packages/storage/src/schema.ts',
  out: './packages/storage/drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgresql://airouter:airouter@127.0.0.1:5433/airouter',
  },
  strict: true,
  verbose: false,
});
