# garmin-claude-mcp

Connect your Garmin training data to Claude, and let Claude push structured workouts back to your watch. Free to run. No subscription.

Claude reads your recent activities and wellness data, designs a workout, and writes it to your intervals.icu calendar. Intervals.icu syncs it to Garmin Connect, and it lands on your watch.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kbaudour/garmin-claude-mcp)

## Why it works this way

Garmin's developer API is closed to individuals. Applications are approved for companies, and the program is currently suspended to new applicants. Unofficial libraries that log in with your Garmin password exist, but Garmin has broken them before by changing its auth flow.

Intervals.icu has an official Garmin partnership that predates the program closing. It already syncs both directions, including pushing planned workouts to your watch. It also has a documented API with a personal key. So Claude talks to intervals.icu, and intervals.icu talks to Garmin. Your Garmin password never leaves Garmin.

## What you need

- A Garmin device syncing to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account with Garmin connected under Settings > Integrations, and **"Upload planned workouts" turned on**
- Your intervals.icu API key and athlete id, both under Settings > Developer Settings
- A free Cloudflare account

If "Upload planned workouts" is off, everything below will work perfectly and nothing will ever reach your watch. Check it first.

## Setup

### Option 1: Deploy button

1. Click the button above. Cloudflare forks this repo to your GitHub, provisions the KV namespace and Durable Object, and prompts you for three secrets.
2. Fill in `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, and `MCP_PASSWORD`. Generate the password with `openssl rand -hex 32`.
3. Deploy. You get a URL like `https://garmin-claude-mcp.<subdomain>.workers.dev`.

### Option 2: Manual

```bash
git clone https://github.com/kbaudour/garmin-claude-mcp
cd garmin-claude-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD

npm run deploy
```

### Connect it to Claude

In claude.ai, go to Settings > Connectors > Add custom connector and enter your worker URL **with `/mcp` on the end**:

```
https://garmin-claude-mcp.<subdomain>.workers.dev/mcp
```

That path matters. OAuth discovery lives at the domain root, so login will succeed even with the wrong URL, then the connection fails afterward with "Couldn't connect to the server." If you hit that, delete the connector and re-add it with the `/mcp` path rather than editing the URL in place, so the stale registration is discarded.

You will see a password page. Enter your `MCP_PASSWORD`. Once connected on web, it works on mobile too.

## Tools

| Tool | What it does |
| --- | --- |
| `getRecentActivities` | Recent training history |
| `getWellness` | Sleep, HRV, resting HR, recovery signals |
| `listUpcomingEvents` | What is already on the calendar |
| `createWorkout` | Writes a structured workout, which syncs to Garmin |
| `updateWorkout` | Edits an existing planned workout |
| `deleteEvent` | Removes a planned workout |

## First prompt to try

```
Pull my wellness data for the last 7 days and my recent activities for the
last 14 days.

Based on what you see there, recovery, training load, how recent runs have
gone, design one run for tomorrow. Walk me through your reasoning before you
create it.

Then create it, and list my upcoming events so I can confirm it landed.
```

Then open Garmin Connect and check tomorrow's date.

## Push notifications

The Worker can also send native Web Push notifications to your phone, using
the intervals.icu data it already has access to:

| When (Europe/Madrid) | Notice |
| --- | --- |
| 07:30 | Recovery summary: sleep, HRV and resting heart rate |
| 07:30-11:00 | Low-recovery alert, only when HRV, resting HR or sleep is out of your normal range |
| 20:00 | Tomorrow's planned workout, or a rest-day note |
| Sunday 18:00 | Weekly review: cycling hours vs plan and fitness (CTL) trend |

Setup:

1. Generate a VAPID key pair: `npx @pushforge/builder vapid`
2. Store both halves as secrets and check the contact in
   `VAPID_SUBJECT` in `wrangler.jsonc` (change `PUSH_TIMEZONE` too if you are
   not in Europe/Madrid):

   ```bash
   npx wrangler secret put VAPID_PUBLIC_KEY
   npx wrangler secret put VAPID_PRIVATE_JWK
   npm run deploy
   ```

3. Open `https://garmin-claude-mcp.<subdomain>.workers.dev/notificaciones`
   on your phone, type your `MCP_PASSWORD`, and tap **Activar
   notificaciones**. Use **Enviar una de prueba** to check it arrives. On
   iPhone, add the page to the Home Screen first and open it from there.

Subscriptions are stored in the existing KV namespace under a `push:` prefix,
and a cron trigger runs every 30 minutes to send whichever notice is due.
Food, water and habits logged elsewhere are not visible to this Worker, so
there are no reminders based on those.

## The Wolf Race web app (phase 1: data and trust)

`/app` is the start of The Wolf Race as its own web app on this Worker,
replacing the Claude artifact piece by piece. Phase 1 is about trustworthy
data rather than new screens:

- Own data lives in Cloudflare D1 (`wolf-race`, schema in `migrations/`):
  settings, FTP history, daily snapshots, subjective log, and the base
  tables for food, water, habits and weight.
- One current FTP with a full change history. The intervals.icu eFTP is
  shown separately and never silently mixed in; until the FTP is confirmed
  in the app, zones are labelled provisional.
- Every external figure carries its source, the date of the data and the
  capture time. A cron snapshot stores each day's intervals.icu wellness
  rows in D1 so numbers cannot change without a trace.
- TSB is computed as CTL - ATL in the Worker, and the recovery score shows
  its formula and the weight of each signal.
- Subjective fields start empty; nothing is pre-filled with good values.
- `GET /api/export` downloads all own data as JSON.

Sign in at `/app` with the same `MCP_PASSWORD`. Apply schema changes with
`npx wrangler d1 migrations apply wolf-race --remote`.

Phase 2 adds the daily diary on the same page: food log with a 24-item
starter catalogue (per-100 g values with their source, editable, favourites,
manual entries; 0 kcal entries are rejected), water with quick-add and undo,
and editable habits. The daily target is the editable rest-day base plus the
real training burn already recorded in intervals.icu, with protein fixed per
kg, fixed fat and the rest as carbohydrate; the formula is shown in the app.
The 20:00 and Sunday push notices now include the day's diary summary.

Phase 3 adds the gym: routines A (legs and core), B (upper body and core)
and a no-equipment maintenance routine over a 31-exercise catalogue, set-by-set
logging with weight, reps, RIR and set type (warm-up, normal, drop, failure),
a backup exercise per slot, last-session preload with a progression suggestion
(+5 kg legs / +2.5 kg upper body when the rep range is completed with margin),
rest timers, weekly hard-set volume and 48 h fatigue by muscle group, estimated
1RM records (Epley), and a warning when a long ride is planned in the next two
days. Mobility does not count as strength. Ideas borrowed from GymMane,
openGym and Ironvellum; code written from scratch because those are GPL/AGPL.

Phase 4 adds training analysis and a module-based design. The app is split
into Hoy, Entreno, Comida, Gimnasio and Datos modules with a bottom navigation
bar instead of one long scroll, and charts are inline SVG with no libraries:
CTL/ATL/TSB and recovery trends over six weeks, planned vs done minutes per
day with compliance counted only up to today, seven-day intensity distribution,
durability of the latest long ride (power/HR decoupling between halves and
first vs last hour from intervals.icu streams), TSS per ride, macro donut,
14-day kcal trend and muscle-group volume bars. The gym module opens with a
front/back muscle map coloured by weekly hard-set volume, in the style of
GymMane and openGym; tapping a muscle shows its weekly volume, 48 h fatigue
and catalogue exercises.

Phase 5 adds the Carrera module and a screen-based structure like the
original app: each module has its own sub-screens (Hoy: Resumen, Cómo estoy,
Revisión semanal; Entreno: Semana, Durabilidad, Actividades; Comida: Hoy,
Agua y hábitos, Guía; Gimnasio: Mapa muscular, Sesión; Carrera: Resumen,
Ruta y ritmo, Avituallamiento, Material; Datos: FTP y zonas, Fuentes y
copia), so no screen is one long scroll. Carrera includes a countdown,
editable race data, pace scenarios with fuel and bottle totals, GPX upload
with the elevation profile computed in the browser, a fuelling plan with
sodium and caffeine, a practised-tolerance log with nothing pre-filled, and
a material checklist with night-ride redundancy.

The design now mirrors the original app: near-black background, flat cards,
amber accent, rounded header with countdown and connection pills, amber
module eyebrow with white pill sub-tabs, and a floating capsule bottom
navigation with line icons. Hoy gains a Coach screen backed by Workers AI
with today's recovery, load, diary, gym and race context, falling back to a
deterministic data summary if the model does not answer. Comida can estimate
a meal from a photo with a Workers AI vision model, always for confirmation
before logging. Entreno can send structured workouts to Garmin through
intervals.icu.

## Known issues and limits

- **Claude's free plan allows one custom connector.** This uses that slot.
- **The password page has no rate limiting and no CSRF token.** It is a single-user server behind a random 64 character password. Fine for that. Not production auth.
- **`updateWorkout` and `deleteEvent` are lightly tested.** The read tools and `createWorkout` are confirmed working end to end, watch included.
- **Token refresh over long periods is untested.** If the connector goes stale, reconnecting takes a few seconds.
- **Anyone with your worker URL sees the password page.** They cannot get further without the password, but the URL is not secret.

## Cost

$0/month. Cloudflare Workers free tier covers 100,000 requests per day. Intervals.icu's free tier includes Garmin sync. Durable Objects have been on the free tier since April 2025, so older guides saying otherwise are out of date.

## License

MIT
