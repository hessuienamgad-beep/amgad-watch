#!/usr/bin/env node
// Turns report.json into: one deduped issue per failing check, plus one
// Gemini-drafted fix pull request per run. Never writes to main, never deploys.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

// A monitor that dies silently is worse than no monitor: surface our own crash as an issue.
function crash(err) {
  const body = `The report step crashed at ${new Date().toISOString()}.\n\n\`\`\`\n${(err && err.stack) || String(err)}\n\`\`\``;
  try {
    execFileSync('gh', ['issue', 'create', '--title', '[watch] report step crashed', '--label', 'monitor', '--body', body], { encoding: 'utf8' });
  } catch (e) {
    console.log(`could not open a crash issue: ${e.message}`);
  }
  console.log(body);
  process.exit(1);
}
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);

const repo = process.env.GITHUB_REPOSITORY || 'hessuienamgad-beep/amgad-watch';
const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
const runUrl = process.env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;

if (!existsSync('report.json')) {
  console.log('no report.json in this run - nothing to do');
  process.exit(0);
}
const report = JSON.parse(readFileSync('report.json', 'utf8'));
const findings = report.failures || [];

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim();
const gh = (args, opts = {}) => sh('gh', args, opts);

if (!findings.length) {
  console.log('all checks passed - nothing to report');
  process.exit(0);
}

for (const [name, color, desc] of [['monitor', 'd93f0b', 'amgad-watch monitor issue'], ['ai-fix', '0e8a16', 'patch proposed by the monitor AI']]) {
  try { gh(['label', 'create', name, '--force', '--color', color, '--description', desc]); } catch (e) { console.log(`label ${name}: ${e.message}`); }
}

// Status and assertions only. The body often carries a per-request id (Vercel,
// Cloudflare), and hashing that would comment on the same failure every run.
const signature = (f) => createHash('sha256').update(JSON.stringify([f.status, f.problems])).digest('hex').slice(0, 16);
const marker = (name) => `<!-- amgad-watch:check=${name} -->`;
const isAdvisory = (f) => f.severity === 'advisory';

const issueBody = (f) => [
  `## ${isAdvisory(f) ? 'Advisory' : 'Monitor failure'}: \`${f.check}\``,
  '',
  isAdvisory(f)
    ? '> Advisory only: this surface is tracked on its own and does not sit on the path users go through. It does not mean the app is broken.'
    : '> Critical: this surface sits on the path users go through.',
  '',
  `- **Surface:** ${f.url}`,
  `- **Why it matters:** ${f.why || 'n/a'}`,
  `- **Checked at:** ${report.generated_at}`,
  `- **Run:** ${runUrl || 'local run'}`,
  '- **Failed assertions:**',
  ...f.problems.map((p) => `  - ${p}`),
  '',
  '<details><summary>Actual response</summary>',
  '',
  '```',
  String(f.body || '(empty body)').slice(0, 1500),
  '```',
  '</details>',
  '',
  marker(f.check),
  `<!-- amgad-watch:sig=${signature(f)} -->`,
].join('\n');

const open = JSON.parse(gh(['issue', 'list', '--state', 'open', '--label', 'monitor', '--limit', '100', '--json', 'number,title,body']));
const issueNumbers = [];

for (const f of findings) {
  const title = `[watch] ${f.check} failing`;
  // Match on the title, not a marker in the body: a crash issue that quotes a
  // full issue body would otherwise be mistaken for that check's issue.
  const found = open.find((i) => i.title === title);
  if (!found) {
    // gh issue create prints the new issue URL, so the number comes from that line.
    const createdOut = gh(['issue', 'create', '--title', title, '--label', 'monitor', '--body', issueBody(f)]);
    const createdUrl = (createdOut.match(/https?:\/\/\S+/) || [])[0] || '';
    const createdNumber = Number((createdUrl.match(/\/(\d+)\s*$/) || [])[1] || 0);
    issueNumbers.push(createdNumber);
    console.log(`opened issue #${createdNumber} for ${f.check}: ${createdUrl}`);
    continue;
  }
  issueNumbers.push(found.number);
  const prev = (String(found.body || '').match(/amgad-watch:sig=([0-9a-f]+)/) || [])[1];
  if (prev === signature(f)) {
    console.log(`issue #${found.number} (${f.check}) still open, same failure signature - no comment`);
    continue;
  }
  gh(['issue', 'comment', String(found.number), '--body', `Still failing at ${report.generated_at} (${runUrl || 'local run'}).\n\n${f.problems.map((p) => `- ${p}`).join('\n')}`]);
  gh(['issue', 'edit', String(found.number), '--body', issueBody(f)]);
  console.log(`updated issue #${found.number} (${f.check}) with a new failure signature`);
}

// ---------- Gemini: draft a repair ----------
const MODELS = [...new Set([process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(Boolean))];

async function askGemini(prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { error: 'GEMINI_API_KEY is not set as a repository secret' };
  const errors = [];
  for (const model of MODELS) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
        }),
      });
      const text = await res.text();
      if (!res.ok) { errors.push(`${model}: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 240)}`); continue; }
      const data = JSON.parse(text);
      const out = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
      if (!out) { errors.push(`${model}: empty candidate`); continue; }
      return { model, text: out };
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
    }
  }
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', { headers: { 'x-goog-api-key': key } });
    const text = await res.text();
    if (!res.ok) errors.push(`list models: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
    else {
      const data = JSON.parse(text);
      const names = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => String(m.name).replace('models/', ''))
        .slice(0, 40);
      errors.push(`available generateContent models: ${names.join(', ') || '(none)'}`);
    }
  } catch (e) { errors.push(`list models: ${e.message}`); }
  return { error: errors.join(' | ') || 'no model attempted' };
}

async function askGitHubModels(prompt) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) return { error: 'no GitHub token available for the fallback model' };
  const errors = [];
  for (const model of ['openai/gpt-4.1-mini', 'openai/gpt-4o-mini']) {
    try {
      const res = await fetch('https://models.github.ai/inference/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const text = await res.text();
      if (!res.ok) { errors.push(`${model}: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 240)}`); continue; }
      let data;
      try { data = JSON.parse(text); } catch { errors.push(`${model}: non-JSON body ${JSON.stringify(text.slice(0, 120))}`); continue; }
      const out = data?.choices?.[0]?.message?.content || '';
      if (!out) { errors.push(`${model}: empty choice`); continue; }
      return { model: `GitHub Models ${model}`, text: out };
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
    }
  }
  return { error: errors.join(' | ') || 'no model attempted' };
}

const contextFiles = ['README.md', 'checks.json', 'monitor.mjs']
  .map((p) => { try { return `--- ${p} ---\n${readFileSync(p, 'utf8').slice(0, 14000)}`; } catch { return ''; } })
  .filter(Boolean)
  .join('\n\n');

const prompt = `You are the automated fixer for "amgad-watch", a public GitHub repo that monitors the free-tier stack of an Android/web app called Amgad Prime AI Plus.

A scheduled run just recorded these findings:
${JSON.stringify(findings.map((f) => ({ check: f.check, severity: f.severity, url: f.url, why: f.why, status: f.status, problems: f.problems, body: f.body })), null, 2)}

Repository files you may change:
${contextFiles}

Return JSON only, exactly this shape:
{"summary": "one line", "diagnosis": "what is actually wrong", "files": [{"path": "relative/path", "content": "complete new file content", "reason": "why"}]}

Rules:
- Only include a file you are actually changing, and give its complete new content, not a diff.
- Paths are relative, inside the repo. Never touch .github/workflows/ or .git/.
- Never invent credentials, never suggest deploying, never weaken an assertion just to make a check pass, and never add a check that hides a real outage.
- Checks marked "advisory" are not on the path users go through. Do not change their assertions to force them green; explain what a human must do.
- If the failure is a misconfigured URL, a wrong HTTP method or a wrong expected payload in checks.json, correct checks.json using the canonical surfaces listed in README.md.
- If a surface is an external deployment that does not exist or a service that is simply down, return an empty files array and say in "diagnosis" exactly what a human must do.`;

let proposal = { error: 'not attempted' };
let diagnosis = '';
try {
  let answer = await askGemini(prompt);
  const geminiError = answer.error || null;
  if (answer.error) {
    console.log(`Gemini unavailable (${answer.error}); falling back to GitHub Models`);
    answer = await askGitHubModels(prompt);
  }
  if (answer.error) {
    proposal = { error: `Gemini: ${geminiError} || fallback: ${answer.error}` };
    console.log(proposal.error);
  } else {
    const cleaned = answer.text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const parsed = JSON.parse(cleaned);
    diagnosis = [parsed.summary, parsed.diagnosis].filter(Boolean).join('\n\n');
    proposal = { model: answer.model, files: Array.isArray(parsed.files) ? parsed.files : [] };
    console.log(`Gemini (${answer.model}) proposed ${proposal.files.length} file change(s)`);
  }
} catch (err) {
  proposal = { error: `could not parse Gemini answer: ${err.message}` };
  console.log(proposal.error);
}

const safePath = (p) =>
  typeof p === 'string' && p.length > 0 && p.length < 200 &&
  !p.startsWith('/') && !p.includes('..') && !p.startsWith('.git/') && !p.startsWith('.github/workflows/');

const files = (proposal.files || []).filter((f) => {
  if (!safePath(f.path)) { console.log(`rejected path from Gemini: ${JSON.stringify(f.path)}`); return false; }
  if (typeof f.content !== 'string' || f.content.length > 200000) { console.log(`rejected content for ${f.path}`); return false; }
  return true;
});

const noteToIssues = (body) => {
  for (const n of issueNumbers) {
    try { gh(['issue', 'comment', String(n), '--body', body]); } catch (e) { console.log(`comment on #${n} failed: ${e.message}`); }
  }
};

const keyProblem = /API_KEY_INVALID|API key not valid|GEMINI_API_KEY is not set/i.test(proposal.error || '');
if (!files.length) {
  const reason = proposal.error
    ? keyProblem
      ? [
          '**This is a key problem, not a monitoring problem.**',
          '',
          'The monitor ran and the finding above is real. The AI that drafts the patch could not run because the repository secret `GEMINI_API_KEY` was rejected:',
          '',
          '```',
          String(proposal.error).slice(0, 400),
          '```',
          '',
          'Replace the key in Settings -> Secrets and variables -> Actions -> `GEMINI_API_KEY`. The next failing run will draft a pull request. Nothing about the app is implied by this comment.',
        ].join('\n')
      : `Automated repair skipped: ${String(proposal.error).slice(0, 600)}.`
    : `Gemini reviewed the findings and proposed no code change.\n\n${diagnosis || ''}`;
  noteToIssues(`${reason}\n\nA human needs to handle this surface; nothing was changed in the repo.`);
  console.log('no patch proposed - commented on the open issues');
  process.exit(0);
}

// ---------- commit the patch on a branch and open a PR ----------
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
const branch = `fix/watch-${stamp}`;
if (branch === 'main') throw new Error('refusing to commit to main');

sh('git', ['config', 'user.name', 'amgad-watch']);
sh('git', ['config', 'user.email', 'amgad-watch@users.noreply.github.com']);
sh('git', ['checkout', '-B', branch]);
for (const f of files) {
  mkdirSync(dirname(f.path), { recursive: true });
  writeFileSync(f.path, f.content);
  console.log(`wrote ${f.path} (${f.content.length} bytes)`);
}
sh('git', ['add', '-A']);
sh('git', ['commit', '-m', `fix: AI-drafted repair for ${findings.length} failing check(s)`]);
sh('git', ['push', 'origin', `HEAD:refs/heads/${branch}`]);

const prBody = [
  `Automated patch for ${findings.length} failing check(s), drafted by ${proposal.model || 'Gemini'}.`,
  '',
  `**Checks:** ${findings.map((f) => '`' + f.check + '`' + (isAdvisory(f) ? ' (advisory)' : '')).join(', ')}`,
  `**Run:** ${runUrl || 'local run'}`,
  '',
  `**Drafted by:** ${proposal.model || 'Gemini'}`,
  '',
  '### Diagnosis',
  diagnosis || '_none returned_',
  '',
  '### Files changed',
  ...files.map((f) => `- \`${f.path}\` - ${f.reason || 'no reason given'}`),
  '',
  '### Review notes',
  '- Nothing was pushed to `main` and nothing was deployed. Merging is the owner\'s call.',
  '- The monitor only reads public endpoints; it never holds app credentials.',
  `- Opens/closes: ${issueNumbers.map((n) => '#' + n).join(', ')}`,
].join('\n');

writeFileSync('/tmp/pr-body.md', prBody);
const prOut = gh(['pr', 'create', '--base', 'main', '--head', branch, '--title', `fix: AI-drafted repair for ${findings.length} failing check(s)`, '--body-file', '/tmp/pr-body.md', '--label', 'ai-fix']);
console.log(`opened PR: ${(prOut.match(/https?:\/\/\S+/) || [])[0] || prOut}`);

sh('git', ['checkout', 'main']);
process.exit(0);
