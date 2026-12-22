// amgad-watch worker - the second pair of eyes.
//
// GitHub Actions can tell you the app is down. It cannot tell you GitHub itself
// is down, because then it is not running. This Worker runs on Cloudflare's cron
// and checks the app surfaces plus the age of the monitor's own heartbeat commit.
// Free plan, one cron trigger, no bindings, no card.
//
// GET /        -> live status JSON (works even when GitHub is unreachable)
// scheduled()  -> same checks on the cron, logged to Workers Logs, and opens a
//                 GitHub issue when GH_TOKEN is set as a Worker secret.

const GITHUB_REPO = 'hessuienamgad-beep/amgad-watch';
const HEARTBEAT_MAX_AGE_MIN = 45;

const WORKER_DOORS = [
  'https://amgad-gateway.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-2.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-3.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-4.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-5.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-6.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-9.amgadhussein-dev.workers.dev/',
  'https://amgad-gateway-10.amgadhussein-dev.workers.dev/',
];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function get(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'amgad-watch-worker/1.0', 'cache-control': 'no-cache' },
    });
    const body = await res.text();
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: '', error: err.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(err.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function check(name, url, assertion) {
  const started = Date.now();
  const res = await get(url);
  let problem = null;
  try {
    problem = assertion(res);
  } catch (err) {
    problem = `assertion threw: ${err.message}`;
  }
  return { name, url, ok: !problem, problem, status: res.status, ms: Date.now() - started };
}

async function runChecks() {
  const checks = await Promise.all([
    check('firebase-site', 'https://amgad66-43ba8.web.app/', (r) => {
      if (r.status !== 200) return `status ${r.status}`;
      if (!r.body.includes('Amgad Prime AI Plus')) return 'app shell marker "Amgad Prime AI Plus" missing';
      if (!r.body.includes('app.js')) return 'app bundle reference missing';
      return null;
    }),
    check('frontdoor-health', 'https://frontdoor-vercel.vercel.app/api/health', (r) => {
      if (r.status !== 200) return `status ${r.status}`;
      const j = JSON.parse(r.body);
      if (j.ok !== true) return 'ok is not true';
      if (j.service !== 'amgad-frontdoor') return `service is ${JSON.stringify(j.service)}`;
      if (!(typeof j.doors === 'number' && j.doors >= 8)) return `doors is ${JSON.stringify(j.doors)}`;
      return null;
    }),
    check('chat-service', 'https://amgad-voice.onrender.com/', (r) => {
      if (r.status !== 200) return `status ${r.status}`;
      const j = JSON.parse(r.body);
      if (j.ok !== true) return 'ok is not true';
      if (!(j.up_sec > 0)) return `up_sec is ${JSON.stringify(j.up_sec)}`;
      return null;
    }),
    check('worker-gateway', WORKER_DOORS[0], (r) => {
      if (r.status !== 200) return `status ${r.status}`;
      const j = JSON.parse(r.body);
      if (j.host !== 'cloudflare') return `host is ${JSON.stringify(j.host)}`;
      if (!(Math.abs(Date.now() - j.ts) < 600000)) return 'timestamp is stale';
      return null;
    }),
    check('monitor-heartbeat', `https://api.github.com/repos/${GITHUB_REPO}/commits?per_page=1`, (r) => {
      if (r.status !== 200) return `GitHub API status ${r.status}`;
      const commits = JSON.parse(r.body);
      const at = commits?.[0]?.commit?.committer?.date;
      if (!at) return 'no commit date returned';
      const ageMin = (Date.now() - Date.parse(at)) / 60000;
      if (ageMin > HEARTBEAT_MAX_AGE_MIN) return `last commit ${Math.round(ageMin)} min old (> ${HEARTBEAT_MAX_AGE_MIN}) - the GitHub monitor may be down`;
      return null;
    }),
  ]);
  const failed = checks.filter((c) => !c.ok);
  return { checked_at: new Date().toISOString(), ok: failed.length === 0, failed: failed.length, checks };
}

async function openIssue(env, result) {
  if (!env.GH_TOKEN) return { skipped: 'GH_TOKEN secret not set on the Worker' };
  const title = `[worker] ${result.name} failing`;
  const body = [
    `## Cloudflare Worker watchdog: \`${result.name}\``,
    '',
    `- **Surface:** ${result.url}`,
    `- **Checked at:** ${result.checked_at}`,
    `- **HTTP status:** ${result.status}`,
    `- **Failed assertion:** ${result.problem}`,
    '',
    'Reported by the Cloudflare Worker cron, which keeps watching when GitHub Actions cannot run.',
    '',
    `<!-- amgad-watch:worker=${result.name} -->`,
  ].join('\n');
  const headers = {
    authorization: `Bearer ${env.GH_TOKEN}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': 'amgad-watch-worker',
  };
  const existing = await fetch(
    `https://api.github.com/search/issues?q=${encodeURIComponent(`repo:${GITHUB_REPO} is:issue is:open in:title "${title}"`)}`,
    { headers }
  ).then((r) => r.json());
  if (existing?.total_count > 0) {
    const n = existing.items[0].number;
    await fetch(`https://api.github.com/repos/${GITHUB_REPO}/issues/${n}/comments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: `Still failing at ${result.checked_at} (worker). HTTP ${result.status}: ${result.problem}` }),
    });
    return { commented: n };
  }
  const created = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/issues`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title, body, labels: ['monitor'] }),
  }).then((r) => r.json());
  return { created: created.number || created.message };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/' && url.pathname !== '/status') return json({ error: 'not found' }, 404);
    const result = await runChecks();
    return json(result, result.ok ? 200 : 503);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const result = await runChecks();
        console.log(`amgad-watch worker ${result.checked_at} ok=${result.ok} failed=${result.failed}`);
        for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name} ${c.status} ${c.ms}ms ${c.problem || ''}`);
        for (const c of result.checks.filter((x) => !x.ok)) {
          console.log(`alert ${c.name}: ${JSON.stringify(await openIssue(env, { ...c, checked_at: result.checked_at }))}`);
        }
      })()
    );
  },
};
