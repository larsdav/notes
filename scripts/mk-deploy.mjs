// Writes code files for the Cloudflare MCP `execute` tool (API deploy without wrangler login).
//   node scripts/mk-deploy.mjs schema | deploy | secret | sql "SQL..." [more SQL] | devvars | hash
// Files land in /tmp/wn-deploy/ and are passed to the tool as "$file:/tmp/wn-deploy/<name>.js".
// secret.secret.js holds only a salted PBKDF2 hash of NOTES_PASSWORD_DAVID (v2:<iterations>:<salt>:<hash>), mode 0600;
// shred it after use. `hash` prints the same value for `| npx wrangler secret put PASSWORD_HASH --name weekly-notes`.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
// 30,000 rounds keeps a sign-in near 3 ms of CPU (Workers Free allows 10 ms); the Worker accepts up to 100,000.
const ITERATIONS = 30000;
export const hashed = (pw) => { const salt = randomBytes(16); return `v2:${ITERATIONS}:${salt.toString('hex')}:${pbkdf2Sync(pw, salt, ITERATIONS, 32, 'sha256').toString('hex')}`; };
const root = new URL('..', import.meta.url).pathname;
const DB = readFileSync(root + 'wrangler.toml', 'utf8').match(/database_id = "([0-9a-f-]{36})"/)[1];
const NAME = 'weekly-notes';
const dir = '/tmp/wn-deploy'; mkdirSync(dir, { recursive: true, mode: 0o700 });
const q = (sql) => `cloudflare.request({ method: 'POST', path: \`/accounts/\${accountId}/d1/database/${DB}/query\`, body: { sql: ${JSON.stringify(sql)} } })`;
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'schema') {
  writeFileSync(`${dir}/schema.js`, `async () => { const r = await ${q(readFileSync(root + 'schema.sql', 'utf8'))};
  const t = await ${q("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY name")};
  return { ok: r.success, objects: t.result[0].results.map((x) => x.name) }; }`);
} else if (cmd === 'deploy') {
  const script = readFileSync(root + 'dist/worker.js', 'utf8');
  const metadata = { main_module: 'worker.js', compatibility_date: '2026-05-01', bindings: [{ type: 'd1', name: 'DB', id: DB }, { type: 'ai', name: 'AI' }], keep_bindings: ['secret_text'], observability: { enabled: false } };
  writeFileSync(`${dir}/deploy.js`, `async () => {
const script = ${JSON.stringify(script)};
const metadata = ${JSON.stringify(metadata)};
const b = "----WN" + Date.now();
const body = ["--"+b, 'Content-Disposition: form-data; name="metadata"', "Content-Type: application/json", "", JSON.stringify(metadata), "--"+b, 'Content-Disposition: form-data; name="worker.js"; filename="worker.js"', "Content-Type: application/javascript+module", "", script, "--"+b+"--", ""].join("\\r\\n");
const up = await cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/${NAME}\`, body, contentType: "multipart/form-data; boundary=" + b, rawBody: true });
const sub = await cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/workers/scripts/${NAME}/subdomain\`, body: { enabled: true, previews_enabled: false } });
return { uploaded: up.success, etag: up.result && up.result.etag, subdomain: sub.result };
}`);
} else if (cmd === 'secret') {
  const pw = process.env.NOTES_PASSWORD_DAVID;
  if (!pw) throw new Error('missing env NOTES_PASSWORD_DAVID');
  writeFileSync(`${dir}/secret.secret.js`, `async () => { const r = await cloudflare.request({ method: 'PUT', path: \`/accounts/\${accountId}/workers/scripts/${NAME}/secrets\`, body: { name: 'PASSWORD_HASH', type: 'secret_text', text: ${JSON.stringify(hashed(pw))} } }); return { name: r.result && r.result.name, ok: r.success }; }`, { mode: 0o600 });
} else if (cmd === 'sql') {
  writeFileSync(`${dir}/sql.js`, `async () => { const o = []; for (const sql of ${JSON.stringify(rest)}) { const r = await cloudflare.request({ method: 'POST', path: \`/accounts/\${accountId}/d1/database/${DB}/query\`, body: { sql } }); o.push({ sql: sql.slice(0, 80), rows: r.result[0].results.slice(0, 20), changes: r.result[0].meta.changes, written: r.result[0].meta.rows_written }); } return o; }`);
} else if (cmd === 'hash') {
  if (!process.env.NOTES_PASSWORD_DAVID) throw new Error('missing env NOTES_PASSWORD_DAVID');
  process.stdout.write(hashed(process.env.NOTES_PASSWORD_DAVID));
  process.exit(0);
} else if (cmd === 'devvars') {
  writeFileSync(root + '.dev.vars', `PASSWORD_HASH="${hashed(process.env.NOTES_PASSWORD_DAVID)}"\n`, { mode: 0o600 });
} else throw new Error('usage');
console.log('wrote', cmd);
