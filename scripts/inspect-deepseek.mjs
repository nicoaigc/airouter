import { PGlite } from '@electric-sql/pglite';
const db = new PGlite('D:/workspace/serve/aiRouter/data/pglite');
const cols = await db.query("select table_name, column_name from information_schema.columns where table_schema='public' and table_name in ('accounts','alias_bindings','model_aliases') order by table_name, ordinal_position");
console.log(cols.rows.map(r=>`${r.table_name}.${r.column_name}`).join('\n'));
const rows = await db.query(`
  select a.name, a.provider_type, a.base_url, b.alias, b.real_model, b.status
  from alias_bindings b join accounts a on a.id = b.account_id
  where b.alias ilike '%deepseek%' or a.name ilike '%deepseek%' or b.real_model ilike '%deepseek%'
`).catch(e => ({ rows: [{err: e.message}] }));
console.log(JSON.stringify(rows.rows, null, 2));
