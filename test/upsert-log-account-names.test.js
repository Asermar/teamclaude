import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvWithoutProxy } from '../test-helpers/env.js';

// upsertOAuthAccount saves a signed-in account and says so: "Detected Claude
// <tier> account", then "Added account" or "Updated account". The dashboard's
// Add account control (hooks.dashboardLogin) runs it inside the headless
// server, whose console is its journal and activity log, one entry per line.
// The name comes from the OAuth profile's email when none is given, so one
// carrying a newline would split the line into two entries, the second reading
// as one the daemon wrote. The same function backs `teamclaude import`, which
// is the cheap way to drive it here: the token endpoint and the profile are
// answered in the child (test-helpers/token-endpoint.js).

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const tokenEndpointPreload = new URL('../test-helpers/token-endpoint.js', import.meta.url).href;
const MARK = 'FORGED';

async function importFromProfile(t, configPath, email) {
  const creds = { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() + 3_600_000 };
  const child = spawn(process.execPath, ['--import', tokenEndpointPreload, cliPath, 'import', '--json', JSON.stringify(creds)], {
    env: childEnvWithoutProxy({
      TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
      TEAMCLAUDE_TEST_TOKEN_RESPONSE: JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 }),
      TEAMCLAUDE_TEST_PROFILE_RESPONSE: JSON.stringify({
        account: { uuid: 'uuid-F', email, has_claude_max: true },
        organization: { uuid: 'org-F', name: 'Org F' },
      }),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
    signal: t.signal,
  });
  child.on('error', () => {}); // the abort's kill; the close settles the run
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  const code = await new Promise(resolve => child.on('close', resolve));
  return { code, stdout, stderr };
}

/** @param {string} out @param {RegExp} expected */
function assertNotSplit(out, expected) {
  assert.match(out, expected);
  const split = out.split('\n').filter(l => l.trimStart().startsWith(MARK));
  assert.deepEqual(split, [], `a line split on the account name:\n${out}`);
}

test('the detected, added and updated lines of a sign-in do not split on an account name', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-upsert-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [] }));
  const email = `f@example.com\n${MARK} line`;

  const added = await importFromProfile(t, configPath, email);
  assert.equal(added.code, 0, `${added.stdout}\n${added.stderr}`);
  assertNotSplit(added.stdout, /Detected Claude Max account: /);
  assertNotSplit(added.stdout, /Added account "/);
  // The name is saved as the profile gave it: only the line is bounded.
  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(saved.accounts[0].name, email);

  const updated = await importFromProfile(t, configPath, email);
  assert.equal(updated.code, 0, `${updated.stdout}\n${updated.stderr}`);
  assertNotSplit(updated.stdout, /Updated account "/);
});
