// Read-only source comparison. No provider, database or credentials required.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const base = process.argv[2] ?? 'b3dedd65';
if (!/^[a-f0-9]{7,40}$/i.test(base)) throw new Error('Supply a local Git commit SHA.');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const files = git('ls-files', 'src/prompts').trim().split(/\r?\n/);
const chars = (obj) =>
  ['systemPrompt', 'userPrompt'].reduce((sum, key) => sum + (obj[key]?.length ?? 0), 0);
const rows = [];
for (const path of files) {
  const name = path.slice('src/prompts/'.length);
  if (!name.endsWith('.json')) {
    rows.push({ name, scope: 'reference' });
    continue;
  }
  const current = JSON.parse(readFileSync(path, 'utf8'));
  const styles = name === 'imageStyles.json';
  if (!styles && !chars(current)) {
    rows.push({ name, scope: 'data or schema' });
    continue;
  }
  const measure = (obj) =>
    styles
      ? Math.round(
          Object.values(obj).reduce((sum, style) => sum + chars(style), 0) /
            Object.keys(obj).length,
        )
      : chars(obj);
  const old = measure(JSON.parse(git('show', base + ':' + path)));
  const now = measure(current);
  rows.push({
    name,
    scope: styles ? 'mean per style' : 'template',
    old,
    now,
    change: old ? Math.round(((now - old) * 100) / old) + '%' : 'added',
  });
}
console.log(
  files.length,
  'tracked prompt files. Literal system/user text lengths in UTF-16 units, before interpolation. Excludes inline code, schemas, media, dynamic fields and usage.',
);
console.table(rows);
