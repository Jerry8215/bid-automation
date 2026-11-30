# Task desk

New Workana tasks, client sign-ins and your clients, on one dashboard. It never sends bids or
messages, and the dashboard itself never connects to Workana.

```
 VPS: clean Chrome (no account)            Vercel + Supabase
┌───────────────────────────┐   tasks   ┌──────────────────────────┐
│ Task_monitoring extension │ ────────▶ │ dashboard + Postgres     │ ◀──▶ you (PC / phone)
│ finds tasks, sends alerts │           │ tasks, clients, accounts │
└───────────────────────────┘           │ sign-ins, settings       │
 Each account's own browser             │                          │
┌───────────────────────────┐ sign-ins  │                          │
│ Client Watcher extension  │ ────────▶ │                          │
│ sees who signs in, alerts │ ◀──────── │                          │
└───────────────────────────┘ settings  └──────────────────────────┘
```

| Part | What |
|---|---|
| `backend/` | Vercel project: API function, dashboard, Postgres |
| Task_monitoring (separate extension) | Finds new tasks, sends Windows, Telegram or Slack alerts, and sends the tasks here |
| Client Watcher (separate extension) | Finds out when a client signs in, shows an alert, and reports here. Its settings are managed here |

**About Client Watcher:** it never sends bids or messages, but it runs in a browser logged in
to a Workana account and reloads pages by itself. That is automated activity on the account,
so it has some risk. A longer time between checks and fewer pages lower the activity. Syncing
with the dashboard adds no requests to Workana, but **Check now** does.

## Deploy to Vercel

1. <https://vercel.com/new> → import the **private** GitHub repository. Set **Root Directory**
   to `backend` and the framework preset to **Other**. Leave the build settings empty.
2. **Database:** project → **Storage** → **Create Database** → **Supabase** (free plan), and
   connect it to the project. This sets `POSTGRES_URL`. Any other Postgres works too: put its
   connection string in `DATABASE_URL` (for Supabase, use the transaction pooler, port `6543`).
   The connection is encrypted. To also have the server's certificate checked, put the CA
   certificate in `DATABASE_CA_CERT`.
3. **Environment variables** (project → Settings → Environment Variables, for Production):

   | Key | |
   |---|---|
   | `ADMIN_TOKEN` | dashboard sign-in, 16 or more random characters |
   | `MONITOR_TOKEN` | pasted into the monitor's options, 16 or more random characters |
   | `POSTGRES_URL` or `DATABASE_URL` | the database, from step 2 |

   To make a random token:
   `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`
4. **Redeploy** so the variables take effect, then open the site and sign in with
   `ADMIN_TOKEN`. The tables are created on the first request.

Use the production address in the monitor, not a preview address. Preview addresses, and
production if Deployment Protection is on for it, are behind Vercel's login.

## Connect the monitor

In `chrome://extensions`, reload `Task_monitoring` (4.5.0 or later). In its **Options**, under
**Dashboard**, enter the site's address and the `MONITOR_TOKEN`, press **Save & test**, and
tick **Send new tasks to the dashboard**. Tasks from blocked countries are not sent. The
monitor's own alerts don't depend on the dashboard.

## Connect Client Watcher

Do this once for each account, in the browser signed in to it. No Vercel settings are needed.

1. Load or reload Client Watcher (4.1.0 or later) in `chrome://extensions`, then reload the
   open Workana tabs. Keep the inbox list open in a pinned tab.
2. On the dashboard: **Accounts** → **Connect**, and copy the code. It is shown only once.
3. Click the Client Watcher icon, paste the code under **Dashboard**, and press **Connect**.
   The first connection for an account keeps the settings that browser already uses.

Use a different code for each browser. A code can only report for its own account and get that
account's settings; the database keeps only a hash of it. **New code** stops the old one.
**Remove connection** only ends the link: that browser keeps checking until you switch it off there.

It reports sign-ins at once and its status every minute, and gets new settings at the same
time. It sends client names, project names, conversation links, how many conversations it
watches, when it last checked, its settings and its version. It never sends passwords, cookies
or messages. If the dashboard can't be reached, it keeps working with its last settings and
sends what it found later (up to the latest 50 sign-ins).

## Daily use

- **Overview**: today's numbers, the latest tasks, clients by stage, and the last 14 days.
- **Tasks**: the latest 100 tasks. Search them, read the description, open one on Workana, or
  press **Add to clients** to fill in the Add client form. Nothing is saved until you press
  **Add client**. The number in the menu is how many are new since this browser last showed
  the Tasks page.
- **Sign-ins**: who was online at the last check, the latest 100 sign-ins that caused an alert,
  and **Check now**. Add a client from here, or open the matching client record.
  **Open on Workana** uses whichever account your current browser is signed in to.
- **Clients**: a stage, notes, follow-up date, price and timeline for each client. Search by
  name, project, country or notes. The menu shows how many follow-ups are due. You add
  clients and change their stages yourself.
- **Accounts**: your Workana accounts, and each one's Client Watcher: connection, on/off switch
  and settings. No logins or passwords are stored. Deleting an account keeps its clients and
  sign-ins, and ends its Client Watcher connection.
- **Alerts** (in the menu): a Windows alert when a client signs in, a new task arrives, or a
  Client Watcher stops, while the dashboard is open in a tab. With the tab in the background it
  can take a minute or more. A sign-in alert closes when you click it or after **Alert closes
  after** (5 minutes by default). For alerts when the dashboard is closed, use each extension's own.

## Upgrading from the version that sent bids

Remove the **Workana Bid Sender** extension from every browser. The server no longer has
anything for it. The database updates itself and nothing is deleted: tasks, clients and
accounts stay, and each sent proposal is copied to its client. The old `bids` table, and the
bidder tokens and prompts in `accounts`, stay in the database, but the dashboard doesn't use
them. `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are no longer used, so remove them.

## Run it locally / tests

```
cd backend
npm install
copy .env.example .env     (fill in ADMIN_TOKEN and MONITOR_TOKEN)
npm run dev                -> http://localhost:8787
npm test
```
