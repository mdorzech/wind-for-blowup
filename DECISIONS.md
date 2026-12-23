# Decisions log

| Date | Decision | Reason |
| --- | --- | --- |
| 2026-11-22 | Runs in the cloud on a free scheduler (GitHub Actions, every 15 min) | Owner's choice; nothing at home has to stay on |
| 2026-11-22 | Shut-off at 20 mph gusts, configurable | Owner's choice |
| 2026-11-22 | After wind passes: notify only, the owner turns things back on | Owner's choice |
| 2026-11-22 | Interface: CLI + status page + phone notifications | Owner's choice |
| 2026-11-22 | The Govee client has no "turn on" method at all | Makes "never switches on" a property of the code, not a convention |
| 2026-11-22 | Open-Meteo for forecasts | Free, no key, hourly gusts |
| 2026-11-22 | ntfy for push notifications | Free, no account; topic name is the only secret |
| 2026-11-22 | Python standard library only | Nothing to install or audit; fast scheduled runs |
| 2026-11-22 | State and status page force-pushed to a `status` branch | Scheduled runs are stateless; works in private repos; doubles as a Pages source |
| 2026-11-22 | Location, key, device IDs, topic are secrets; never written to status files or logs | Status branch may be public |
| 2026-11-22 | Resume level 3 mph under the threshold plus a 30-minute calm period | Stops repeated off/all-clear messages on borderline days |
| 2026-11-22 | Failure alerts once per outage | Reviewer condition; avoids a notification every 15 minutes |
| 2026-11-22 | Switch off 30 min before forecast high wind (configurable `lead_minutes`) | Owner's request; replaces "anywhere in next 3 h" |
| 2026-11-22 | 15-minute forecast steps; "high wind time" = first step at or above the threshold | Hourly steps too coarse for a 30-minute lead |
| 2026-11-22 | Once held, stay held while the threshold appears anywhere in the 3 h window | Avoids an all-clear between two gusty spells |
| 2026-11-22 | Repository public; wind check every 5 minutes; status page on GitHub Pages | Owner's choice; 30-min lead needs frequent runs, which exceed private free minutes |
| 2026-11-22 | Moved to Cloudflare Workers (cron every 5 min, D1 storage, dashboard on the Worker); GitHub runs tests only | GitHub's schedule never started for this repository; owner chose Cloudflare |
| 2026-11-22 | Refresh is open to anyone with the address, limited to one check a minute | A check can only turn the plug off; avoids putting keys on phones |
| 2026-11-22 | Rewritten in JavaScript; Python version removed | Workers run JavaScript; one implementation to maintain |
| 2026-11-22 | Forecast outage switches nothing | Not specified by the owner; simplest safe behaviour, documented as a limitation |
| 2026-12-22 | Shut-off at 20 mph wind or 30 mph gusts | Owner's choice |
| 2026-12-22 | Also off right away when the current gust is over 20 mph on two checks in a row, as a setting | Owner's request. Checks under 4 minutes apart count once, so Refresh taps cannot trigger it |
| 2026-12-22 | Turns back on by itself after the all-clear, and from a button; replaces "never switches on" | Owner's choice. Automatic turn-on covers only plugs seen on and switched off by the monitor |
| 2026-12-22 | While the two-check rule is on, the all-clear also needs gusts under its limit | Otherwise the plug would be turned on and straight off again |
| 2026-12-22 | Limits and rules editable in the app, stored in D1, protected by the existing `PUSH_CODE` | Owner's request; the address is public |
| 2026-12-22 | All-clear after 2 good checks in a row; replaces the 30-minute calm period and the calm 3-hour forecast | Owner's request. It still waits while high wind is due within the lead time, or the plug would go straight off again |
| 2026-12-22 | Repeated gust limit raised from 20 to 25 mph | Owner's choice, to stop on/off switching with gusts near 20 mph |
