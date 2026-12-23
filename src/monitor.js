// One wind check: read the forecast, decide, switch plugs off or back on, notify.
//
// The rules, in order:
//   1. Wind or gusts at their limit now, or forecast to reach it within the lead
//      time (default 30 minutes): hold the inflatables off. While that is
//      so, plugs found on are switched off on every run. High wind further
//      out than the lead time is shown on the dashboard only.
//   2. Repeated gust rule (optional): the current gust is over its own limit on a set
//      number of checks in a row (default 2): hold the inflatables off straight away.
//   3. While holding, once the current wind and gusts have been below the resume
//      levels on enough checks in a row (default 2). The forecast matters here only
//      through rule 1: the wind has passed. With automatic turn-on, switch back on the plugs
//      this program switched off, and only those; otherwise just tell the user.
//   4. Any failure (forecast, plug, notification) is reported, and alerts are sent
//      once per failure streak rather than on every run.

import { MAX_CHECKS } from "./config.js";
import { GoveeError } from "./govee.js";
import { NotifyError } from "./notify.js";
import { WeatherError, firstTimeWhere, peakGust, peakSpeed, peakTime } from "./weather.js";

// Checks closer together than this (someone tapping Refresh) count as one for the
// repeated gust rule; checks further apart than the maximum are not "in a row".
const STREAK_MIN_GAP_MS = 4 * 60 * 1000;
const STREAK_MAX_GAP_MS = 15 * 60 * 1000;
const TURN_ON_RETRY_MS = 60 * 60 * 1000; // keep trying a plug that does not answer for this long

export function newState() {
  return {
    hold: false,
    hold_since: null,
    calm_count: 0, // checks in a row that were good enough for the all-clear
    calm_at: null, // when the last of them was counted
    last_action: null,
    last_action_at: null,
    alerted: [],
    gust_count: 0, // checks in a row with the current gust over the repeated gust limit
    gust_at: null, // when the last of them was counted
    switched_off: [], // device IDs this program switched off and may switch back on
    turn_on_until: null, // the wind has passed; stop retrying the turn-on after this
  };
}

/** Saved state from an earlier run; anything missing or damaged falls back to a clean value. */
export function normalizeState(raw) {
  const state = newState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return state;
  state.hold = raw.hold === true;
  for (const key of ["hold_since", "calm_at", "last_action", "last_action_at", "gust_at", "turn_on_until"]) {
    state[key] = typeof raw[key] === "string" ? raw[key] : null;
  }
  for (const key of ["alerted", "switched_off"]) {
    state[key] = Array.isArray(raw[key]) ? raw[key].filter((k) => typeof k === "string") : [];
  }
  for (const key of ["gust_count", "calm_count"]) {
    if (Number.isInteger(raw[key]) && raw[key] > 0) state[key] = raw[key];
  }
  return state;
}

/** "7:00 PM" at the forecast location. */
export function localClock(date, offsetSeconds) {
  const local = new Date(date.getTime() + offsetSeconds * 1000);
  const h = local.getUTCHours();
  const m = String(local.getUTCMinutes()).padStart(2, "0");
  return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`;
}

const mph = (v) => Math.round(v).toFixed(0);
const one = (v) => Math.round(v * 10) / 10;
const iso = (d) => d.toISOString();

async function readPlugs(devices, plug, log) {
  const states = [];
  for (let i = 0; i < devices.length; i += 1) {
    try {
      states.push(await plug.isOn(devices[i]));
    } catch (err) {
      if (!(err instanceof GoveeError)) throw err;
      log.warn?.(`plug ${i + 1} state unavailable: ${err.message}`);
      states.push(null);
    }
  }
  return states;
}

/** Switch off every plug not known to be off, updating `states`. `mine` collects those that were on. */
async function switchOff(devices, plug, dryRun, states, mine, log) {
  let switched = 0;
  let failed = 0;
  for (let i = 0; i < devices.length; i += 1) {
    if (states[i] === false) {
      log.info?.(`plug ${i + 1} is already off`);
      continue;
    }
    if (dryRun) {
      log.info?.(`dry run: would switch off plug ${i + 1}`);
      continue;
    }
    try {
      await plug.turnOff(devices[i]); // sent even when the state is unknown
      switched += 1;
      // Only a plug seen on is turned back on later: it may have been off already.
      if (states[i] === true && !mine.includes(devices[i].device)) mine.push(devices[i].device);
      states[i] = false;
      log.info?.(`plug ${i + 1} switched off`);
    } catch (err) {
      if (!(err instanceof GoveeError)) throw err;
      failed += 1;
      log.error?.(`plug ${i + 1} could not be switched off: ${err.message}`);
    }
  }
  return { switched, failed };
}

/** Switch on the plugs this program switched off, updating `states` and `mine`. Returns how many failed. */
async function switchBackOn(devices, plug, states, mine, log) {
  let failed = 0;
  for (let i = 0; i < devices.length; i += 1) {
    const at = mine.indexOf(devices[i].device);
    if (at < 0) continue;
    try {
      await plug.turnOn(devices[i]);
      states[i] = true;
      mine.splice(at, 1);
      log.info?.(`plug ${i + 1} switched back on`);
    } catch (err) {
      if (!(err instanceof GoveeError)) throw err;
      failed += 1;
      log.error?.(`plug ${i + 1} could not be switched on: ${err.message}`);
    }
  }
  return failed;
}

/** Count checks in a row with the current gust over the repeated gust limit. True once there are enough. */
function countGust(cfg, state, gust, now) {
  if (!cfg.recordedGustOn || !(gust > cfg.recordedGustMph)) {
    state.gust_count = 0;
    state.gust_at = null;
    return false;
  }
  return addToStreak(state, "gust", now) >= cfg.recordedGustChecks;
}

/** Count this check in a streak ("gust" or "calm") and return its length. */
function addToStreak(state, name, now) {
  const count = `${name}_count`;
  const at = `${name}_at`;
  const gap = now.getTime() - Date.parse(state[at] ?? "");
  if (!state[count] || !(gap <= STREAK_MAX_GAP_MS)) {
    state[count] = 1;
    state[at] = iso(now);
  } else if (gap >= STREAK_MIN_GAP_MS) {
    state[count] = Math.min(state[count] + 1, MAX_CHECKS);
    state[at] = iso(now);
  }
  return state[count];
}

function endCalm(state) {
  state.calm_count = 0;
  state.calm_at = null;
}

/** "over 20 mph on 2 checks in a row" */
function gustRuleText(cfg) {
  const n = cfg.recordedGustChecks;
  return `over ${mph(cfg.recordedGustMph)} mph on ${n === 1 ? "one check" : `${n} checks in a row`}`;
}

/** Gusts must stay below this for the all-clear. Never above the repeated gust limit, or the plug would flip on and off. */
export function clearGustMph(cfg) {
  return cfg.recordedGustOn ? Math.min(cfg.resumeBelowMph, cfg.recordedGustMph) : cfg.resumeBelowMph;
}

export async function runCheck(cfg, previous, now, { getOutlook, plug, notifier, dryRun = false, log = console }) {
  const state = normalizeState(structuredClone(previous));
  const problems = [];
  const plugs = await readPlugs(cfg.devices, plug, log);
  // A plug seen on was turned on by someone since: it is no longer ours to turn back on.
  const seenOn = new Set(cfg.devices.filter((_, i) => plugs[i] === true).map((d) => d.device));
  state.switched_off = state.switched_off.filter((id) => !seenOn.has(id));
  const record = (action) => {
    state.last_action = action;
    state.last_action_at = iso(now);
  };

  async function send(title, message, options = {}) {
    if (dryRun) {
      log.info?.(`dry run: would notify: ${title} - ${message}`);
      return true;
    }
    try {
      await notifier.send(title, message, options);
      return true;
    } catch (err) {
      if (!(err instanceof NotifyError)) throw err;
      problems.push(`notification not delivered: ${err.message}`);
      log.error?.(`notification not delivered: ${err.message}`);
      return false;
    }
  }
  async function alertOnce(kind, title, message) {
    if (state.alerted.includes(kind)) return;
    if ((await send(title, message, { urgent: true, tag: "warning" })) && !dryRun) state.alerted.push(kind);
  }
  function clearAlert(kind) {
    const i = state.alerted.indexOf(kind);
    if (i < 0) return false;
    state.alerted.splice(i, 1);
    return true;
  }

  // --- forecast -------------------------------------------------------------
  let outlook;
  try {
    outlook = await getOutlook();
  } catch (err) {
    if (!(err instanceof WeatherError)) throw err;
    problems.push(`forecast unavailable: ${err.message}`);
    log.error?.(`forecast unavailable: ${err.message}`);
    await alertOnce(
      "weather",
      "Wind monitor cannot get the forecast",
      "Your inflatables are not being protected until this clears. If it is windy, turn them off yourself.",
    );
    return { state, status: withPlugs(buildStatus(cfg, state, now, null, problems, dryRun), plugs), ok: false };
  }
  if (clearAlert("weather")) {
    await send("Wind monitor is working again", "The forecast is available and checks have resumed.");
  }

  const peak = peakGust(outlook);
  const peakWind = peakSpeed(outlook);
  const isHigh = highWindTest(cfg);
  const offset = outlook.utcOffsetSeconds;
  const windyNow = isHigh(outlook.currentSpeed, outlook.currentGust);
  const onset = windyNow ? null : firstTimeWhere(outlook, isHigh);
  const leadMs = cfg.leadMinutes * 60 * 1000;
  const limitDue = windyNow || (onset !== null && onset.getTime() - now.getTime() <= leadMs);
  const gustDue = countGust(cfg, state, outlook.currentGust, now);
  log.info?.(
    `now wind ${mph(outlook.currentSpeed)} mph, gusts ${mph(outlook.currentGust)} mph; next ${cfg.lookaheadHours} h ` +
      `peak wind ${mph(peakWind)} mph, gusts ${mph(peak)} mph (limits ${limitsText(cfg)})` +
      `${onset ? `, reaching a limit at ${localClock(onset, offset)}` : ""}`,
  );

  // Current readings only: the owner chose not to wait for the forecast to clear.
  const calm =
    outlook.currentGust < clearGustMph(cfg) &&
    (cfg.sustainedThresholdMph === null || outlook.currentSpeed < cfg.resumeBelowSustainedMph);
  const passed =
    `Wind is now ${mph(outlook.currentSpeed)} mph with gusts of ${mph(outlook.currentGust)} mph.` +
    (onset ? ` High wind is forecast again at about ${localClock(onset, offset)}.` : "");

  /** The wind has passed: switch our plugs back on, retrying on later checks while it stays calm. */
  async function finishTurnOn() {
    const expired = !(now.getTime() <= Date.parse(state.turn_on_until));
    if (!cfg.autoTurnOn || !state.switched_off.length || expired) {
      state.turn_on_until = null;
      state.switched_off = [];
      clearAlert("turn_on");
      return;
    }
    if (!calm) return;
    if (dryRun) {
      log.info?.("dry run: would switch the inflatables back on");
      return;
    }
    if (await switchBackOn(cfg.devices, plug, plugs, state.switched_off, log)) {
      problems.push("plug(s) could not be switched back on");
      await alertOnce(
        "turn_on",
        "Could not turn inflatables back on",
        `The wind has passed, but the Govee plug did not respond. Trying again for up to an hour, or turn them on in the Govee app.`,
      );
      return;
    }
    state.turn_on_until = null;
    state.switched_off = [];
    clearAlert("turn_on");
    record("Wind passed; inflatables turned back on");
    await send("Wind has passed: inflatables back on", passed, { tag: "white_check_mark" });
  }

  if (limitDue || gustDue) {
    // --- rules 1 and 2: windy now or within the lead time -> hold off -------
    const entering = !state.hold;
    state.hold = true;
    endCalm(state);
    if (entering) state.hold_since = iso(now);
    const { switched, failed } = await switchOff(cfg.devices, plug, dryRun, plugs, state.switched_off, log);
    const start = onset && onset > now ? `from about ${localClock(onset, offset)}` : "right now";
    const gusts =
      gustDue && !limitDue
        ? `Gusts were ${gustRuleText(cfg)} (now ${mph(outlook.currentGust)} mph).`
        : `High wind (${limitsText(cfg)}) ${start}, peaking at ${mph(peakWind)} mph wind ` +
          `and ${mph(peak)} mph gusts.`;

    if (failed) {
      problems.push(`${failed} plug(s) could not be switched off`);
      await alertOnce(
        "plug",
        "Could not turn inflatables off",
        `${gusts} The Govee plug did not respond. Turn the inflatables off yourself.`,
      );
    } else {
      clearAlert("plug");
    }

    if (switched) record("Switched inflatables off for wind");
    else if (dryRun) record("Would switch inflatables off for wind (dry run)");
    else if (entering && !failed) record("High wind; inflatables were already off");

    if (!failed) {
      if (entering && (switched || dryRun)) {
        await send("High wind: inflatables turned off", `${gusts} You will get a message when it has passed.`);
      } else if (entering) {
        await send(
          gustDue && !limitDue ? "High gusts" : "High wind expected",
          `${gusts} Your inflatables are already off. Leave them off until the all-clear.`,
        );
      } else if (switched) {
        await send("Inflatables turned off again", `It is still too windy. ${gusts}`);
      }
    }
  } else if (state.hold) {
    // --- rule 3: holding -> wait for calm, then turn back on or tell the user -
    if (calm) {
      if (addToStreak(state, "calm", now) >= cfg.calmChecks) {
        const release = () => {
          state.hold = false;
          state.hold_since = null;
          endCalm(state);
          clearAlert("plug");
        };
        if (cfg.autoTurnOn && state.switched_off.length) {
          release();
          state.turn_on_until = iso(new Date(now.getTime() + TURN_ON_RETRY_MS)); // done just below
        } else {
          const next = plugs.every((p) => p === true)
            ? "The inflatables are already on."
            : cfg.autoTurnOn
              ? "The inflatables were left off because this monitor did not see them on before the wind. " +
                "Turn them on in Wind Watch or the Govee app."
              : "Turn the inflatables back on in Wind Watch or the Govee app when you are ready.";
          const delivered = await send("Wind has passed", `${passed} ${next}`, { tag: "white_check_mark" });
          if (delivered) {
            // otherwise keep holding and retry next run
            release();
            state.switched_off = [];
            record("Wind passed; all-clear sent");
          }
        }
      }
    } else {
      endCalm(state); // between resume level and limit: keep waiting
    }
  }

  if (state.hold) state.turn_on_until = null;
  if (state.turn_on_until) await finishTurnOn();

  const upcoming = !state.hold && onset !== null ? [onset, new Date(onset.getTime() - leadMs)] : null;
  const status = buildStatus(cfg, state, now, outlook, problems, dryRun, upcoming);
  return { state, status: withPlugs(status, plugs), ok: problems.length === 0 };
}

/** True when a wind reading counts as high: gusts at the gust limit, or wind at the sustained limit. */
export function highWindTest(cfg) {
  return (speed, gust) =>
    gust >= cfg.gustThresholdMph || (cfg.sustainedThresholdMph !== null && speed >= cfg.sustainedThresholdMph);
}

/** "25 mph wind or 35 mph gusts" (or just the gust limit when no sustained limit is set). */
export function limitsText(cfg) {
  const gusts = `${mph(cfg.gustThresholdMph)} mph gusts`;
  return cfg.sustainedThresholdMph === null ? gusts : `${mph(cfg.sustainedThresholdMph)} mph wind or ${gusts}`;
}

function resumeText(cfg) {
  const gusts = `gusts under ${mph(clearGustMph(cfg))} mph`;
  const both = cfg.sustainedThresholdMph === null ? gusts : `${gusts} and wind under ${mph(cfg.resumeBelowSustainedMph)} mph`;
  return `${both} on ${cfg.calmChecks === 1 ? "one check" : `${cfg.calmChecks} checks in a row`}`;
}

/**
 * Why the inflatables may not be turned on from the app right now, or null when they may.
 * Reads the saved status, so the answer matches what the dashboard shows.
 */
export function turnOnBlock(status, now) {
  const age = now.getTime() - Date.parse(status?.checked_at ?? "");
  if (!(age < 15 * 60 * 1000)) return "There is no recent wind check. Try again in a few minutes.";
  if (status.current_gust_mph === null || status.current_gust_mph === undefined) return "The wind forecast is not available right now.";
  if (status.hold) return "It is still too windy. This works after the all-clear.";
  if (status.switch_off_at && Date.parse(status.switch_off_at) <= now.getTime()) return "High wind is due very soon.";
  if (status.recorded_gust_on && status.current_gust_mph > status.recorded_gust_mph) {
    return `Gusts are over ${mph(status.recorded_gust_mph)} mph right now.`;
  }
  return null;
}

/** Plug power states by position only (never device IDs), plus an overall summary. */
function withPlugs(status, plugs) {
  status.plugs = plugs;
  if (plugs.some((p) => p === true)) status.plug_on = true;
  else if (plugs.length && plugs.every((p) => p === false)) status.plug_on = false;
  else status.plug_on = null;
  return status;
}

/** The public status document. It must never contain location, keys or device IDs. */
export function buildStatus(cfg, state, now, outlook, problems, dryRun, upcoming = null) {
  let level;
  let headline;
  let detail;
  const limits = limitsText(cfg);
  const gustRule = cfg.recordedGustOn ? ` Also off if gusts are ${gustRuleText(cfg)}.` : "";
  if (outlook && !state.hold && cfg.recordedGustOn && state.gust_count > 0) {
    const left = cfg.recordedGustChecks - state.gust_count;
    level = "watch";
    headline = `Gusts over ${mph(cfg.recordedGustMph)} mph`;
    detail =
      `Gusts are ${mph(outlook.currentGust)} mph. If the next ${left === 1 ? "check is" : `${left} checks are`} also over ${mph(cfg.recordedGustMph)} mph, ` +
      `the inflatables will be turned off.`;
  } else if (outlook && upcoming) {
    const [onset, switchOffAt] = upcoming;
    level = "watch";
    headline = `High wind expected at ${localClock(onset, outlook.utcOffsetSeconds)}`;
    detail =
      `Wind reaches a limit (${limits}) then. The inflatables will be turned off at about ` +
      `${localClock(switchOffAt, outlook.utcOffsetSeconds)}.`;
  } else if (!outlook) {
    level = "error";
    headline = "Monitor problem: no forecast";
    detail = "The forecast could not be read, so the inflatables are not being protected.";
  } else if (state.hold) {
    level = "hold";
    headline = "Inflatables held off for wind";
    detail = state.calm_count
      ? `Wind has eased: ${state.calm_count} of ${cfg.calmChecks} good checks in a row needed for the all-clear.`
      : `Wind is ${mph(outlook.currentSpeed)} mph with gusts of ${mph(outlook.currentGust)} mph; the next ${cfg.lookaheadHours} hours ` +
        `reach ${mph(peakSpeed(outlook))} mph and ${mph(peakGust(outlook))} mph. The all-clear needs ${resumeText(cfg)}, ` +
        `with no high wind due within ${cfg.leadMinutes} minutes.`;
  } else {
    level = "ok";
    headline = "Wind is fine";
    detail =
      `Next ${cfg.lookaheadHours} hours: wind up to ${mph(peakSpeed(outlook))} mph, gusts up to ` +
      `${mph(peakGust(outlook))} mph. Limits: ${limits}.${gustRule}`;
  }
  if (outlook && problems.length) {
    level = "error";
    headline = "Monitor problem";
    detail = problems.join("; ");
  }

  const pt = outlook ? peakTime(outlook) : null;
  return {
    checked_at: iso(now),
    level,
    headline,
    detail,
    hold: state.hold,
    hold_since: state.hold_since,
    last_action: state.last_action,
    last_action_at: state.last_action_at,
    threshold_mph: cfg.gustThresholdMph,
    resume_below_mph: clearGustMph(cfg),
    sustained_threshold_mph: cfg.sustainedThresholdMph,
    resume_below_sustained_mph: cfg.resumeBelowSustainedMph,
    recorded_gust_on: cfg.recordedGustOn,
    recorded_gust_mph: cfg.recordedGustMph,
    recorded_gust_checks: cfg.recordedGustChecks,
    auto_turn_on: cfg.autoTurnOn,
    calm_checks: cfg.calmChecks,
    lookahead_hours: cfg.lookaheadHours,
    lead_minutes: cfg.leadMinutes,
    high_wind_at: upcoming ? iso(upcoming[0]) : null,
    switch_off_at: upcoming ? iso(upcoming[1]) : null,
    problems,
    dry_run: dryRun,
    current_speed_mph: outlook ? one(outlook.currentSpeed) : null,
    current_gust_mph: outlook ? one(outlook.currentGust) : null,
    peak_gust_mph: outlook ? one(peakGust(outlook)) : null,
    peak_speed_mph: outlook ? one(peakSpeed(outlook)) : null,
    peak_time: pt ? iso(pt) : null,
    forecast: outlook
      ? outlook.readings.map((r) => ({ time: iso(r.time), speed_mph: one(r.speed), gust_mph: one(r.gust) }))
      : [],
  };
}
