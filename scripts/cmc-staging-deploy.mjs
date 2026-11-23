#!/usr/bin/env node
// Direct STAGING deployment of the CMC integration from the PR branch (owner decision 2026-11-22: no merge to main, so no
// production workflow runs). Every step targets pulseworker-v2-staging and its D1 only; anything else stops the script.
//
//   CLOUDFLARE_API_TOKEN=<staging-capable token> node scripts/cmc-staging-deploy.mjs [--dry-run]
//
// Steps (each fails closed):
//   1. wrangler.staging.toml must pass scripts/staging-migrations.mjs assertStagingConfig (staging Worker + staging D1 only,
//      no production identifier) and must declare both CMC rate-limit bindings.
//   2. Token check (wrangler whoami).
//   3. Migrations: the reviewed staging runner (applyMigrations: d1 info must report the staging id; additive SQL only; plan
//      includes 0034), then the cmc_* schema is read back.
//   4. The Worker secret CMC_API_KEY must already exist on the STAGING Worker (wrangler secret list). This script never handles
//      the key value: the owner sets it with `wrangler secret put CMC_API_KEY -c wrangler.staging.toml`.
//   5. wrangler deploy -c wrangler.staging.toml (a refusal of the [[ratelimits]] bindings stops here and is reported).
//   6. The five /api/cmc/* routes are probed once.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertStagingConfig, applyMigrations, STAGING, PRODUCTION } from './staging-migrations.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);   // the reviewed migration runner resolves .ai/migrations and the config relative to the working directory
const CONFIG = 'wrangler.staging.toml';
const STAGING_URL = 'https://pulseworker-v2-staging.quiquandon.workers.dev';
const dry = process.argv.includes('--dry-run');
const withoutSecret = process.argv.includes('--without-secret');   // deploy anyway; CMC then reports "no CMC_API_KEY secret" (disabled)
const log = (...a) => console.log('[cmc-staging-deploy]', ...a);
const wrangler = (args, opts = {}) => {
  if (args.some((x) => String(x).includes(PRODUCTION.database_id) || x === PRODUCTION.worker || x === PRODUCTION.database_name)) throw new Error('refused: production identifier in a wrangler command');
  const full = [...args];
  if (!full.includes('-c')) full.push('-c', CONFIG);
  return execFileSync('npx', ['--yes', 'wrangler@4', ...full], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
};

const toml = readFileSync(join(ROOT, CONFIG), 'utf8');
assertStagingConfig(toml);
for (const b of ['CMC_RATE_LIMITER', 'CMC_GLOBAL_RATE_LIMITER']) if (!new RegExp(`^name = "${b}"`, 'm').test(toml)) throw new Error(`staging config lacks the ${b} binding`);
if (/CMC_ALLOW_NO_RATE_LIMITER/.test(toml)) throw new Error('staging config must not disable the rate limiter');
log('1/6 staging config OK:', STAGING.worker, STAGING.database_id);
const sha = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
log('commit', sha);
if (dry) { log('dry run: stopping before any Cloudflare call'); process.exit(0); }

if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error('CLOUDFLARE_API_TOKEN not set');
{ // account-scoped tokens (cfat_) are verified on the account endpoint; wrangler whoami needs user scope
  const acct = (toml.match(/^account_id = "([0-9a-f]+)"/m) || [])[1];
  const v = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/tokens/verify`, { headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } }).then((r) => r.json());
  if (!v.success || !v.result || v.result.status !== 'active') throw new Error('token check failed: ' + JSON.stringify(v.errors || v).slice(0, 200));
  log('2/6 token active for account', acct);
}

log('3/6 applying the staging migration plan (additive only)');
applyMigrations({ config: CONFIG });
const schema = wrangler(['d1', 'execute', STAGING.database_name, '--remote', '--json', '--command', "SELECT name FROM sqlite_master WHERE name LIKE '%cmc%' ORDER BY name"]);
const names = JSON.parse(schema)[0].results.map((r) => r.name);
log('   cmc schema on staging D1:', names.join(', '));
for (const t of ['cmc_credit_budget', 'cmc_snapshots', 'cmc_usage_daily']) if (!names.includes(t)) throw new Error(`table ${t} missing after migration`);

const secrets = wrangler(['secret', 'list']);
if (!/"CMC_API_KEY"/.test(secrets) && withoutSecret) log('4/6 CMC_API_KEY NOT set on the staging Worker: deploying anyway (--without-secret); CMC routes will report disabled');
else if (!/"CMC_API_KEY"/.test(secrets)) throw new Error('CMC_API_KEY is not set on the staging Worker. Owner: `npx wrangler secret put CMC_API_KEY -c wrangler.staging.toml`, then re-run.');
if (/"CMC_API_KEY"/.test(secrets)) log('4/6 CMC_API_KEY present on the staging Worker (value never read)');

log('5/6 deploying', STAGING.worker);
try { log(wrangler(['deploy', '--var', `GIT_COMMIT_SHA:${sha}`]).split('\n').filter((l) => /Uploaded|Deployed|Version|ratelimit|CMC_/i.test(l)).join('\n')); }
catch (e) { throw new Error('deploy refused (if the [[ratelimits]] bindings are the cause, the plan does not offer them: stop and report): ' + String(e.stderr || e.message).slice(0, 600)); }

log('6/6 probing the deployed routes');
for (const p of ['/api/cmc/status', '/api/cmc/market', '/api/cmc/history?range=24H', '/api/cmc/assets', `/api/cmc/context?ts=${Date.now()}`]) {
  const r = await fetch(STAGING_URL + p);
  const j = await r.json().catch(() => null);
  log(`   ${p} -> ${r.status} ok=${j && j.ok} ${j && j.health ? 'health=' + j.health : ''}`);
}
