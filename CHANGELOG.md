# Changelog

Every EVBook release, newest first. Upgrade steps are under each version's **Upgrading**; see [docs/updating.md](docs/updating.md) for how to update.

## 0.27.0 — 2026-12-22

### New

- **See your tyres on a 3D car.** The Tyres tile on Health now draws the car in outline, with each tyre in the colour of its status and a line to its reading. Drag to turn it and double-click to put it back. If your device asks for reduced motion, it stands still until you drag it.

### Changes

- **The Docker image now runs on Bun 1.5.** Nothing to change on your side.

### Upgrading

- No new migrations and no manual steps. You can go back to 0.26.1 at any time.
- If you deploy from a checkout, the docs now ask for Bun 1.5 or newer (`bun upgrade`). Updates from Settings and Docker need nothing.

## 0.26.1 — 2026-12-16

### Fixed

- **Far fewer database reads in the background.** The check that fills in drives and charges EVBook didn't see now looks only at what's new since it last ran, ten minutes before. It used to reread a week of each car's history every time, which made up most of an idle install's database reads. That matters on Cloudflare's free plan, which allows 5 million rows read a day.

### Upgrading

- One new migration, `0023_event_end_indexes`, adds two indexes. It applies on the first request.
- The migration only adds, so the previous release still runs on the upgraded database if you need to go back.

## 0.26.0 — 2026-12-08

### New

- **See every drive on a route, not only their average.** On a wide screen, the Same route card on a drive's page and the Same place card on a charge's now draw each figure as a line of dots, one for each of the other drives or sessions (the 200 most recent). Where many fall on the same value the colour deepens, so the usual figure shows as the darkest stretch and this drive stands out against it.
- **Or see how a figure has changed over time.** Switch the card to **Over time** at its top right to follow each figure from the oldest drive to the newest. EVBook remembers which view you chose.
- **Point at a dot to see which drive it was.** A popup gives its date and all of its figures, and a click opens it.

## 0.25.1 — 2026-12-07

### Fixed

- **Real-world range for cars polled sparsely, such as a Volvo.** A drive that EVBook first saw already under way now starts at the battery level the car was parked at. It used to start at the drive's first reading, which on a Volvo was often near the end, so range read far too high: an EX30 showed 439 km instead of about 306 km. The start battery % on the drive and trip lists is corrected the same way.

## 0.25.0 — 2026-12-07

### New

- **See your car's real-world range.** The Statistics page has a new card showing how far the car actually goes on a full battery in each day, week, month or year. It works this out from the distance you drove and the battery percentage those drives used, so it includes the weather, heating and motorway driving. It sits beside the car's own rated range, and names your best and lowest periods.

## 0.24.0 — 2026-12-04

### New

- **See how a drive compares with the others on its route.** A drive's page now ends with the car's other drives from the same start to the same destination: by geo-fence where there is one, otherwise within 250 m. It shows consumption, duration, speed, energy, distance and outside temperature beside their average, how far apart they are, and where this drive ranks. The drives themselves are one click away, in a table you can sort.
- **See how a charge compares with the others at its place.** A charging session's page does the same for the other sessions at the same place: price per kWh, cost, average power, energy, duration, battery added and outside temperature.

## 0.23.1 — 2026-12-03

### Fixed

- **Connecting Claude, Codex, Kiro and other assistants that identify themselves by a URL.** On Cloudflare, EVBook could not read the description these apps publish about themselves, and it also turned away apps whose description lists a sign-in method EVBook does not use. Both stopped the connection at "This app is not registered with EVBook". Apps that register on the spot, such as Cursor, were not affected.

## 0.23.0 — 2026-12-03

### Changes

- **Turn the MCP server on in Settings.** The switch is now under Settings → Features, so trying it needs no redeploy or restart. Turning it off answers 404 on every MCP and sign-in address at once; connected apps come back when you turn it on again.

### Upgrading

- One new migration, `0022_mcp_setting`, adds the switch. It applies on the first request.
- The `MCP` variable is no longer read. If you set `MCP=true` for 0.22.0, the server is off after this update until you turn it on in Settings → Features, and you can remove the variable.

## 0.22.0 — 2026-12-03

### New

- **Ask an AI assistant about your car.** Claude, ChatGPT, Cursor or any other MCP client can read your logbook at `https://<your EVBook>/mcp`, after you sign in and approve it. It can only read, and never sees GPS tracks, coordinates or documents. It is off by default: set `MCP=true` to turn it on, then find the URL under Settings → Connected apps. See [docs/mcp.md](https://github.com/evbook/evbook/blob/main/docs/mcp.md).

### Fixed

- **A car that stopped being polled after an upgrade.** A car still waiting on a schedule the previous version left is now polled at once, and on Node every car is picked up again after a restart.

### Changes

- **A new Cars page.** Car accounts, each car's settings, import history and data health with the CSV export moved from Settings to Cars, above Settings in the More menu. Old `/settings#accounts` bookmarks open Settings.

### Upgrading

- One new migration, `0021_oauth`, adds the tables for connected apps. It applies on the first request.

## 0.21.0 — 2026-12-02

### New

- **Import a PostgreSQL backup.** Settings → Import accepts a plain `pg_dump` backup from another self-hosted car logger (`.sql` or `.bck`, gzipped or not). EVBook recognises the tables by their columns rather than their names, and replays the raw readings through its own logging, so drives, charges and sleep are worked out the same way as for a live car. A backup with several cars asks which car to import.

### Changes

- **A rewritten logging core.** The code that reads Tesla cars, decides when to poll, and records drives, charging sessions, sleep and software updates has been rewritten from scratch. Every make and both imports run through it. Your history and settings stay as they are, and the car is polled the same way. The few differences:
  - **Suspend means quiet.** "Suspend logging" now leaves the car completely alone for the whole suspend time.
  - **No wake from a blip.** A car that briefly reports itself online is no longer woken by the first read after an error or after the upgrade.
  - **Charges seen only in the range.** A charge that happened while a drive was out of reach is now recorded even when the drive had already timed out.
  - **Gentler on a database outage.** If the database stops accepting writes, the car is left to sleep, and logging picks up again within a minute after the database is back.
  - **Lighter on the free plan.** A poll now writes far fewer storage entries and database rows.
- **Backup imports from earlier versions** are listed under Settings → Import → Earlier imports, where each can still be deleted with everything it brought. New backup imports work like Tessie imports instead.
- **Exports cover one car.** Exporting your data now exports the selected car by default.

### Upgrading

- One new migration, `0020_earlier_imports`, relabels earlier backup imports. It applies on the first request.
- On its first poll after the upgrade, each car starts fresh. A car that's awake is read within about 15 seconds. A drive or charge the previous version left open is closed at its last reading.

## 0.20.0 — 2026-11-30

### New

- **Maps work without signal.** The installed app keeps the map tiles you have already seen, about 2,000 of them, so a map you opened once still draws in a car park or a dead spot.
- **Your own map tiles.** Set `MAP_TILE_URL` (an https address with `{z}`, `{x}` and `{y}`) and `MAP_TILE_ATTRIBUTION` to use a tile provider you have a key for, for example when OpenStreetMap throttles your instance.

### Fixed

- **Map tiles failing to load.** The maps load each tile once from OpenStreetMap's main tile server instead of spreading requests over three old addresses. That means fewer requests to OSM, which limits heavy users.

## 0.19.0 — 2026-11-30

### Changes

- **Disconnecting an account stops logging its cars.** Signing a Tesla account out or disconnecting Volvo switches its cars off, and connecting again switches them back on. A car you switched off yourself stays off.
- **Charges with no measured energy are left unpriced.** A Pleos charge, or a Škoda or Volvo one without a power reading, used to show only the session fee as if it had added 0 kWh. Existing ones are repriced.
- **Changing `APP_PASSWORD` signs out every session.**
- **Filters apply after a short pause**, rather than on every keystroke or slider movement.

### Fixed

- **Pages say when something failed to load**, instead of "No drives logged yet" or "0 km".
- **Addresses are filled in for old drives too.** The repair kept retrying the same few places the geocoder could not name, and never reached the drives behind them.
- **Charge costs stay right when you change a tariff**, even while an earlier repricing is still running. Costs imported from a database backup are kept on repricing (new imports only).
- **Moving or deleting a place** now always re-matches the drives and charges around it.
- **Imports** no longer write rows twice when a step is retried, keep the drives they overlap, and say "stopped" when cancelled.
- **Live logging:** a charge can no longer be opened twice, Tesla sign-ins and token refreshes no longer race each other, and a Volvo poll cut short by a rate limit keeps what it read.
- **The CSV export includes every row**; it stopped at 100,000.
- **Security:** fixed a path traversal in the Node server's file serving. Sign-in attempts from unknown clients now wait in turn. Uploaded documents must be the type they claim and are served under a strict content policy. `DEV_AUTOLOGIN` on Node only works from the same machine.
- **Volvo uses less of its API quota.** An endpoint nothing read is no longer polled.

### Upgrading

- **Migrations 0015–0019** apply on the first request. 0016 rebuilds the charge samples table, so that first request takes longer on a big database (three million rows took 1.4 s locally).
- **Everyone is signed out once** after the update.
- The migrations only add, so the previous release still runs on the upgraded database if you need to go back.

## 0.18.0 — 2026-11-28

### New

- **Links to Places where you need them.** Charges, charge detail, Statistics, Trips, Filters and the Overview now offer to name a spot the car keeps going to, or to set a price for a place that charged without one. The Overview shows a card suggesting your likely home while you have no places yet.

### Fixed

- **Average cost per kWh ignores unpriced charges.** A charge without a cost no longer counts as free and pulls the average down. Charges, Statistics and the charge map now divide by the energy of priced charges only, and Statistics says how many sessions the cost figures leave out.
- **Health efficiency figures.** Consumption per temperature band, charging losses and gross consumption no longer count sessions or drives that are missing a figure.
- **iPhone layout.** Tapping a field no longer zooms the page in, and Statistics, Trips and Health no longer run wider than the screen.

## 0.17.0 — 2026-11-28

### New

- **Hover the route for telemetry.** Pointing at the route on a drive's map shows the telemetry chart's popup for that spot, and the chart below highlights the same moment. On a phone, drag a finger along the route to scrub through the drive.

### Fixed

- **Six-digit odometer readings are no longer cut off.** Large chart labels are now written compactly (`120.5K` instead of `120500`), so the mileage chart no longer drops the leading digit.
- **Even chart labels.** Every chart axis now shows its numbers with the same decimals (`70.0, 72.5, 75.0` rather than `70, 72.5, 75`). Charts plotted by distance, battery % or mileage tick on round steps (`50, 60, 70, 80%`) instead of wherever the data started.

## 0.16.0 — 2026-11-24

### New

- **Sign-in throttling.** Repeated wrong passwords now lock out the address they came from, for a minute and doubling up to an hour. Where EVBook can't tell clients apart, it slows every sign-in down instead (up to eight seconds) and never locks anyone out. The sign-in screen says how long to wait.
- **Dashed gaps on the drive map.** Where the car reported no position for a while (a Volvo that only reports where a drive started and ended, or a tunnel), the map now draws a thin dashed line instead of a solid route, and says so under the map.

### Fixed

- **Trips home after a long stay away.** A stay of more than two days at the far end of a journey no longer leaves the way back open as one endless trip; it now ends when the car is back home.
- **Tesla token refresh goes only to Tesla.** The refresh token is sent only to `auth.tesla.com` or `auth.tesla.cn`, whatever the pasted access token claims.
- **Writes from other sites are refused.** A page on another origin (including a sibling subdomain) can no longer change anything using your session. Scripts that call the API are unaffected.

### Changes

- **Security headers.** Responses now forbid framing and MIME sniffing, send a stricter referrer policy, and carry a report-only Content Security Policy.

### Upgrading

- Migration `0014_login_throttle` adds a table for failed sign-ins; it applies on the first request.
- **Embedding stops working.** EVBook can no longer be shown in a frame, so a Home Assistant iframe panel or Webpage card will show an empty frame. Open it in its own tab instead.
- **On a VPS behind one reverse proxy** (Caddy, nginx, Traefik), set `TRUST_PROXY=true` so lockouts apply per address; without it sign-ins are only slowed down. Leave it unset behind Cloudflare's proxy or a Tunnel. See [docs/vps.md](https://github.com/evbook/evbook/blob/main/docs/vps.md).

## 0.15.0 — 2026-11-20

### New

- **Trip route coloured by speed.** A trip's map now colours the route from blue at a standstill to red at 120 km/h and over, with the same legend as a drive's map.

### Changes

- **Location card open on the overview.** The card on the car's map now opens when the page loads and shows the street address, also under a geofence name such as "Home". It no longer shows the coordinates (except when no address is known) or the heading.

## 0.14.0 — 2026-11-20

### New

- **Route density map.** The Drives page now shows where the filtered drives went as a heat map: every drive is drawn over the others, and a road glows brighter the more of them took it. It follows the same filters as the list.
- **Route coloured by speed.** A drive's map now draws the route from blue at a standstill to red at 120 km/h and over, with a legend in your unit of speed.

### Changes

- **No charging summary on the Drives map.** The density map replaces the "Route and charging" section, so the charging totals that sat under the old map are gone from the Drives page. Charging totals for any period are on the Charges page.

## 0.13.0 — 2026-11-19

### New

- **Hyundai, Kia and Genesis (Europe), beta.** EVBook can now read these cars through the Pleos Vehicle Data API, the makers' official API. Issue a personal key in Pleos Playground, pick the make in EVBook and paste the Client ID and Secret; every EV and plug-in car on the key is logged. Read-only. Pleos reports no charging power or energy, so a charge's energy stays empty. Not yet tested on a real car; see `docs/pleos.md`.

### Upgrading

- Migration `0013_pleos.sql` adds the Pleos keys table. It applies on the first request.

## 0.12.0 — 2026-11-19

### New

- **Škoda, beta.** EVBook can now read a Škoda through the MySkoda Public API. Paste the VIN and a MySkoda API key; EVBook checks the key with one read before saving it. It polls every 5 minutes while driving or charging and every 30 minutes when parked. Read-only. See `docs/skoda.md`.

### Fixed

- **Sheets close on a tap outside.** On a phone, tapping outside a sheet or dialog now closes it.
- **Wide tables stay inside their cards.** Geo-fences, Statistics, Charge detail and Trips no longer make the page wider than the screen.

### Upgrading

- Migration `0012_skoda.sql` lets accounts hold any make and renames the Volvo snapshot table so every make shares it. It applies on the first request. After it runs, rolling back to 0.11 leaves Volvo without its snapshot table.

## 0.11.0 — 2026-11-16

### New

- **MQTT.** When EVBook runs on Node (including Docker), it can send each car's current values to an MQTT broker for Home Assistant, Node-RED or anything else that reads MQTT. Turn it on in **Settings → MQTT**. It publishes only changed values, every 30 seconds, and makes no extra requests to the car. Every topic is listed in `docs/mqtt.md`. Not available on Cloudflare.

### Changes

- **The car card fits what your car can report.** A Volvo now shows odometer, charge limit and next service while parked or driving, rather than figures it can't fill. Wake, sleep, navigate and the Free supercharging setting appear only for cars that support them. A Tesla looks exactly as before.

### Upgrading

- Migration `0011_mqtt.sql` adds the MQTT settings. It applies on the first request.

### Thanks

- Thank you to @luechinger for the MQTT publisher (#24), tested live against a Tesla, an XC40 and a Mosquitto broker.

## 0.10.0 — 2026-11-15

### New

- **Where the car is.** Hover over the car's marker on the overview map, or click it to keep the card open. The card shows the place (your geofence name, or the street and town), the coordinate, and the heading and speed while the car is moving.
- **Volvo maintenance in Diagnostics.** A Volvo's card shows the distance and time to the next service. It also shows washer fluid, oil, coolant and brake fluid warnings and failed exterior lamps, but only while one is on. This adds four Volvo API calls an hour.
- **Volvo details.** A Volvo is now described the way a Tesla is, for example "2022 XC40 AWD". Settings lists its model, drive and power, pack, first registration, colour, seats and weight next to the VIN.

### Changes

- If you come back to an EVBook tab after more than two minutes away, the open page refreshes right away. Before, it waited for its next poll, or never refreshed at all on pages that don't poll.

### Thanks

- Welcome and thank you to @luechinger, whose first contributions brought both Volvo features in this release (#19, #22). They tested them against a real XC40 and wrote up what Volvo's API really returns in `docs/volvo.md`.

## 0.9.0 — 2026-11-13

### New

- **One Update button.** Settings → Version has a single **Update to x.y.z** button. With one-click updates set up, it asks once, starts your fork's deploy workflow and follows it. Without them, it walks you through the commands for where your instance runs (Cloudflare or your own server), each one a click to copy. Either way the page notices when the new version is live and offers a reload.
- **Dates beside the version.** Installed and Latest each show when that build was committed, with the short git revision on hover. A new **Updates** line says whether this instance installs its own updates.
- **Easier one-click setup.** `bun run setup --github-token` asks which repository deploys your instance, opens GitHub's token form with the permissions already filled in, and checks the token before it deploys. It also remembers the fork, so a later `bun run deploy` from the same folder keeps one-click updates working. See [docs/updating.md](https://github.com/evbook/evbook/blob/main/docs/updating.md#one-click-updates-cloudflare).

### Fixed

- An instance with update checks turned off no longer offers a release it had heard about earlier.
- Statistics names its periods in your own language and format, and chart axes no longer cut a date short.

### Changes

- Dates and times everywhere follow your browser's language and your account's time zone.

### Upgrading

- Migration 0010 is applied automatically on the first request.

## 0.8.0 — 2026-11-13

### New

- **Filter by how a drive or charge was recorded.** Drives and Charges have a new **Recorded** filter: logged live, reconstructed afterwards, or both.

### Changes

- **One car switcher on every page.** Each page that shows a car's data has the Overview's car switcher in its header, and every page follows the car you picked. Pages no longer mix cars, so the Car column, the car filter, "All cars" on Statistics and the separate pickers on Trips, History and Health are gone.

### Upgrading

- No new migrations and no manual steps.

## 0.7.0 — 2026-11-12

### New

- **Volvo support.** EVBook now logs a Volvo through Volvo's official API, read-only: it sends the car no commands. Connecting takes a free API key from the Volvo developer portal and your Volvo ID. Drives, charges, places, pricing and statistics work as they do for a Tesla. Charging sessions have not been checked against a real car yet. See [docs/volvo.md](https://github.com/evbook/evbook/blob/main/docs/volvo.md).
- **More than one account.** Add a second Tesla account, or a Volvo beside a Tesla, under **Settings → Car accounts → Add a car**. The card lists every account with its state and car count, and is where one is signed back in or disconnected.
- **Pick your make first.** The first-run screen asks which make you drive, then shows that make's connect steps.
- **A clearer setup screen.** A fresh install says which secret is missing, gives the command for where it runs (Cloudflare or your own server), and moves on by itself once the secrets are set.

### Changes

- A small trip glyph replaces the arrow between a drive's start and end, in the Drives list, on the drive page, the overview and Trips.
- A Volvo ID sign-in that has lapsed shows a notice on every page, as a Tesla API problem already did.

### Upgrading

- Migration 0009 is applied automatically on the first request.
- **Volvo on Cloudflare:** Volvo only answers callers in the markets it serves, and Workers call from US addresses. So calls to Volvo's API go through `volvo-api.evbook.app`, a pass-through the project runs in Germany that keeps no log. Set `VOLVO_API_HOST` to use a proxy of your own instead.
- **Volvo on your own server:** EVBook calls Volvo directly, so the server has to be in a market Volvo serves.

## 0.6.0 — 2026-11-11

### New

- **Import a database backup from a self-hosted logger.** Import a PostgreSQL `pg_dump` backup, plain or gzipped, from the import page or with `bun run import`. It brings drives with their tracks, charging sessions with costs, states, firmware updates, addresses and geofences. Only history from before EVBook's first reading of the car is imported. Re-importing replaces the previous import, and each import can be deleted.
- **Tyre pressure history.** The Health page shows each tyre's pressure against the recommended pressure, with charts over 7 days, 30 days or 12 months. A dot on Insights flags a tyre that needs attention. This adds no extra polling and never wakes the car.
- **Time-of-use tariffs.** A place can have dated prices with time windows (night rates, weekdays, seasons), read on the place's own clock, including across daylight-saving changes. When the data can't say when the energy flowed, the cost is shown as a range.
- **Honest times.** When a drive or charge began or ended while nothing was reading the car, the app now shows a time range instead of one time. Drives and charges that happened entirely out of sight, while the car was asleep or offline, are reconstructed from odometer and charge-level changes and marked *Reconstructed*.
- The car card shows the trim's marketing name.

### Fixed

- A drive that begins while the car is asleep now gets its true starting point. Existing drives are repaired automatically after the upgrade.

### Upgrading

Migrations 0004–0008 are applied automatically on the first request.

## 0.5.0 — 2026-11-10

### Changes

- **Your time zone by default.** A new install takes its time zone from your browser instead of showing everything in UTC. The Overview's state band names the zone its times are in. A zone you chose in Settings is left alone.
- **Bun toolchain.** Bun now installs, builds, tests and runs the Docker image. The Worker still runs on workerd. `package-lock.json` still ships, so the Install button in older forks keeps working.

### Upgrading

Migration 0003 is applied automatically on the first request.

## 0.4.0 — 2026-11-09

### Changes

- **No card needed to install.** Glovebox documents are stored in D1 by default, so a fresh install no longer needs R2, which Cloudflare enables only with a payment method on file. R2 is still used where it is enabled. Documents uploaded earlier stay where they are.
- **Deploys use the Cloudflare CLI (`cf`).** `npm run setup` sets the secrets and deploys in one step, so there's no more `wrangler login` or `secret put`. A re-run never replaces an existing `ENCRYPTION_KEY`.
- **Telemetry endpoint.** Opt-in telemetry now goes to the project's collector at telemetry.evbook.app. Telemetry is still off by default.

### Upgrading

Durable Objects are now declared with `exports` instead of `migrations`. Once 0.4.0 is deployed, Cloudflare rejects any earlier release on that Worker, so you can't roll back below 0.4.0. Your data, Durable Object state and secrets are kept. Migration 0002 is applied automatically on the first request.

## 0.3.13 — 2026-10-05

The first public release of EVBook: the digital book of your EV's life. It records drives, charging, battery health, costs and history for your Tesla, and you host it yourself on Cloudflare Workers or as a single Node process (Docker).

See the [README](https://github.com/evbook/evbook#readme) to install.
