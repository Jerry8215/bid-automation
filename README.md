# Bid system

New Workana task → Claude checks it and drafts a proposal → you press **Send** on the
dashboard → the account's own browser sends it.

```
 VPS: clean Chrome (no account)    Vercel + Supabase                     each account's browser
┌──────────────────────┐   POST  ┌───────────────────────────────┐ poll ┌─────────────────────────┐
│ Task_monitoring ext. │ ──────▶ │ backend (Vercel function)     │ 20 s │ bidder ext.             │
│ finds new tasks      │  tasks  │  · Claude: bid / maybe / skip │ ◀─── │ opens the task, clicks  │
└──────────────────────┘         │  · dashboard: Send/Edit/Skip  │ ───▶ │ "send proposal", fills, │
                                 │  · queue, ≥60 s between bids  │ bid  │ submits, reports back   │
          you (PC / phone) ◀───▶ │  · Postgres (Supabase)        │      └─────────────────────────┘
                                 └───────────────────────────────┘
```

**Nothing is sent without a person pressing Send** on the dashboard. The bidder never
solves Cloudflare checks, captchas or logins: it stops, leaves the tab open, and the bid
shows as **blocked** on the dashboard.

| Folder | What |
|---|---|
| `backend/` | Vercel project: API function, Claude drafting, dashboard, Postgres |
| `bidder/` | Chrome extension for each account's logged-in browser profile |
| `../extension/Task_monitoring/` | Your monitor, with a **Bid backend** section in its options |

## 1. Deploy the backend to Vercel

**Plan:** everything runs on Vercel's free **Hobby** plan (300 s function limit, 1 million
requests a month). Vercel's terms say Hobby is for non-commercial use - that is between you
and Vercel.

**Database: use Supabase's free plan, not Neon's.** The bidders check in every 20 seconds,
so the database never gets to sleep. Neon's free plan allows about 400 hours a month of an
awake database and then stops it until the next month - that runs out around day 16.
Supabase's free database is always on with no hour limit (0.5 GB, 5 GB traffic a month -
far more than this needs). Both are plain Postgres; the code works with either.

1. Put `bid-system/backend` in a **private** GitHub repository (or deploy from this folder
   with `npx vercel` - see below).
2. <https://vercel.com/new> → import the repository. If the repository holds all of
   `bid-system`, set **Root Directory** to `backend`. Framework preset: **Other**. Leave the
   build settings empty - `vercel.json` already has them.
3. **Database:** project → **Storage** → **Create Database** → **Supabase** (free plan) →
   create it and connect it to the project. This sets `POSTGRES_URL` for you. Pick the
   region closest to the function region (Vercel's default is Washington, D.C. `iad1` →
   `us-east-1`).

   Or create the project at <https://supabase.com> yourself: **Connect** → **Transaction
   pooler** → copy the connection string (port `6543`, put your database password in it)
   into a `DATABASE_URL` variable.

   The connection is always encrypted. To also have the server certificate checked, download
   the CA certificate (Supabase: Project Settings → Database → **SSL Configuration**) and
   paste its contents into a `DATABASE_CA_CERT` variable.
4. **Environment variables** (project → Settings → Environment Variables, for Production):

   | Key | |
   |---|---|
   | `ADMIN_TOKEN` | dashboard sign-in - a long random string |
   | `MONITOR_TOKEN` | pasted into the monitor's options |
   | `ANTHROPIC_API_KEY` | your Claude API key |
   | `POSTGRES_URL` or `DATABASE_URL` | set by the Supabase integration in step 3, or by you |

   Make random tokens with
   `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
5. **Redeploy** (Deployments → ⋯ → Redeploy) so the variables take effect.
6. Open `https://<your-project>.vercel.app` and sign in with `ADMIN_TOKEN`. The tables are
   created on the first request.

From the command line instead: `cd bid-system\backend`, `npx vercel` (link the project),
add the database and the variables in the Vercel dashboard as above, then `npx vercel --prod`.

**Use the production address** (`https://<project>.vercel.app` or your own domain) in the
extensions, not a preview URL - previews are behind Vercel's login. If you turned on
Deployment Protection for production, the extensions cannot reach the API.

Vercel gives you HTTPS, so partners connect securely from anywhere.

## 2. Add accounts (dashboard)

For each account (yours and partners'):

- **Add account**, then press **Edit prompt** and write its prompt: who you are, which tasks
  to take, how to write, and how to set the price and timeline. **Insert example** gives you
  a starting point. Put your real skills and rates in it, because Claude may not invent any.
- **Try prompt** runs it on a real task, or on a client's post you paste, and shows the
  proposal, budget and timeline. It works before you save and sends nothing. Each try is one
  Claude call. If you agree with a result for a listed task, **Use as draft** puts it under
  **Bids**, where you press **Send**.
- **Save prompt**. New drafts then use it. Press **Redraft** to use it on an existing draft.
- Optional: a **Profile**, and 3-5 **sample proposals** that won work, separated by `---`.
- The prompt replaces the default rules for choosing tasks, writing, pricing and timelines.
  It can't turn off the fixed ones: no contact details, no invented experience, and Claude
  skips fake clients and work that breaks the rules. These are instructions to Claude, not a
  filter, so still read each draft before you send it.
- The prompt, profile and samples can each have up to 20,000 characters. Longer text is
  refused, not cut off.
- Copy the **Bidder token** for step 4.

## 3. Monitor (the clean Chrome on the VPS, no Workana account)

Reload `Task_monitoring` in `chrome://extensions` → **Options** → **Bid backend**:
address `https://<your-project>.vercel.app`, the `MONITOR_TOKEN`, **Save & test**, tick
**Send new tasks to the backend**.

Blocked countries are not forwarded. The description, skills, client rating, payment
status and proposal count come from the same public feed - no extra requests to Workana.
The monitor's own Slack/Windows alerts keep working as before.

## 4. Bidder (each account's browser profile)

`chrome://extensions` → **Developer mode** → **Load unpacked** → `bid-system/bidder`.
Click its icon → `https://<your-project>.vercel.app` + that account's **Bidder token** →
**Save & test**. Keep the profile logged into Workana and the browser open.

The bidder asks the backend every 20 seconds whether a bid is approved. The dashboard shows
**Browser online** for each account whose bidder is checking in.

## 5. First run: test mode

New accounts start in **Test mode**: after you press Send, the bidder opens the task,
clicks the proposal button and **fills the form, but does not submit**. The tab stays open.

1. Turn **Bid mode** on for the account.
2. When a draft appears, click its row, check it, press **Send**.
3. Look at the tab: is the proposal, amount and delivery time in the right fields?
   The account's **Last bid form seen by the browser** lists every field it found.
4. When it looks right, untick **Test mode**. From then on Send really submits.

The bidder was tested against mock pages, not Workana's real bid form, so check step 3
carefully. If a field is missed, send me the **Last bid form seen** list.

## Daily use

- **Bid mode** on before you go out, off when you're back. It only controls whether new
  tasks are drafted - a Send you press always goes out.
- Open the dashboard on your phone. The tab title shows how many drafts are waiting, e.g.
  **(2) Bid desk**. Switch on **Alerts** to get a browser notification for each new
  draft (works on desktop browsers while the tab is open; on phones use the title count).
- **Overview** shows what needs you, today's numbers, each account's status and the last 14
  days. Until setup is finished, it also shows the next step.
- **Bids**: pick a bid to read the client's description and Claude's reasons, edit the
  proposal, budget and timeline, then **Send**, **Skip** or **Redraft**. New drafts also show
  why Claude chose the price, and the steps behind the timeline. Skipped bids stay under the
  **Skipped** tab.
- **No Claude credit**: the Claude API is prepaid and separate from a Claude Pro or Max plan.
  When credit runs out, a red banner links to Billing and drafting pauses. New tasks still come
  in, and their drafts wait. After adding credit, press **Check again**. While drafts are waiting
  and the dashboard or a bidder is open, the system also checks by itself, at most about every
  10 minutes. Each check is one tiny Claude request. Waiting drafts whose task is older than
  `MAX_TASK_AGE_HOURS` are skipped, not drafted.
- **Retry failed drafts** (on **Bids**) queues every failed draft again, for any reason, unless
  its task is too old or its account was deleted.
- **Clients**: each sent bid adds a client record with its project, proposal, price and
  timeline (test bids don't). Set its stage (Contacted, Replied, In talks, Won, Finished or
  Lost), and add notes and a follow-up date. The menu shows how many follow-ups are due.
  Add clients from before, or from outside this system, with **Add client**.
  - There is one record per sent bid, so a client with two projects has two. Workana's feed
    has no client ID, and two people can share a name. Search the name to see both.
  - Replies on Workana aren't detected, so you change the stage yourself.
  - A client added by hand can be deleted. One from a sent bid can't; set it to Lost or Finished.
- **Tasks** lists the latest 100 tasks, even those that came in while bid mode was off.
  **Draft with Claude** drafts one for the chosen account; it still waits for your Send.
- **Setup** shows how to connect the monitor and the bidders, and whether they are connected.
- Bids go out one at a time per account, at least **60 s** apart (per-account setting), in
  the order you approved them.
- A **failed** or **blocked** bid can be sent again from its row.
- A task older than 24 h is never sent, even if approved.

## Statuses

| | |
|---|---|
| queued | waiting for Claude |
| drafting | Claude is working |
| review | waiting for you |
| approved | queued for the browser |
| sending | open in the browser now |
| sent | submitted |
| filled | test mode - filled, not submitted |
| blocked | Cloudflare / captcha / login - open the tab |
| failed | could not finish - the reason is shown |
| skipped | Claude or a person skipped it |
| error | drafting failed (API key, credit, network) - **Redraft**, or **Retry failed drafts** |

## How it runs on Vercel

- One function (`api/index.js`) serves every `/api/*` route; `public/` is the dashboard.
- Claude drafts in the background after the monitor's request is answered (Vercel
  `waitUntil`, up to 300 s per function run). If a run is cut off, the draft is picked up
  again on the next poll; after 3 cut-offs it becomes **error**.
- The queue, the 60-second gap and "one bid in the browser at a time" are enforced in
  Postgres with row locks, so they hold even when Vercel runs several copies at once.

## Costs and free-plan limits

- Vercel Hobby and Supabase Free: $0.
- Vercel Hobby includes 1 million requests a month. Each bidder that is switched on uses
  about 130,000 (one check every 20 s, all month). A dashboard tab open 8 hours a day uses
  about 90,000 (every 10 s while you look at it, every 60 s in the background). The monitor
  uses a few thousand. So up to about **6 bidders** fit. Switch a bidder **off** in its
  popup when that account doesn't need it, and it stops using any.
  Vercel shows usage under **Usage**; on Hobby, going over pauses the project for the rest
  of the month.
- Dashboard refreshes only download what changed, so they stay small.
- Claude: one call per task per account in bid mode (model `claude-opus-5-5`, effort
  `medium`). The account's prompt, profile and samples can be cached, so repeat calls are cheaper. Change the
  model with the `CLAUDE_MODEL` variable. Tasks that arrive while bid mode is off cost nothing.

## Optional settings (environment variables)

`CLAUDE_MODEL` (default `claude-opus-5-5`), `CLAUDE_EFFORT` (`medium`),
`DRAFT_CONCURRENCY` (2 Claude calls at once), `SEND_TIMEOUT_SEC` (300: a bid with no result
from the browser is failed), `MAX_TASK_AGE_HOURS` (24).

## Run it locally / tests

```
cd backend
npm install
copy .env.example .env     (fill in ADMIN_TOKEN, MONITOR_TOKEN, ANTHROPIC_API_KEY)
npm run dev                -> http://localhost:8787
npm test
```

Without `DATABASE_URL`, `npm run dev` uses a built-in Postgres stored in `backend/data/`.
With it, it uses that database.
