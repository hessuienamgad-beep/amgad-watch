#!/usr/bin/env node
// amgad-watch - independent health monitor for the Amgad Prime AI Plus stack.
// Reads checks.json, exercises every surface the app actually depends on, asserts
// the payload a working surface must return, writes report.json.
// Exit 1 only when a critical check fails (advisories are reported, not fatal).
import { readFileSync, writeFileSync } from 'node:fs';

const HERE = new URL('./', import.meta.url);
const cfg = JSON.parse(readFileSync(new URL('checks.json', HERE), 'utf8'));
const TIMEOUT_MS = cfg.timeout_ms ?? 25000;
const BODY_EXCERPT = 1200;
const FORCE_ALL = process.env.FORCE_ALL_CHECKS === '1';

const getPath = (obj, path) =>
  path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);

async function request(url, { method = 'GET', body, headers = {}, timeoutMs = TIMEOUT_MS } = {}) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'user-agent': 'amgad-watch/1.0 (+https://github.com/hessuienamgad-beep/amgad-watch)',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
        ...headers,
      },
      ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    return {
      status: res.status,
      contentType: res.headers.get('content-type') || '',
      body: text,
      ms: Date.now() - started,
    };
  } catch (err) {
    const msg = err?.name === 'AbortError' ? `no response within ${timeoutMs}ms` : String(err?.message || err);
    return { status: 0, contentType: '', body: '', ms: Date.now() - started, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

function runAssertions(expect = {}, res, vars = {}) {
  const problems = [];
  const needsJson = Boolean(
    expect.json || expect.json_true || expect.json_number_min || expect.json_array_min ||
    expect.json_array_max || expect.json_fresh_ms || expect.array_items_match ||
    expect.json_present || expect.json_pattern || expect.json_enum || expect.json_equals_path
  );
  let json;
  if (needsJson) {
    try { json = JSON.parse(res.body); } catch { problems.push('response is not JSON'); }
  }
  if (res.error) problems.push(`request failed: ${res.error}`);
  if (typeof expect.status === 'number' && res.status !== expect.status) problems.push(`status ${res.status}, expected ${expect.status}`);
  if (expect.content_type && !String(res.contentType).includes(expect.content_type)) {
    problems.push(`content-type "${res.contentType}", expected to include "${expect.content_type}"`);
  }
  if (typeof expect.min_bytes === 'number' && res.body.length < expect.min_bytes) {
    problems.push(`body is ${res.body.length} bytes, expected at least ${expect.min_bytes}`);
  }
  for (const needle of expect.contains || []) {
    if (!res.body.includes(needle)) problems.push(`body is missing ${JSON.stringify(needle)}`);
  }
  for (const needle of expect.not_contains || []) {
    if (res.body.includes(needle)) problems.push(`body contains failure marker ${JSON.stringify(needle)}`);
  }
  if (json) {
    for (const [path, want] of Object.entries(expect.json || {})) {
      const got = getPath(json, path);
      if (got !== want) problems.push(`${path} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
    for (const path of expect.json_present || []) {
      const got = getPath(json, path);
      if (got === undefined || got === null || got === '') problems.push(`${path} is missing from the response`);
    }
    for (const path of expect.json_true || []) {
      if (getPath(json, path) !== true) problems.push(`${path} is ${JSON.stringify(getPath(json, path))}, expected true`);
    }
    for (const [path, min] of Object.entries(expect.json_number_min || {})) {
      const got = getPath(json, path);
      if (typeof got !== 'number' || got < min) problems.push(`${path} is ${JSON.stringify(got)}, expected a number >= ${min}`);
    }
    for (const [path, min] of Object.entries(expect.json_array_min || {})) {
      const got = getPath(json, path);
      if (!Array.isArray(got)) problems.push(`${path} is not an array`);
      else if (got.length < min) problems.push(`${path} has ${got.length} entries, expected at least ${min}`);
    }
    for (const [path, max] of Object.entries(expect.json_array_max || {})) {
      const got = getPath(json, path);
      if (!Array.isArray(got)) problems.push(`${path} is not an array`);
      else if (got.length > max) problems.push(`${path} has ${got.length} entries, expected at most ${max}`);
    }
    for (const [path, pattern] of Object.entries(expect.array_items_match || {})) {
      const got = getPath(json, path);
      if (!Array.isArray(got)) continue;
      const re = new RegExp(pattern);
      const bad = got.filter((item) => !re.test(String(item)));
      if (bad.length) problems.push(`${path} has ${bad.length} entries not matching /${pattern}/ (first: ${JSON.stringify(bad[0]).slice(0, 120)})`);
    }
    for (const [path, pattern] of Object.entries(expect.json_pattern || {})) {
      const got = getPath(json, path);
      if (!new RegExp(pattern).test(String(got))) problems.push(`${path} is ${JSON.stringify(got)}, expected to match /${pattern}/`);
    }
    for (const [path, allowed] of Object.entries(expect.json_enum || {})) {
      const got = getPath(json, path);
      if (!allowed.includes(got)) problems.push(`${path} is ${JSON.stringify(got)}, expected one of ${JSON.stringify(allowed)}`);
    }
    for (const [path, wanted] of Object.entries(expect.json_equals_path || {})) {
      const got = getPath(json, path);
      const want = String(wanted).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`);
      if (String(got) !== want) problems.push(`${path} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
    for (const [path, maxAgeMs] of Object.entries(expect.json_fresh_ms || {})) {
      const got = getPath(json, path);
      if (typeof got !== 'number') problems.push(`${path} is not a number, freshness cannot be proven`);
      else {
        const age = Math.abs(Date.now() - got);
        if (age > maxAgeMs) problems.push(`${path} is ${Math.round(age / 1000)}s from now, expected under ${Math.round(maxAgeMs / 1000)}s (stale or cached response)`);
      }
    }
  }
  return problems;
}

// The app's render path: POST /api/render queues a job, GET /api/render/{id} serves it back.
async function runRenderJob(surface) {
  const started = Date.now();
  const post = await request(surface.url, {
    method: 'POST',
    body: JSON.stringify(surface.probe ?? {}),
    headers: { 'content-type': 'application/json' },
  });
  const problems = runAssertions(surface.expect, post);
  let jobId = null;
  try { jobId = JSON.parse(post.body)?.job_id ?? null; } catch {}
  let polled = null;
  if (jobId && surface.poll) {
    const pollUrl = surface.poll.url.replace('{job_id}', jobId);
    for (let attempt = 1; attempt <= (surface.poll.attempts ?? 3); attempt++) {
      polled = await request(pollUrl);
      const pollProblems = runAssertions(surface.poll.expect, polled, { job_id: jobId });
      if (!pollProblems.length) { pollProblems.length = 0; problems.push(...[]); }
      if (!pollProblems.length) break;
      if (attempt === (surface.poll.attempts ?? 3)) problems.push(...pollProblems.map((p) => `job ${jobId}: ${p}`));
      else await new Promise((r) => setTimeout(r, surface.poll.gap_ms ?? 5000));
    }
  } else if (surface.poll) {
    problems.push('no job_id in the queue response, so the job could not be fetched back');
  }
  return {
    name: surface.name,
    url: surface.url,
    why: surface.why || '',
    severity: surface.severity || 'critical',
    ok: problems.length === 0,
    problems,
    status: post.status,
    ms: Date.now() - started,
    body: `POST ${surface.url} -> ${post.status}\n${post.body.slice(0, 600)}${polled ? `\n\nGET ${surface.poll.url.replace('{job_id}', jobId)} -> ${polled.status}\n${polled.body.slice(0, 600)}` : ''}`,
  };
}

async function runHttp(surface) {
  const res = await request(surface.url);
  const problems = runAssertions(surface.expect, res);
  return {
    name: surface.name,
    url: surface.url,
    why: surface.why || '',
    severity: surface.severity || 'critical',
    ok: problems.length === 0,
    problems,
    status: res.status,
    contentType: res.contentType,
    ms: res.ms,
    body: res.body.slice(0, BODY_EXCERPT),
    parsed: (() => { try { return JSON.parse(res.body); } catch { return undefined; } })(),
  };
}

const minuteOfEpoch = Math.floor(Date.now() / 60000);
const started = Date.now();
const results = [];

const due = cfg.surfaces.filter((s) => FORCE_ALL || !s.every_minutes || minuteOfEpoch % s.every_minutes === 0);
const skipped = cfg.surfaces.filter((s) => !due.includes(s));
for (const s of skipped) {
  results.push({ name: s.name, url: s.url, why: s.why || '', severity: s.severity || 'critical', ok: true, skipped: true, problems: [], status: null, ms: 0, body: '' });
}
results.push(...(await Promise.all(due.map((s) => (s.kind === 'render_job' ? runRenderJob(s) : runHttp(s))))));
results.sort((a, b) => cfg.surfaces.findIndex((s) => s.name === a.name) - cfg.surfaces.findIndex((s) => s.name === b.name));

// Cross-check: the door count advertised by /api/health must equal the length of /api/__doors.
const health = results.find((r) => r.name === 'frontdoor-health');
const doors = results.find((r) => r.name === 'frontdoor-doors');
if (health?.ok && doors?.ok) {
  const advertised = health.parsed?.doors;
  const listed = Array.isArray(doors.parsed?.doors) ? doors.parsed.doors.length : -1;
  if (advertised !== listed) {
    doors.ok = false;
    doors.problems.push(`/api/health advertises ${advertised} doors but /api/__doors lists ${listed}`);
  }
}
for (const r of results) delete r.parsed;

const failures = results.filter((r) => !r.ok && r.severity !== 'advisory');
const advisories = results.filter((r) => !r.ok && r.severity === 'advisory');
const report = {
  generated_at: new Date().toISOString(),
  duration_ms: Date.now() - started,
  repo: process.env.GITHUB_REPOSITORY || 'hessuienamgad-beep/amgad-watch',
  run_url: process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null,
  commit: process.env.GITHUB_SHA || null,
  ok: failures.length === 0,
  checked: results.filter((r) => !r.skipped).length,
  skipped: skipped.map((s) => s.name),
  failed: failures.length,
  advisory_failed: advisories.length,
  failures: [...failures, ...advisories].map((f) => ({
    check: f.name, url: f.url, why: f.why, severity: f.severity, status: f.status, problems: f.problems, body: f.body, ms: f.ms,
  })),
  results,
};

writeFileSync(new URL('report.json', HERE), JSON.stringify(report, null, 2));

const pad = (s, n) => String(s).padEnd(n);
console.log(`amgad-watch ${report.generated_at} - ${report.checked} checks in ${report.duration_ms}ms${report.skipped.length ? ` (skipped until due: ${report.skipped.join(', ')})` : ''}`);
for (const r of results) {
  const tag = r.skipped ? 'SKIP' : r.ok ? 'PASS' : r.severity === 'advisory' ? 'WARN' : 'FAIL';
  console.log(`${tag}  ${pad(r.name, 24)} ${pad(r.status ?? '-', 5)} ${pad(r.ms + 'ms', 8)} ${r.ok ? '' : r.problems.join(' | ')}`);
}
console.log(failures.length ? `${failures.length} critical failure(s), ${advisories.length} advisory` : `no critical failures, ${advisories.length} advisory`);
process.exit(failures.length ? 1 : 0);
