# Fondly Dashboard — Backend

Cloud Functions that maintain per-account metric rollups for the [Fondly Dashboard](../fondly-dashboard/). They sum each account's `posts` subcollection and write the totals back onto the account doc as `metrics_rollup`, so the dashboard can render all 230+ accounts with a single Firestore query.

Deploys to the **`fondly-sites`** Firebase project under codebase **`dashboard`** — kept separate from `fondly/functions` and `fondly/functions-scheduler` so its cold-start weight doesn't bleed into the main API.

---

## Tech stack

- **Node 22**, CommonJS
- **Firebase Functions v2** (`onSchedule`, `onCall`)
- **firebase-admin** for Firestore reads/writes
- No build step — runs the JS files directly

## Repo structure

```
fondly-dashboard-be/
├── index.js                 # Entry — registers the 3 functions
├── src/
│   └── computeRollup.js     # Pure logic: read a posts subcollection, return a rollup
├── package.json             # Node 22, firebase-admin, firebase-functions
├── firebase.json            # Single codebase entry: "dashboard"
└── .firebaserc              # Default project: fondly-sites
```

---

## Running locally

### Prerequisites
- Node 22+
- Firebase CLI (`npm i -g firebase-tools`)
- A signed-in CLI: `firebase login`

### Setup
```powershell
cd c:\Users\work\Documents\fondly-dashboard-be
npm install
```

### Scripts
| Script           | What it does |
| ---------------- | ------------ |
| `npm run serve`  | Start the Firebase functions emulator |
| `npm run deploy` | `firebase deploy --only functions:dashboard` |
| `npm run logs`   | Tail Cloud Function logs for all three functions |

There's no `dev` script with hot reload — the emulator covers local testing. Most iteration happens by editing then redeploying, since the functions write to live Firestore data.

---

## Functions

All three live in [`index.js`](index.js). They share one helper, `rollupAllAccounts()`, which loops over `accounts/*`, recomputes each rollup in batches of 10 (`CONCURRENCY = 10`), and writes results back to the account docs.

| Name                                | Trigger    | Region        | Memory | Timeout |
| ----------------------------------- | ---------- | ------------- | ------ | ------- |
| `dashboardRollupCron`               | Scheduled, every 60 minutes (UTC) | us-central1 | 512 MiB | 540s |
| `dashboardRecomputeAllRollups`      | `httpsCallable` (admin-gated)     | us-central1 | 512 MiB | 540s |
| `dashboardRecomputeAccountRollup`   | `httpsCallable` (admin-gated)     | us-central1 | 256 MiB | 120s |

### `dashboardRollupCron`
Runs hourly. No input, no return value. Logs `[dashboardRollup] complete { total, ok, failed, durationMs }`.

### `dashboardRecomputeAllRollups`
Same body as the cron — full recompute over every account — but invoked on demand. Returns `{ total, ok, failed, durationMs }`. The frontend wraps it as `recomputeAllRollups()` in [`fondly-dashboard/src/lib/api.ts`](../fondly-dashboard/src/lib/api.ts).

### `dashboardRecomputeAccountRollup`
Recomputes a single account. Input: `{ account: string }`. Returns `{ ok: true, account, rollup }`. Useful for one-off debugging when a specific account's numbers look stale.

---

## Authorization

Both callable functions go through [`requireAdmin()`](index.js#L17). It checks:

1. The request has an authenticated Firebase ID token (`request.auth` exists), otherwise throws `unauthenticated`.
2. The token's `email` ends with `@thehonestapp.com`, otherwise throws `permission-denied`.

The scheduled cron is **not** gated — it's triggered by Google's scheduler over an internal channel, not via public HTTP.

No shared secret, no env vars. Verification is handled by Firebase Functions itself; we just read `request.auth.token.email`.

To change the allowed domain, edit the `ALLOWED_EMAIL_DOMAIN` constant in [`index.js`](index.js#L14) and redeploy.

---

## The rollup contract

For each account `accounts/{id}`, the function reads `accounts/{id}/posts/*`, sums them, and writes:

```js
accounts/{id}.metrics_rollup = {
  posts: number,                 // post count
  last_post_at: number | null,   // Unix seconds, max(taken_at) across posts
  likes: number | null,
  comments: number | null,
  views: number | null,
  saved: number | null,
  shares: number | null,
  reach: number | null,
  bio_link_clicked: number | null,
  updated_at: serverTimestamp,
}
```

### Where the per-post numbers come from
Post docs may store metrics in either of two shapes — the reader handles both:

- **Nested** (newer, written by `metaMetricsRefreshCron` in the main `fondly` repo): `metrics.current.{likes, comments, views, saved, shares, reach, bio_link_clicked}`
- **Flat** (legacy): top-level `likes`, `comments`, etc.

Aliases: `link_taps` falls through to `bio_link_clicked`, `saves` falls through to `saved`. See [`src/computeRollup.js`](src/computeRollup.js).

If a metric is missing from both shapes, the rollup field stays `null` (not `0`) — so the dashboard can render `—` instead of misleadingly showing zero.

---

## Deploying

From this folder:
```powershell
npm run deploy
```

Equivalent to `firebase deploy --only functions:dashboard`. The codebase name is what lets us deploy without touching the other function codebases in `fondly/firebase.json`.

### First-time deploy
1. Enable the **Cloud Scheduler** API in the GCP console (Firebase prompts for this on the first scheduled deploy).
2. After the deploy, trigger an initial full backfill — either click **Recompute rollups** in the dashboard UI (callable is still wired, button currently hidden), or wait for the next hourly cron tick.
3. Verify `accounts/{any}.metrics_rollup` exists and looks sane.

---

## Logs and debugging

```powershell
npm run logs                                # tail all three functions
firebase functions:log --only dashboardRollupCron --limit 50
```

Failed accounts show up as `failures` in the cron's completion log (capped at 10 entries to keep logs small). For deeper digging on a single account, call `dashboardRecomputeAccountRollup` with that account ID — the response includes the computed rollup verbatim.

Useful Firebase Console links:
- **Functions** → Logs (filter by function name)
- **Firestore** → `accounts/{id}` → inspect `metrics_rollup`
- **Cloud Scheduler** → see the cron's next run time

---

## Performance notes

- **Per-run cost.** Each rollup reads one account's full `posts` subcollection. For an account with N posts that's N reads. With 230 accounts averaging ~150 posts each, a full rollup ≈ 35k reads per run. The cron runs hourly → ~840k reads/day. Comfortably inside Firestore free tier for this workload.
- **Concurrency = 10.** Tuned to avoid hitting Firestore connection limits while staying under the 540s function timeout. Raising it speeds things up but increases the chance of `RESOURCE_EXHAUSTED`.
- **No incremental updates.** Every run recomputes from scratch. If you later need real-time freshness (rollup updates within seconds of a post being written), the right move is a Firestore `onWrite` trigger on `accounts/{id}/posts/{postId}` that delta-updates the parent — but the current hourly recompute is simple, correct, and cheap enough.

---

## Companion repo

- **[../fondly-dashboard/](../fondly-dashboard/)** — the React SPA that reads the rollups this backend maintains.
