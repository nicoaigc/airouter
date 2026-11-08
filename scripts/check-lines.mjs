import { readdirSync, readFileSync, statSync } from 'node:fs';

const MAX = 800; // NFR-12
const roots = ['packages', 'apps'];
const failures = [];
let count = 0;

function walk(dir) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const e of entries) {
    const p = `${dir}/${e}`;
    if (statSync(p).isDirectory()) {
      if (e === 'node_modules' || e === 'dist') continue;
      walk(p);
    } else if (e.endsWith('.ts') || e.endsWith('.vue')) {
      count += 1;
      const n = readFileSync(p, 'utf8').split('\n').length;
      if (n > MAX) failures.push(`${p}: ${n} 行 > ${MAX}`);
    }
  }
}
for (const r of roots) walk(new URL(`../${r}/`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (failures.length) {
  console.error('[check:lines] FAILED');
  for (const f of failures) console.error('  -', f);
  process.exit(1);
}
console.log(`[check:lines] OK: ${count} 个源文件均 ≤ ${MAX} 行`);
