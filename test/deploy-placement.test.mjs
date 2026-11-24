// The API deploy (scripts/mk-deploy.mjs deploy) sends Smart Placement from wrangler.toml, like Workers Builds does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
test('wrangler.toml sets Smart Placement and the API deploy sends the same', () => {
  const toml = readFileSync(root + 'wrangler.toml', 'utf8');
  assert.equal((toml.match(/^\[placement\]\r?\nmode = "([a-z]+)"/m) || [])[1], 'smart');
  const mk = readFileSync(root + 'scripts/mk-deploy.mjs', 'utf8');
  assert.match(mk, /const metadata = \{ main_module: 'worker\.js', placement: \{ mode: PLACEMENT \}/); // without it, an API deploy resets placement
});
