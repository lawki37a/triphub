# TripHub

One web app for a group trip: flights, stays, agenda, group chat, polls, corvee (chores), shared budget, places with a map, photos, live weather and an AI guide. Everyone opens the same link on their phone and gets in with a trip code. No accounts.

## What is in this repo

| Path | What it is |
| --- | --- |
| `public/index.html` | The whole app screen (what you see on the phone) |
| `functions/api/[[path]].js` | The small server part: saves and loads the trip data |
| `public/icon.svg`, `public/manifest.webmanifest` | Icon and settings for "Add to Home Screen" |

Data is stored in a Cloudflare D1 database. The tables are created automatically the first time the app is opened.

## Put it online with Cloudflare Pages

The names of buttons in the Cloudflare dashboard change now and then; the steps stay the same.

### 1. Connect the repo

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
2. Pick the `triphub` repo.
3. Build settings: leave **Build command** empty, set **Build output directory** to `public`.
4. Save and deploy. You get an address like `triphub.pages.dev`.

From now on every change pushed to GitHub goes live automatically.

### 2. Create the database

1. Dashboard → **Storage & Databases** → **D1** → **Create database**.
2. Name it `triphub`. Nothing else to fill in.

### 3. Connect the database to the app

1. Open the `triphub` Pages project → **Settings** → **Bindings** → **Add** → **D1 database**.
2. Variable name: `DB` (capital letters, exactly this). Database: `triphub`.
3. Go to **Deployments** and **Retry deployment** on the latest one, so the setting takes effect.

Open the site. The first person to open it chooses the trip code. Share the link and the code with the group.

### 4. Switch on the AI guide (optional)

Pick one:

- **Cloudflare's built-in AI (free allowance):** Settings → Bindings → Add → **Workers AI**, variable name `AI`.
- **Claude:** Settings → Variables and Secrets → add a secret named `ANTHROPIC_API_KEY` with your Anthropic API key. This costs a little per question.

Redeploy afterwards, as in step 3. Without this step everything else works; the guide just says it is not switched on.

## Good to know

- **The trip code is the only lock.** Anyone with the link and the code can read and change everything. Pick a code that is hard to guess, and don't store passwords or card numbers in the app.
- **Photos** are shrunk on the phone before upload and stored in the same database. Anyone who has the exact address of a photo can open it without the code.
- **Changing the trip code or starting over:** in the D1 database console run `DELETE FROM meta;` to reset the code only, or delete the database and create a new one to wipe everything.
- **Weather** comes from Open-Meteo, the map from OpenStreetMap, address lookup from Nominatim. All free, no keys needed.
- **Updates from others** show up within about five seconds.

## Run it on your own computer (optional)

```
npx wrangler pages dev public --d1 DB=triphub
```
