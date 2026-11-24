// Writes code files for the Cloudflare MCP `execute` tool (API deploy without wrangler login).
//   node scripts/mk-deploy.mjs schema | deploy | sql "SQL..." [more SQL] | devvars
// Files land in /tmp/wn-deploy/ and are passed to the tool as "$file:/tmp/wn-deploy/<name>.js".
// deploy: sign-in is Cloudflare Access; the ACCESS_* values in wrangler.toml [vars] go to the Worker as plain-text variables.
// devvars: writes .dev.vars for `wrangler dev` with a throwaway Access signing key (localhost only; see test/access-dev.mjs).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const DB = readFileSync(root + 'wrangler.toml', 'utf8').match(/database_id = "([0-9a-f-]{36})"/)[1];
// Smart Placement, from wrangler.toml's [placement]: the API upload must send it too, or a deploy puts the Worker back on Default.
const PLACEMENT = (readFileSync(root + 'wrangler.toml', 'utf8').match(/^\[placement\]\r?\nmode = "([a-z]+)"/m) || [])[1];
const NAME = 'weekly-notes';
const dir = '/tmp/wn-deploy'; mkdirSync(dir, { recursive: true, mode: 0o700 });
const q = (sql) => `cloudflare.request({ method: 'POST', path: \`/accounts/\${accountId}/d1/database/${DB}/query\`, body: { sql: ${JSON.stringify(sql)} } })`;
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'schema') {
  writeFileSync(`${dir}/schema.js`, `async () => { const r = await ${q(readFileSync(root + 'schema.sql', 'utf8'))};
  const t = await ${q("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY name")};
  return { ok: r.success, objects: t.result[0].results.map((x) => x.name) }; }`);
} else if (cmd === 'deploy') {
  if (!PLACEMENT) throw new Error('wrangler.toml is missing [placement] mode');
  const script = readFileSync(root + 'dist/worker.js', 'utf8');
  const toml = readFileSync(root + 'wrangler.toml', 'utf8'); // the R2 bucket, the email binding and the cron are read from it, so the two stay in step
  const crons = [...toml.matchAll(/crons = \[([^\]]*)\]/g)].flatMap((m) => JSON.parse(`[${m[1]}]`)).map((cron) => ({ cron }));
  // The ACCESS_* variables come from [vars] in wrangler.toml (an environment variable of the same name overrides one).
  const tomlVars = Object.fromEntries([...(readFileSync(root + 'wrangler.toml', 'utf8').split(/^\[vars\]$/m)[1] || '').split(/^\[/m)[0].matchAll(/^([A-Z_]+)\s*=\s*"([^"]*)"/gm)].map((m) => [m[1], m[2]]));
  const vars = ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ACCESS_MCP_AUD', 'ACCESS_EMAILS', 'ACCESS_SERVICE_TOKENS', 'MAIL_FROM', 'APP_URL'].map((k) => [k, process.env[k] || tomlVars[k]]).filter(([, v]) => v).map(([name, text]) => ({ type: 'plain_text', name, text }));
  for (const k of ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ACCESS_EMAILS']) if (!vars.some((v) => v.name === k)) throw new Error(`missing ${k} in wrangler.toml [vars]`);
  console.log('access:', vars.map((v) => `${v.name}=${v.text.slice(0, 24)}`).join(' '));
  const metadata = { main_module: 'worker.js', placement: { mode: PLACEMENT }, compatibility_date: '2026-05-01', bindings: [{ type: 'd1', name: 'DB', id: DB }, { type: 'ai', name: 'AI' }, { type: 'r2_bucket', name: 'BACKUPS', bucket_name: toml.match(/bucket_name = "([^"]+)"/)[1] }, { type: 'send_email', name: 'EMAIL', allowed_destination_addresses: JSON.parse(toml.match(/allowed_destination_addresses = (\[[^\]]*\])/)[1]) }, ...vars], keep_bindings: vars.length ? ['secret_text'] : ['secret_text', 'plain_text'], observability: { enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: false } } };
  writeFileSync(`${dir}/deploy.js`, `async () => {
const script = ${JSON.stringify(script)};
const metadata = ${JSON.stringify(metadata)};
const b = "----WN" + Date.now();
const body = ["--"+b, 'Content-Disposition: form-data; name="metadata"', "Content-Type: application/json", "", JSON.stringify(metadata), "--"+b, 'Content-Disposition: form-data; name="worker.js"; filename="worker.js"', "Content-Type: application/javascript+module", "", script, "--"+b+"--", ""].join("\\r\\n");
const up = await cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/${NAME}\`, body, contentType: "multipart/form-data; boundary=" + b, rawBody: true });
const sub = await cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/workers/scripts/${NAME}/subdomain\`, body: { enabled: true, previews_enabled: false } });
const cron = await cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/${NAME}/schedules\`, body: ${JSON.stringify(crons)} });
return { uploaded: up.success, etag: up.result && up.result.etag, subdomain: sub.result, schedules: cron.result };
}`);
} else if (cmd === 'sql') {
  writeFileSync(`${dir}/sql.js`, `async () => { const o = []; for (const sql of ${JSON.stringify(rest)}) { const r = await cloudflare.request({ method: 'POST', path: \`/accounts/\${accountId}/d1/database/${DB}/query\`, body: { sql } }); o.push({ sql: sql.slice(0, 80), rows: r.result[0].results.slice(0, 20), changes: r.result[0].meta.changes, written: r.result[0].meta.rows_written }); } return o; }`);
} else if (cmd === 'devvars') {
  const { makeKeys, DEV, DEV_KEY_FILE } = await import('../test/access-dev.mjs');
  const k = await makeKeys();
  writeFileSync(DEV_KEY_FILE, JSON.stringify({ kid: k.kid, privateJwk: k.privateJwk }), { mode: 0o600 });
  writeFileSync(root + '.dev.vars', [`ACCESS_TEAM_DOMAIN="${DEV.team}"`, `ACCESS_AUD="${DEV.aud}"`, `ACCESS_MCP_AUD="${DEV.mcpAud}"`, `ACCESS_EMAILS="${DEV.email}"`, `ACCESS_SERVICE_TOKENS="${DEV.service}"`, `ACCESS_DEV_CERTS='${JSON.stringify(k.jwks)}'`, ''].join('\n'), { mode: 0o600 });
} else throw new Error('usage');
console.log('wrote', cmd);
