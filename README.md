# Wind for Blowup

Turns your inflatable decorations off before high wind arrives.

A free Cloudflare Worker checks the 15-minute wind forecast for your home
(Open-Meteo) every 5 minutes. When sustained wind is forecast to reach 20 mph or gusts 30 mph, it switches
your Govee smart plug off 30 minutes beforehand (or straight away if it is already
that windy) and sends a push notification to your phone. It also switches off right
away when the current gust is over 25 mph on two checks in a row. When the wind has
passed, it turns back on the plugs it turned off and tells you. Plugs that were
already off before the wind stay off.

The same Worker serves a dashboard: current wind, the forecast being watched,
whether the plug is on, a 7-day history and an activity log. Its **Refresh** button
runs a new check on the spot (at most once a minute). Under **Controls** you can
change the limits, switch either rule on or off, and turn the inflatables on once the
wind has died down.

## What you need

- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account.
- A Govee API key: Govee Home app > Profile > Settings > **Apply for API Key**.
- An iPhone (iOS 16.4 or newer) or Android phone for alerts. Optionally the
  [ntfy](https://ntfy.sh) app as a second alert channel.
- [Node.js](https://nodejs.org) 20.12 or newer on your PC, for setup and deploying.

## Setup

1. **Install the tools:** `npm install`
2. **Fill in `.env`** (copy `.env.example`): `LATITUDE`, `LONGITUDE`, `GOVEE_API_KEY`,
   and optionally a long, hard-to-guess `NTFY_TOPIC` that you subscribe to in the ntfy app.
   Then run `npm run push-keys` to add the app alert keys and an alert code.
   `.env` is git-ignored; never commit it.
3. **Find your plug:** `npm run devices`, then copy the `SKU|DEVICE_ID` value of the
   inflatable plug into `GOVEE_DEVICES` (several plugs: separate with commas).
4. **Test locally:** `npm run test-notify` should buzz your phone, and
   `npm run dry-run` prints the wind and what the monitor would do, switching nothing.
5. **Sign in to Cloudflare:** `npx wrangler login`
6. **Create the database:** `npx wrangler d1 create wind-watch`, and put the
   `database_id` it prints into `wrangler.toml`.
7. **Deploy:** `npm run deploy`. Note the `https://wind-watch.<name>.workers.dev`
   address it prints: that is your dashboard.
8. **Add your private settings:** `npx wrangler secret bulk .env`. They are stored
   encrypted by Cloudflare and are never shown on the dashboard.
9. **Link notifications to the dashboard:** put the dashboard address in
   `STATUS_PAGE_URL` in `wrangler.toml` and deploy again.

The first scheduled check runs within 5 minutes; tap **Refresh** to run one now.

## Install on your iPhone

1. Open the dashboard address in **Safari**, tap **Share**, then **Add to Home Screen**.
2. Open **Wind Watch** from the Home Screen. Under **Phone alerts**, enter the
   `PUSH_CODE` from `.env` and tap **Turn on alerts**, then **Allow**.
3. Tap **Send a test alert**.

Alerts then arrive like any app's notifications, and tapping one opens the app. Do
this on each phone that should get alerts (up to 10). The code stops strangers who
find the address from signing up for your alerts.

## Controls in the app

Enter the `PUSH_CODE` once under **Controls** (turning on alerts also saves it on that
phone). **Save settings** takes effect at once, without a deploy, and is used instead
of the matching values below; the all-clear levels are then 3 mph under each limit.
**Turn inflatables on** works only when the monitor is not holding them off and gusts are not over the repeated gust limit.

## Lock Screen widget

Install the free **Scriptable** app, then on your iPhone open
[scripts/lockscreen-widget.js](scripts/lockscreen-widget.js) here on GitHub, tap
**Raw**, select all and copy. In Scriptable tap **+**, paste, name it **Wind Watch**.
Then long-press the Lock Screen, **Customize** > **Lock Screen** > tap the widget
area > **Scriptable**, add a widget, tap it and choose the **Wind Watch** script.
It shows gusts, wind, status and whether the plug is on, refreshing about every
5-15 minutes (iOS decides exactly when).

## Settings (`wrangler.toml`, `[vars]`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `SUSTAINED_THRESHOLD_MPH` | 20 | Sustained wind that counts as high wind (empty: gusts only) |
| `GUST_THRESHOLD_MPH` | 30 | Gust speed that counts as high wind |
| `LEAD_MINUTES` | 30 | Switch off this long before the high wind is forecast |
| `RESUME_BELOW_SUSTAINED_MPH` | 17 | Wind counts as passed once the current sustained wind is below this... |
| `RESUME_BELOW_MPH` | 27 | ...and current gusts are below this (or below `RECORDED_GUST_MPH`, if lower and that rule is on) |
| `RECORDED_GUST_RULE` | on | Also switch off right away for high current gusts on several checks in a row |
| `RECORDED_GUST_MPH` | 25 | The current gust must be over this... |
| `RECORDED_GUST_CHECKS` | 2 | ...on this many checks in a row (1 to 12) |
| `AUTO_TURN_ON` | on | After the all-clear, turn back on the plugs this program turned off |
| `LOOKAHEAD_HOURS` | 3 | How far ahead to read and show the forecast |
| `CALM_CHECKS` | 2 | Good checks in a row, about 5 minutes apart, before the all-clear (1 to 12). Later forecast wind does not delay it, unless it is due within `LEAD_MINUTES` |

Change a value, then `npm run deploy`. Values saved in the app win over these. The check frequency is `crons` in the same file.

## Notifications you can get

| Message | Meaning |
| --- | --- |
| High wind: inflatables turned off | The plug was switched off |
| High wind expected, or High gusts | It is or will be windy; the plug was already off |
| Inflatables turned off again | The plug was turned on during the wind and was switched off again |
| Wind has passed: inflatables back on | The all-clear; the plug was turned back on |
| Wind has passed | The all-clear; the plug was not switched, turn it on when you choose |
| Could not turn inflatables back on (urgent) | The plug did not respond; it is retried for up to an hour |
| Could not turn inflatables off (urgent) | The plug did not respond; turn it off yourself |
| Wind monitor cannot get the forecast (urgent) | You are unprotected until it recovers |

Alerts go to every phone with app alerts on, and to ntfy if `NTFY_TOPIC` is set.

Failure alerts are sent once per outage, not every 5 minutes.

## Commands

```
npm test              run the tests
npm run devices       list Govee devices
npm run test-notify   send a test notification through ntfy
npm run push-keys     add app alert keys and an alert code to .env
npm run dry-run       one check that switches nothing and notifies nobody
npm run deploy        publish to Cloudflare
npx wrangler tail     watch the live Worker's logs
```

No runtime packages: the Worker uses only the platform's built-in APIs.

## How it is built

- `src/monitor.js`: the rules (when to switch off, when it is all clear, when to switch back on).
- `src/weather.js`, `src/govee.js`, `src/notify.js`: Open-Meteo, Govee, ntfy and app alerts.
- `src/webpush.js`: Web Push (encryption and VAPID signing) with built-in WebCrypto.
- `src/app.js`: saved state in Cloudflare D1, the dashboard's data, the Refresh check, and the app's controls.
- `src/index.js`: Cloudflare entry point (5-minute cron and web requests).
- `public/index.html`: the dashboard; `public/sw.js` shows app alerts and keeps it working offline.

## Known limitations

- **Forecasts are not measurements.** A sudden local gust the forecast missed will
  not be caught. The "current gust" is also Open-Meteo's estimate for your location, not
  a sensor at your house, and it is updated about every 15 minutes, so two checks in a
  row often see the same reading. Stake and tether as usual.
- **While the plug is being held off, it is switched off again if you turn it on.**
  To override, raise the limit that is holding it, under **Controls**.
- **If the forecast service is down, nothing is switched.** You get an urgent
  notification instead.
- **The dashboard address is public** (it shows wind numbers and plug on/off only,
  no location, keys or device IDs), and anyone with it can tap Refresh. That only
  runs a check, at most once a minute, by the same rules as the scheduled ones. Changing
  settings or turning the plug on needs the `PUSH_CODE`.
- Speeds are in mph only.
