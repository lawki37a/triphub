# TripHub: notes for Claude

Group travel app for one trip at a time (first trip: Bali, 15 July to 5 August 2027).
The owner is not technical: explain in simple words, never show code or screenshots, ask before every change, one step at a time.
Trip facts and open items live in the claude.ai project doc `Trip-context.md`, not here. Update that doc after each change.

## How it is built
- `public/index.html`: the whole phone screen (HTML, CSS, JS in one file, no build step, no framework).
  Libraries from CDNs: Google Fonts (Inter), Leaflet 1.9.4 for the map.
- `src/worker.js`: Cloudflare Worker. Serves `/public` and the API under `/api/*`.
- `wrangler.jsonc`: bindings. `DB` = D1 database `triphub` (id d732bafb-6fa8-41ea-afd5-3d48c23391d0), `AI` = Workers AI, `ASSETS` = `/public`. `previews` is an empty block so pull-request preview builds can run without pointing at the live database.
- Outside services called from the phone: Open-Meteo (weather, geocoding), Nominatim (address to map pin), OpenStreetMap tiles.
  Place names can clash ("Bali" is also a town in India), so both the phone and the Worker ask Open-Meteo geocoding for 10 results and pick with `pickPlace`: the country typed after the comma in the destination, then islands/regions (ISL, ADM1, …), then largest population. Keep the two copies the same.

## Data model (D1)
- `meta(k,v)`: `code` = PBKDF2-SHA256 of the trip code (`pbkdf2$10000$<salt>$<hash>`, password string `triphub:` + code). A leftover unsalted SHA-256 (`triphub:` + code) still matches once, then is replaced with PBKDF2. `secret` = HMAC key for trip tokens, member tokens and photo signatures. 10,000 iterations, so one check stays under the free plan's ~10 ms CPU limit (100,000 took ~16 ms); wrong-try lockouts limit guessing. Changing the count makes stored codes and PINs stop matching.
- `items(col,id,data,upd,del)`: every record is a JSON document in a collection. Deletes are soft (`del=1`) so other phones sync them.
  Collections: trip (doc `main`), members, flights, stays, chat, polls, chores, expenses, places, photos, events, daynotes (id = date).
  Time zones: flight `dep`/`arr` are typed as local time at that airport (`YYYY-MM-DDTHH:MM`); `depTz`/`arrTz` hold an IANA zone (e.g. `Europe/Amsterdam`, `Asia/Makassar`) from the list `TZS` in index.html. Trip doc `tz` = destination zone; the phone's `today()` (countdown, Day X, agenda) and the guide's local time use it. No zone = old behaviour (phone clock), shown as "time zone not set".
  Member docs hold `nick`, `ts`, `role` (`admin` = organiser, the earliest member, else the first to join) and `pinSet`. Never the PIN.
- `blobs(id,type,data,ts,owner)`: photos, shrunk on the phone to about 1600 px JPEG, max about 1.9 MB. `owner` is the uploader's member id (added with `ALTER TABLE` when an older database has no such column).
- `limits(k,n,t)`: failed trip-code and PIN attempts, per IP and per member. No KV binding.
- `member_auth(id,pin,ver)`: salted PBKDF2 of `pin:` + the PIN, and a version that drops old member tokens when the PIN is reset.
- `ai_log(member,ts)`: AI guide uses in the last hour.
- Tables and the `blobs.owner` column are created by the Worker on first request (`init`). No migrations tool. Safe to run against the existing database.

## API
`/api/state` and `POST /api/setup` are open. Setup accepts a code of 12–80 characters with a letter, and a digit unless it is at least 20 characters. Obvious passwords are rejected.
Everything else needs a trip token (`x-trip-token`, from `GET /api/check` or setup) or, if there is no token yet, header `x-trip-code`. A wrong code is counted per IP (`cf-connecting-ip`): 8 failures in 15 minutes, then `429 locked` with `retry` seconds. A correct code clears the count and, if the stored hash was still SHA-256, rewrites it as PBKDF2.
Writes, photo upload/delete and the AI guide also need `x-member-token` from `POST /api/join` or `POST /api/claim`.
- `GET /api/sync?since=<ms>&tickets=1`: changed items since a time. Phones poll every 5 s. `tickets=1` adds a 2-hour signature for each photo. Member docs are scrubbed of any PIN-like fields before they are sent.
- `POST /api/items/<col>/<id>` body `{data, merge}`: write, as the signed-in member. `members` cannot be written here. Chat `by`, poll votes and place likes are kept to that member. Chat and photo deletes are the author or the organiser only.
- `POST /api/join` `{nick, pin}` and `POST /api/claim` `{id, pin}`: PIN is 4–6 digits. Claim on a member with no PIN yet sets it (so people already on the trip can lock their name). Wrong PINs lock after 5 tries from one IP, or 8 tries on that name, for 15 minutes.
- `POST /api/members/reset-pin` `{id}`: organiser only. Clears the PIN so that person can choose a new one.
- `POST /api/photos` (raw image body) → `{id}`; `DELETE /api/photos/<id>` by the uploader or the organiser.
- `GET /api/photos/<id>?e=<exp>&s=<sig>`: the signature is for that photo only. No trip code on the URL.
- `POST /api/ai` `{question, history}` or `{purpose:"ideas"}` → `{text}`. A body that contains `system` or `messages` is `400 bad_prompt`. Question and each history line are capped at 1200 characters, history at 6 lines. 12 questions per member per hour, 80 per trip per hour (`429 slow_down`). The instructions are built on the server from the trip, stays, places, today's date and live Open-Meteo weather for the destination (4 s wait, left out if it fails). The reply is `{text, by}`; `by` is `gemini` or `backup`, and the phone adds a short note when the backup answered. Gemini waits at most `GEMINI_WAIT_MS` (default 12 s) before falling back; the failure reason (status code plus Google's short message, or timeout) is written to the Worker log and saved in `meta` key `ai_last_error` (JSON: at, model, why) so it can be read with a D1 query. Order: Gemini if secret `GEMINI_API_KEY` is set (model `GEMINI_MODEL`, default `gemini-flash-lite-latest` (the fast Flash-Lite; set `GEMINI_MODEL` to `gemini-flash-latest` for the bigger Flash); thinking level `GEMINI_THINKING`, default `low` for speed, not `minimal` because the newest Flash rejects it; a 400 is retried once without the thinking setting; paid tier needed for EU users; on a 503 (busy) or 429 it retries once at once with the other Gemini model (Flash-Lite <-> Flash); on any other Gemini error it falls through), then Claude if secret `ANTHROPIC_API_KEY` is set, else Workers AI (Llama 3.3 70B).

## Identity
No accounts. The phone stores the trip code, a trip token, a member id and a member token in localStorage. The PIN is not stored; it is sent only when joining or claiming a name. The organiser is `role: admin` on the member doc.

## Deploy
Push to `main` on GitHub → Cloudflare Workers Builds runs `npx wrangler deploy` automatically. No new binding. The first request adds the new tables and the `blobs.owner` column. People already on the trip choose a PIN the next time they open the app. The earliest member becomes the organiser.
Test locally first: `npx wrangler dev` (needs wrangler 4), then click through at phone width (390 px).

## Rules
- Phone first, works with bad signal (shows last loaded data), fast.
- Never store private data: passport numbers, payment details. The trip code is the lock for the trip. The PIN only stops someone with that code from speaking or voting as another person.
- Escape every user value before it goes into HTML (`esc()` in index.html).
- Show times with time zones where it matters (Bali is UTC+8).
- Keep trips separate so the app can be reused (not done yet: today one database = one trip).
