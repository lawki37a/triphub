# TripHub

One web app for a group trip: flights, stays, agenda, group chat, polls, corvee (chores), shared budget, places with a map, photos, live weather and an AI guide. Everyone opens the same link on their phone and gets in with a trip code. No accounts.

## What is in this repo

| Path | What it is |
| --- | --- |
| `public/index.html` | The whole app screen (what you see on the phone) |
| `src/worker.js` | The small server part: saves and loads the trip data |
| `wrangler.jsonc` | Tells Cloudflare what the app needs: the database and the AI |
| `public/icon.svg`, `public/manifest.webmanifest` | Icon and settings for "Add to Home Screen" |

Data is stored in a Cloudflare D1 database called `triphub` (already created). The tables are made automatically the first time the app is opened.

## Put it online with Cloudflare

The names of buttons in the Cloudflare dashboard change now and then; the idea stays the same.

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Import a repository** (the Workers option, not Pages).
2. Pick the `triphub` repo. Keep the project name `triphub`, leave the build command empty, and keep the deploy command `npx wrangler deploy`.
3. Deploy. You get an address like `triphub.<your-name>.workers.dev`.

That is all: the database and the AI guide are connected through `wrangler.jsonc`. From now on every change pushed to GitHub goes live automatically.

Open the site. The first person to open it chooses the trip code. Share the link and the code with the group.

### AI guide

The guide uses Cloudflare's built-in AI (Workers AI), which has a free daily allowance. To use Claude instead, add a secret named `ANTHROPIC_API_KEY` under the Worker's **Settings → Variables and Secrets**; that costs a little per question.

## Good to know

- **The trip code is the only lock.** Anyone with the link and the code can read and change everything. Pick a code that is hard to guess, and don't store passwords or card numbers in the app.
- **Photos** are shrunk on the phone before upload and stored in the same database. Anyone who has the exact address of a photo can open it without the code.
- **Changing the trip code or starting over:** in the D1 database console run `DELETE FROM meta;` to reset the code only, or `DELETE FROM items; DELETE FROM blobs; DELETE FROM meta;` to wipe everything.
- **Weather** comes from Open-Meteo, the map from OpenStreetMap, address lookup from Nominatim. All free, no keys needed.
- **Updates from others** show up within about five seconds.

## Run it on your own computer (optional)

```
npx wrangler dev
```
