# TripHub: notes for Claude

Group travel app for one trip at a time (first trip: Bali, 15 July to 5 August 2027).
The owner is not technical: explain in simple words, never show code or screenshots, ask before every change, one step at a time.
Trip facts and open items live in the claude.ai project doc `Trip-context.md`, not here. Update that doc after each change.

## How it is built
- `public/index.html`: the whole phone screen (HTML, CSS, JS in one file, no build step, no framework).
  Libraries from CDNs: Google Fonts (Barlow), Leaflet 1.9.4 for the map.
- `src/worker.js`: Cloudflare Worker. Serves `/public` and the API under `/api/*`.
- `wrangler.jsonc`: bindings. `DB` = D1 database `triphub` (id d732bafb-6fa8-41ea-afd5-3d48c23391d0), `AI` = Workers AI, `ASSETS` = `/public`.
- Outside services called from the phone: Open-Meteo (weather, geocoding), Nominatim (address to map pin), OpenStreetMap tiles.

## Data model (D1)
- `meta(k,v)`: `code` = SHA-256 of the trip code.
- `items(col,id,data,upd,del)`: every record is a JSON document in a collection. Deletes are soft (`del=1`) so other phones sync them.
  Collections: trip (doc `main`), members, flights, stays, chat, polls, chores, expenses, places, photos, events, daynotes (id = date).
- `blobs(id,type,data,ts)`: photos, shrunk on the phone to about 1600 px JPEG, max about 1.9 MB.
- Tables are created by the Worker on first request (`init`). No migrations tool.

## API
All routes except `/api/state`, `/api/setup` and `GET /api/photos/<id>` need header `x-trip-code`.
- `GET /api/sync?since=<ms>`: changed items since a time. Phones poll every 5 s.
- `POST /api/items/<col>/<id>` body `{data, merge}`: write (merge = JSON patch into existing).
- `DELETE /api/items/<col>/<id>`
- `POST /api/photos` (raw image body) → `{id}`; `DELETE /api/photos/<id>`
- `POST /api/ai` `{system, messages}` → `{text}`. Uses Claude if secret `ANTHROPIC_API_KEY` is set, else Workers AI.

## Identity
No accounts. The phone stores the trip code and a member id in localStorage. A member is a doc in `members` with a nickname.

## Deploy
Push to `main` on GitHub → Cloudflare Workers Builds runs `npx wrangler deploy` automatically. Nothing else to do.
Test locally first: `npx wrangler dev` (needs wrangler 4), then click through at phone width (390 px).

## Rules
- Phone first, works with bad signal (shows last loaded data), fast.
- Never store private data: passport numbers, payment details. The trip code is the only lock.
- Escape every user value before it goes into HTML (`esc()` in index.html).
- Show times with time zones where it matters (Bali is UTC+8).
- Keep trips separate so the app can be reused (not done yet: today one database = one trip).
