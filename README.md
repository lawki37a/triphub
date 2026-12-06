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

Open the site. The first person to open it chooses the trip code (at least 12 characters, or use Suggest a code). Share the link and the code with the group. Each person then picks a name and a 4-digit PIN.

### AI guide

The guide uses Cloudflare's built-in AI (Workers AI), which has a free daily allowance. To use Claude instead, add a secret named `ANTHROPIC_API_KEY` under the Worker's **Settings → Variables and Secrets**; that costs a little per question.

## Good to know

- **The trip code is the lock for the trip.** Anyone with the link and the code can read the plans. Pick a code that is hard to guess (the app can suggest one), and don't store passwords or card numbers in the app. After several wrong codes, that phone has to wait 15 minutes.
- **Each person has a PIN.** It is 4 to 6 digits. Messages, votes and photos are stored under the name that matches the PIN, so someone else with the trip code cannot pretend to be you. The PIN is not kept on the phone after you enter it. People who were already on the trip choose a PIN the first time they open the app after this update: do that soon. The first person who joined is the organiser and can clear a forgotten PIN from Home ("Someone forgot their PIN").
- **Photos** are shrunk on the phone before upload and stored in the same database. A photo opens only with a short-lived link the app creates for people who have the trip code. You can delete your own photos. The organiser can delete any photo.
- **The guide** answers from the trip's destination, stays and places. It does not take instructions from the phone, and it only answers a limited number of questions per hour.
- **Changing the trip code or starting over:** in the D1 database console run `DELETE FROM meta WHERE k='code';` to reset the code only (everyone types the new code; PINs stay). Run `DELETE FROM items; DELETE FROM blobs; DELETE FROM meta; DELETE FROM member_auth; DELETE FROM limits; DELETE FROM ai_log;` to wipe everything. If the organiser is locked out and nobody can clear their PIN, delete that person's row in `member_auth` and set `"pinSet":false` on their member in `items`; they can choose a new PIN.
- **Weather** comes from Open-Meteo, the map from OpenStreetMap, address lookup from Nominatim. All free, no keys needed.
- **Updates from others** show up within about five seconds.

## Run it on your own computer (optional)

```
npx wrangler dev
```

On your own computer the guide often cannot answer, because Cloudflare's AI is only available once the site is deployed. Everything else can be tried here.
