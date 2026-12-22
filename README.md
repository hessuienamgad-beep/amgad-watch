# amgad-watch

An independent health monitor for the **Amgad Prime AI Plus** stack. It runs on
GitHub Actions every 15 minutes, exercises every surface the app actually
depends on, and when something breaks it opens an issue with the real response
and asks Gemini to draft a fix as a pull request. Nothing is ever pushed to
`main` and nothing is deployed by this repo.

Free tier only: public repo, GitHub-hosted runners, no paid minutes, no card.

## Surfaces it watches

| Check | Surface | What has to be true |
| --- | --- | --- |
| `firebase-site` | https://amgad66-43ba8.web.app/ | 200, real app shell: title `Amgad Prime AI Plus`, `id="app"`, `app.js`, RTL, at least 800 bytes |
| `frontdoor-health` | https://frontdoor-vercel.vercel.app/api/health | 200, `ok:true`, `service:"amgad-frontdoor"`, exactly 14 doors |
| `frontdoor-doors` | https://frontdoor-vercel.vercel.app/api/__doors | 200, exactly 14 doors, every door an `https://` URL, count equal to what `/api/health` advertises |
| `chat-service` | https://amgad-voice.onrender.com/ | 200, `ok:true`, `host:"render"`, `up_sec > 0`, `engines.camb` and `engines.google` true, `presets >= 1` |
| `frontdoor-render-route` | `GET https://frontdoor-vercel.vercel.app/api/render/deadbeefcafe` | 404 with `error:"not_found"` and no `no_route`. The render route answers, rejects unknown ids correctly, and queues nothing |
| `frontdoor-render-queue` | `POST https://frontdoor-vercel.vercel.app/api/render` then `GET /api/render/{job_id}` | 201, `status:"queued"`, a real `job_id`; the job is then served back by id with a valid status. Runs every 2 hours, because each probe starts a real render job |
| `render-agent-health` | https://amgad-render-api.vercel.app/api/health | **advisory** - the render agent's own Vercel project. Not the path the app calls |
| `worker-gateway`, `-2` .. `-6`, `-9`, `-10` | `https://amgad-gateway*.amgadhussein-dev.workers.dev/` | 200, `ok:true`, `host:"cloudflare"`, and the `ts` millisecond stamp within 10 minutes of now, so a cached or stale reply cannot pass |

Every check asserts content, not just a status code. The render route is probed
with the method the app uses (`POST` to queue, `GET /{id}` to read back), the
door count is cross-checked against the health endpoint, and the worker checks
prove the worker executed rather than replaying a cached body.

`-7` and `-8` do not exist as workers, so they are not checked. `render-agent-health`
is advisory: it is tracked on its own and a failure there does not mean users'
videos are broken.

## What happens on a failure

1. `monitor.mjs` writes `report.json` and exits non-zero when a **critical**
   check fails (an advisory alone never fails the run).
2. `report.mjs` opens one issue per finding, labelled `monitor`, with the URL,
   the failed assertion, the actual response, the time and the run link. Repeats
   are deduplicated: the issue is reused, and a comment is added only when the
   failure signature changes.
3. It sends the findings plus this repo's own files to Gemini and asks for
   complete replacement files. Anything proposed is committed to a branch
   `fix/watch-<timestamp>` and opened as a pull request labelled `ai-fix`.
   When Gemini decides the problem is an external outage it proposes no patch and
   says what a human has to do instead.

The pull request is for review only. **Nothing here merges or deploys
automatically**, and the automated fixer is not allowed to touch
`.github/workflows/`.

## Heartbeat

Each run commits `heartbeat.json` (last 96 runs) to `main`. GitHub disables
scheduled workflows after 60 days without repository activity; the heartbeat
keeps the schedule alive and doubles as proof the monitor itself is running.

## The second pair of eyes

`worker/worker.js` is a Cloudflare Worker with a single cron trigger. **Status: written and
committed, not deployed.** It is kept here as the second pair of eyes for when the
Cloudflare dashboard is reachable; until it is deployed, GitHub Actions is the only watcher.
(`*/15 * * * *`). It checks the app surfaces and the age of this repo's last
commit, so a silent GitHub outage is visible from outside GitHub. It serves live
status at its own URL (`/` or `/status`) and logs every result to Workers Logs.
Set a `GH_TOKEN` Worker secret if you also want it to open issues; without the
secret it still checks and still serves status.

Deploy:

```sh
cd worker
npx wrangler deploy
npx wrangler secret put GH_TOKEN   # optional
```

## Secrets

- `GEMINI_API_KEY` - repository secret (Settings -> Secrets and variables ->
  Actions). Used only by `report.mjs` to draft a fix. No secret is stored in this
  repo, and the monitor holds no app credentials: every check is a public request.

## Run it yourself

```sh
node monitor.mjs                       # normal run, honours each check's cadence
FORCE_ALL_CHECKS=1 node monitor.mjs    # run the slow render-queue probe too
```

Node 20+. No dependencies.

## Limits, stated plainly

- The monitor can only see what is public. Anything behind a login is out of scope.
- A 200 with a wrong payload fails on purpose: these checks assert content.
- Gemini drafts the patch, not the decision. Read the PR before merging.
- The Worker cannot email or message anyone. Its signal is its own `/status` URL
  and Workers Logs; issue creation needs the optional `GH_TOKEN`.
