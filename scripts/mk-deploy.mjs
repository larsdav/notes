// Writes code files for the Cloudflare MCP `execute` tool (API deploy without wrangler login).
//   node scripts/mk-deploy.mjs schema | deploy | sql "SQL..." [more SQL] | devvars
// Files land in /tmp/wn-deploy/ and are passed to the tool as "$file:/tmp/wn-deploy/<name>.js".
// deploy: sign-in is Cloudflare Access. If ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_EMAILS (and optionally
// ACCESS_SERVICE_TOKENS) are set in the environment they are written to the Worker as plain-text variables; if not,
// the values already on the Worker (set in the dashboard or by an earlier deploy) are kept.
// devvars: writes .dev.vars for `wrangler dev` with a throwaway Access signing key (localhost only; see test/access-dev.mjs).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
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
  const vars = ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ACCESS_EMAILS', 'ACCESS_SERVICE_TOKENS'].filter((k) => process.env[k]).map((k) => ({ type: 'plain_text', name: k, text: process.env[k] }));
  if (vars.length && !['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ACCESS_EMAILS'].every((k) => process.env[k])) throw new Error('set all of ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_EMAILS, or none (to keep the values on the Worker)');
  if (!vars.length) console.log('note: no ACCESS_* values in the environment; the Worker keeps the ones it has');
  // Without ACCESS_* here, keep_bindings keeps the plain-text variables already on the Worker (e.g. set in the dashboard).
  const metadata = { main_module: 'worker.js', compatibility_date: '2026-05-01', bindings: [{ type: 'd1', name: 'DB', id: DB }, { type: 'ai', name: 'AI' }, ...vars], keep_bindings: vars.length ? ['secret_text'] : ['secret_text', 'plain_text'], observability: { enabled: false } };
  writeFileSync(`${dir}/deploy.js`, `async () => {
const script = ${JSON.stringify(script)};
const metadata = ${JSON.stringify(metadata)};
const b = "----WN" + Date.now();
const body = ["--"+b, 'Content-Disposition: form-data; name="metadata"', "Content-Type: application/json", "", JSON.stringify(metadata), "--"+b, 'Content-Disposition: form-data; name="worker.js"; filename="worker.js"', "Content-Type: application/javascript+module", "", script, "--"+b+"--", ""].join("\\r\\n");
const up = await cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/${NAME}\`, body, contentType: "multipart/form-data; boundary=" + b, rawBody: true });
const sub = await cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/workers/scripts/${NAME}/subdomain\`, body: { enabled: true, previews_enabled: false } });
return { uploaded: up.success, etag: up.result && up.result.etag, subdomain: sub.result };
}`);
} else if (cmd === 'sql') {
  writeFileSync(`${dir}/sql.js`, `async () => { const o = []; for (const sql of ${JSON.stringify(rest)}) { const r = await cloudflare.request({ method: 'POST', path: \`/accounts/\${accountId}/d1/database/${DB}/query\`, body: { sql } }); o.push({ sql: sql.slice(0, 80), rows: r.result[0].results.slice(0, 20), changes: r.result[0].meta.changes, written: r.result[0].meta.rows_written }); } return o; }`);
} else if (cmd === 'devvars') {
  const { makeKeys, DEV, DEV_KEY_FILE } = await import('../test/access-dev.mjs');
  const k = await makeKeys();
  writeFileSync(DEV_KEY_FILE, JSON.stringify({ kid: k.kid, privateJwk: k.privateJwk }), { mode: 0o600 });
  writeFileSync(root + '.dev.vars', [`ACCESS_TEAM_DOMAIN="${DEV.team}"`, `ACCESS_AUD="${DEV.aud}"`, `ACCESS_EMAILS="${DEV.email}"`, `ACCESS_SERVICE_TOKENS="${DEV.service}"`, `ACCESS_DEV_CERTS='${JSON.stringify(k.jwks)}'`, ''].join('\n'), { mode: 0o600 });
} else throw new Error('usage');
console.log('wrote', cmd);
