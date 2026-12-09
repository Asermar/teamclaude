import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnServer } from '../test-helpers/spawn-server.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';
import { Warmer } from '../src/warmer.js';

// A headless daemon's console is its journal, one entry per line. An account
// name is free text from the config, so a name carrying a newline would split
// a console line into two entries, the second reading as one the daemon wrote.
// One representative path through the lines that name an account: the accounts
// startup drops, startup and its banner, a quota rejection on each account, the
// switch between them and the refusal when neither can serve.

const MARK = 'FORGED';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function startRejectingUpstream() {
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '3600',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'anthropic-ratelimit-unified-5h-utilization': '1.02',
      });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'quota' } }));
    });
  });
}

test('an account name carrying a newline does not split any daemon console line', async () => {
  const stub = startRejectingUpstream();
  const stubPort = await listen(stub);
  const server = await spawnServer({
    config: () => ({
      upstream: `http://127.0.0.1:${stubPort}`,
      upstreamProxy: false,
      accounts: [
        { name: `first\n${MARK} a`, type: 'apikey', apiKey: 'k1', priority: 0 },
        { name: `second\n${MARK} b`, type: 'apikey', apiKey: 'k2', priority: 1 },
        // Dropped at startup by resolveAccounts, each with its own line.
        { name: `third\n${MARK} c`, type: 'oauth' },
        { name: `fourth\n${MARK} d`, type: 'oauth', importFrom: '/nonexistent/teamclaude-test/credentials.json' },
      ],
    }),
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-test', max_tokens: 1, messages: [] }),
      signal: AbortSignal.timeout(20_000),
    });
    await res.text();
    assert.equal(res.status, 429);
    const out = server.output();
    // Control: the path did log the account-naming lines this is about.
    for (const expected of ['No token for', 'Failed to import', 'Starting on account', 'Quota rejection (429)', 'Switched to account']) {
      assert.ok(out.includes(expected), `expected a "${expected}" line:\n${out}`);
    }
    const split = out.split('\n').filter(l => l.trimStart().startsWith(MARK));
    assert.deepEqual(split, [], `lines split by an account name:\n${out}`);
  } finally {
    await server.stop();
    stub.close();
  }
});

// The lines the walk above does not reach, each by the shortest path to it: the
// 403 refusal in both of its forms, a session pin released by a weekly rollover,
// and a session pinned by hand. They are asserted in-process, on what the line
// was handed, so a name that splits it is caught even if nothing prints it.

/** Run `fn` with console.log and console.error captured; returns what they got.
 * @param {() => Promise<void> | void} fn */
async function captured(fn) {
  const lines = [];
  const original = { log: console.log, error: console.error };
  console.log = (...args) => lines.push(args.map(String).join(' '));
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try { await fn(); } finally { console.log = original.log; console.error = original.error; }
  return lines;
}

/** @param {string[]} lines @param {string} expected */
function assertNotSplit(lines, expected) {
  const out = lines.join('\n');
  assert.ok(out.includes(expected), `expected a "${expected}" line:\n${out}`);
  const split = out.split('\n').filter(l => l.trimStart().startsWith(MARK));
  assert.deepEqual(split, [], `lines split by an account name:\n${out}`);
}

const HOUR = 3600_000;
const oauthNamed = (name, token) => ({ name, type: 'oauth', accessToken: token, refreshToken: 'r', expiresAt: Date.now() + HOUR });

for (const [form, error, expected] of [
  ['a refused credential', { type: 'permission_error', message: 'Request not allowed' }, 'upstream refused the account credential'],
  ['an identity-verification hold', {
    type: 'permission_error',
    message: "Your account can't receive replies from Claude right now.",
    details: { error_code: 'verification_required', remediation_url: 'https://portal.anthropic.com/verify', capability: 'avocado' },
  }, 'upstream requires identity verification'],
]) {
  test(`the 403 line for ${form} does not split on an account name`, async () => {
    setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {}));
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error, request_id: 'req_test' }));
    });
    const upstreamPort = await listen(upstream);
    const am = new AccountManager([oauthNamed(`first\n${MARK} a`, 'ta')], 0.98, {
      refreshFn: async () => { throw new Error('must not refresh on a 403'); },
    });
    const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
    const proxyPort = await listen(proxy);
    try {
      const lines = await captured(async () => {
        const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
          body: JSON.stringify({ model: 'x', messages: [] }),
        });
        await res.text();
      });
      assertNotSplit(lines, expected);
    } finally {
      proxy.close();
      upstream.close();
      resetUpstreamProxy();
    }
  });
}

test('the session-pin release on a weekly rollover does not split on an account name', async () => {
  const am = new AccountManager([oauthNamed(`first\n${MARK} a`, 'ta'), oauthNamed(`second\n${MARK} b`, 'tb')], 0.98, {
    expiryRouting: { enabled: true, preempt: true }, distributeSessions: true,
  });
  for (const a of am.accounts) {
    a.quota.unified7d = 0.4;
    a.quota.unified7dReset = Date.now() + 10 * HOUR;
    a.probing = false;
  }
  const serve = () => {
    am.beginSession('s1');
    const account = am.getActiveAccount(null, 'claude-opus-5', null, 's1');
    if (account) am.recordSession('s1', account.index, 'claude-opus-5');
    am.endSession('s1');
    return account;
  };
  const first = serve();
  am.accounts[first.index].quota.unified7dReset += 7 * 24 * HOUR;
  const lines = await captured(() => { serve(); });
  assertNotSplit(lines, 'its weekly window rolled over');
});

test('a session pinned by hand does not split its line on an account name', async () => {
  const name = `second\n${MARK} b`;
  const am = new AccountManager([
    { name: 'first', type: 'apikey', apiKey: 'k1' },
    { name, type: 'apikey', apiKey: 'k2' },
  ], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'http://127.0.0.1:9' });
  const port = await listen(proxy);
  try {
    const lines = await captured(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/teamclaude/session-pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
        body: JSON.stringify({ sessionId: '3f2a1b9c-0000-4000-8000-000000000001', account: name }),
      });
      assert.equal(res.status, 200, await res.text());
    });
    assertNotSplit(lines, 'pinned to account');
  } finally {
    proxy.close();
  }
});

// The same line also prints why the pinned account is not eligible, and one
// reason, being outranked, names ANOTHER account: the one that preempts it.
test('a session pinned by hand to an outranked account does not split on the outranking name', async () => {
  const am = new AccountManager([
    { name: `first\n${MARK} a`, type: 'apikey', apiKey: 'k1', priority: 0 },
    { name: 'second', type: 'apikey', apiKey: 'k2', priority: 1 },
  ], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'http://127.0.0.1:9' });
  const port = await listen(proxy);
  try {
    const lines = await captured(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/teamclaude/session-pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
        body: JSON.stringify({ sessionId: '3f2a1b9c-0000-4000-8000-000000000001', account: 'second' }),
      });
      assert.equal(res.status, 200, await res.text());
    });
    assertNotSplit(lines, 'outranked by higher-priority account');
  } finally {
    proxy.close();
  }
});

// The control endpoint leaves a line for each account change it makes; the
// cordon (#647) is the third, beside priority and enable/disable.
for (const [path, body, expected] of [
  ['/teamclaude/account-cordon', { cordoned: true }, 'Cordoned account'],
  ['/teamclaude/disable', { disabled: true }, 'Disabled account'],
  ['/teamclaude/priority', { priority: 3 }, 'Set priority of'],
]) {
  test(`the control endpoint's "${expected}" line does not split on an account name`, async () => {
    const name = `first\n${MARK} a`;
    const am = new AccountManager([{ name, type: 'apikey', apiKey: 'k1' }, { name: 'second', type: 'apikey', apiKey: 'k2' }], 0.98);
    const hook = async (/** @type {string} */ account, /** @type {any} */ value) => ({ name: account, cordoned: value, disabled: value, priority: value?.priority });
    const hooks = { setAccountCordoned: hook, setAccountDisabled: hook, setAccountPriority: hook, reload: async () => 0 };
    const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'http://127.0.0.1:9' }, hooks);
    const port = await listen(proxy);
    try {
      const lines = await captured(async () => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
          body: JSON.stringify({ account: name, ...body }),
        });
        assert.equal(res.status, 200, await res.text());
      });
      assertNotSplit(lines, expected);
    } finally {
      proxy.close();
    }
  });
}

// v1.1.30 (#682) moves only the provider's cursor when the session-reset switch
// meets another provider's manual choice, with a line of its own.
test('the session-reset switch of a provider cursor does not split on an account name', async () => {
  const day = 24 * HOUR;
  const now = Date.now();
  const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't-' + name.length, refreshToken: 'r', expiresAt: now + HOUR, ...extra });
  const am = new AccountManager([
    oauth('claude-a1', { accountUuid: 'u1' }),
    oauth('claude-a2', { accountUuid: 'u2' }),
    oauth('codex-c1', { provider: 'codex', accountId: 'i1' }),
    oauth(`codex-c2\n${MARK} d`, { provider: 'codex', accountId: 'i2' }),
  ], 0.98);
  const [a1, a2, c1, c2] = am.accounts;
  Object.assign(a1.quota, { unified7d: 0.3, unified7dReset: now + 5 * day, unified5h: 0.1, unified5hReset: now + HOUR });
  Object.assign(a2.quota, { unified7d: 0.1, unified7dReset: now + 6 * day, unified5h: 0.1, unified5hReset: now + HOUR });
  Object.assign(c1.quota, { unified7d: 0.3, unified7dReset: now + 6 * day, unified5h: 0.1, unified5hReset: now + HOUR });
  Object.assign(c2.quota, { unified7d: 0.3, unified7dReset: now + 1 * day, unified5h: 0.1, unified5hReset: now + HOUR });
  const lines = await captured(() => {
    am._setCurrent(c1);
    am.getActiveAccount(null, 'gpt-5', null, null, 'codex');
    am.setCurrentAccount(a1.index);
    Object.assign(c2.quota, { unified5h: 0.5, unified5hReset: now - 1000 }); // its five-hour window rolls
    am.refreshExpiredQuotas();
  });
  assertNotSplit(lines, "its provider's traffic switches to it");
});

// v1.1.31 (#734) logs each delayed warm-up that ends unsent. The fixture is
// upstream's (test/warmer.test.js, delayedWarmups): the account resets within
// two minutes of the 07:30 slot and is delayed; stopping keep-warm drops it.
test('the dropped delayed warm-up line does not split on an account name', async () => {
  const name = `near\n${MARK} w`;
  const am = new AccountManager([{ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR }], 0.98);
  am.accounts[0].quota.unified5hReset = Date.parse('2030-09-01T07:31:00.001Z');
  let now = Date.parse('2030-09-01T07:29:00.000Z');
  const timers = [];
  const lines = [];
  const warmer = new Warmer(am, {
    intervalMs: 0, port: 3456, apiKey: 'tc-key', spawnFn: async () => 0,
    schedule: { mode: 'rolling', resetTime: '15:30', timezone: 'Europe/Moscow', anchorResetAt: '2030-09-01T12:30:00.000Z' },
    nowFn: () => now,
    setTimeoutFn: (fn, delay) => { const timer = { fn, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeoutFn: () => {},
    log: line => lines.push(line),
  });
  warmer.start();
  now = Date.parse('2030-09-01T07:30:00.001Z');
  await timers[0].fn();
  const deferred = timers.find(timer => timer.delay === 70_000);
  assert.ok(deferred, 'the warm-up is delayed');
  warmer.stop();
  now = Date.parse('2030-09-01T07:31:10.001Z');
  await deferred.fn();
  assertNotSplit(lines, 'Keep-warm dropped the delayed warm-up');
});

// v1.1.34 (#820) adds a pass retry to the in-stream failover: once its hops are
// spent, a refusal reported inside a 200 stream waits and goes around again.
// It runs only with `streamFailover.retries` above 0, which the default is not.
// The fixture is upstream's (test/stream-failure-failover.test.js, "retries a
// fleet of one"): one Codex account refuses the first pass and answers the
// second, so the retry line is reached with no hop line before it.
test('the in-stream retry line does not split on an account name', async (t) => {
  const prevHold = process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS;
  process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS = '3600000';
  t.after(() => {
    if (prevHold === undefined) delete process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS;
    else process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS = prevHold;
  });
  const failure = { code: 'server_is_overloaded', message: 'Selected model is at capacity.' };
  const frame = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
  const created = { type: 'response.created', sequence_number: 0, response: { id: 'r', object: 'response', status: 'in_progress', usage: null } };
  const refused = [created,
    { type: 'error', sequence_number: 1, error: failure },
    { type: 'response.failed', sequence_number: 2, response: { id: 'r', object: 'response', status: 'failed', error: failure, usage: null } }];
  const answered = [created,
    { type: 'response.output_text.delta', sequence_number: 1, delta: 'hi' },
    { type: 'response.completed', sequence_number: 2, response: { id: 'r', object: 'response', status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
  let attempts = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    attempts++;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.end((attempts < 2 ? refused : answered).map(frame).join(''));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const am = new AccountManager([{
    name: `codex:one\n${MARK} s`, type: 'oauth', provider: 'codex', accountId: 'acct-one',
    accessToken: 't-one', refreshToken: 'r', expiresAt: Date.now() + HOUR,
    upstream: `http://127.0.0.1:${upstreamPort}`,
  }], 0.98);
  const proxy = createProxyServer(am, { proxy: {}, streamFailover: { retries: 1, retryDelaySeconds: 0.02 } });
  const proxyPort = await listen(proxy);
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const lines = await captured(async () => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'session-id': 'sess-retry-line' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: [], stream: true }),
      signal: AbortSignal.timeout(20_000),
    });
    await res.text();
  });
  assert.equal(attempts, 2, 'the pass was retried on the same account');
  assertNotSplit(lines, 'with its hops spent');
});
