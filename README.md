# UCSD Fencing Meet Tracker

A live scoreboard for UCSD NCAA fencing dual meets, built to use on a phone.

- **Meets** have a date and a name. Each meet holds **matches** against schools, separately for **men** and **women**; a team with no match in a meet shows as a **bye**.
- Scorekeepers tap **+ / −** for Saber, Foil and Épée. Every phone with the page open updates instantly.
- When a team reaches **14 wins**, every phone shows a win/loss alert with a short sound.
- **Seasons:** meets are grouped by NCAA season, July through June (a meet in Nov 2026 or Mar 2027 is in **2026–27**). The season picker filters the meet list and Results.
- **Results** lists every meet in the season by date, with each match's result and the season record for men and women.

**Live at https://tritonfencing.live** (also https://ucsd-fencing-tracker.jic-4c9.workers.dev).

Anyone with the link can watch. Changing anything needs the **scorekeeper passcode**.

## How it's built

Everything runs on Cloudflare's free plan as one Worker:

| Part | What it does |
| --- | --- |
| `public/` | The app itself (`index.html`), school logos, icons. Served as static files. |
| `src/worker.js` | The API, plus a Durable Object (`MeetHub`) that stores all meets and matches and pushes changes to every open phone over WebSockets. |
| `src/seed.json` | Results entered in the first version of the app. Loaded once, the first time the database starts empty. |
| `wrangler.jsonc` | Cloudflare configuration. |

## One-time setup in Cloudflare

1. In the Cloudflare dashboard, go to **Workers & Pages → Create → Import a repository**.
2. Connect GitHub if asked, and pick **SDFC26/ucsd-fencing-tracker**.
3. Keep the suggested settings (project name `ucsd-fencing-tracker`, deploy command `npx wrangler deploy`) and click **Create and deploy**.
4. When it finishes, open the Worker → **Settings → Variables and Secrets → Add**:
   - Type: **Secret**
   - Name: `SCOREKEEPER_PIN`
   - Value: the passcode your scorekeepers will type
   - Click **Deploy**.
5. Open the address Cloudflare shows (like `https://ucsd-fencing-tracker.<your-subdomain>.workers.dev`). That's the link to share.

From now on, every change pushed to the `main` branch on GitHub is deployed automatically.

**Look-alike addresses:** `tritonsfencing.live`, `www.tritonsfencing.live` and `www.tritonfencing.live` redirect to `https://tritonfencing.live` (see `REDIRECT_HOSTS` in `src/worker.js`). Each one must also be added to the Worker as a **Custom domain** (Production).

**Optional, your own address:** Worker → **Settings → Domains & Routes → Add → Custom domain** (the domain must be on your Cloudflare account).

## Using it

- **Spectators:** open the link. No account needed. On a phone, *Add to Home Screen* gives it an app icon.
- **Scorekeepers:** tap **Scorekeeper** at the top and enter the passcode. While a phone can change scores, a gold **Scorekeeper mode** bar shows under the tabs; tap **Exit** there to leave it. Scorekeeper mode also ends by itself after 3 hours without any change from that phone.
- **Change the passcode:** edit the `SCOREKEEPER_PIN` secret in Cloudflare and deploy. Phones signed in with the old passcode are asked to sign in again the next time they try to change something.
- After 10 wrong passcodes, that network is locked out for 10 minutes.

## Saving a copy of the results

Open `https://<your address>/api/state` to download every meet and match as JSON. The data lives in the Durable Object's storage on Cloudflare and survives redeploys.

## Working on it locally

```bash
npm install
```

```bash
cp .dev.vars.example .dev.vars
```

```bash
npm run dev
```

Then open http://localhost:8787. `.dev.vars` holds a local passcode and is never committed.

## Logos

School logos in `public/logos/` and the UCSD trident are trademarks of their schools. They're used here to identify teams; check with UCSD Athletics before promoting the site publicly.
