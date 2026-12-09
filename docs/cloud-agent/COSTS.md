# Per-User Cloud Costs (user-owned deployments)

Verified from official pricing pages on 2026-12-09. Prices change —
re-verify before quoting to buyers. **Developer cost in every row: $0.**

## Cloudflare (primary) — per buyer account

| Tier | Price | Included (relevant) | Watch-outs |
|---|---|---|---|
| Free | $0 | Workers 100k req/day, 10ms CPU/invocation; Queues 10k ops/day, 24h retention; D1 5M reads / 100k writes per day, 5GB | CPU 10ms/invocation; queue messages expire after 24h; ~3,300 task deliveries/day at 3 ops each |
| Workers Paid | $5/mo minimum | 10M req/mo, 30M CPU-ms/mo, 5-min CPU max/invocation; Queues 1M ops/mo incl. (+$0.40/M over), 4–14d retention | The realistic paid floor if free limits bite |

Source: https://developers.cloudflare.com/workers/platform/pricing/

## Supabase (alternative) — per buyer project

| Tier | Price | Included (relevant) | Watch-outs |
|---|---|---|---|
| Free | $0 | 500MB DB, 50k MAU, 500k Edge invocations, OAuth 2.1 server included; 2 projects/org | **Pauses after 1 week of inactivity** — whether per-minute cron writes prevent pausing is an open Phase-0/1 verification item; assume Pro for guaranteed 24/7 until proven |
| Pro | $25/mo | 8GB disk, 100k MAU, never pauses, daily backups 7d | Paid floor is 5× Cloudflare's |

Source: https://supabase.com/pricing

## Other options considered (not primary)

| Option | Price points | Why not primary |
|---|---|---|
| Fly.io worker | Free plan $5 usage/mo (card required); shared-cpu-1x 256MB $2.19/mo; Managed Postgres Developer $4/mo (pauses after 15min idle) | Always-on machine to operate; kept as Phase-4 extraction path for long agent loops |
| Upstash QStash | Free 1,000 msgs/day, 10 schedules; PAYG $1/100k msgs | A 1-minute schedule alone is 1,440 msgs/day > free tier |

Sources: https://fly.io/pricing?view=full · https://upstash.com/pricing/qstash

## Variable costs borne by the buyer (never the developer)

- **AI usage (BYOK):** buyer's own provider bill, metered per task in-app from provider counters.
- **MCP endpoints:** the hosting bill of each server the user adds (many providers have free tiers — verified per bridge at install time, never assumed "free forever").
- **Push/email:** FCM $0 with the buyer's Firebase project; email via the buyer's own mail provider key.

## Worked micro-scenario (single buyer, Cloudflare Free)

Worker invoked by cron every minute ≈ 43,200 invocations/mo (inside the
100k/day free request allowance), a handful of tasks/day ≈ well under
10k queue ops/day, D1 well under 5GB → **$0/mo** until AI-usage-heavy
workloads push them to Workers Paid ($5/mo). The app displays these
limits and the paid thresholds before setup completes.
