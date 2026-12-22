// Settings come from the Worker environment: private values are Cloudflare secrets,
// the rest are [vars] in wrangler.toml. Locally they come from .env.

export class ConfigError extends Error {}

const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

function text(env, name) {
  return String(env[name] ?? "").trim();
}

function number(env, name, fallback) {
  const raw = text(env, name);
  if (raw === "") {
    if (fallback === undefined) throw new ConfigError(`${name} is not set`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new ConfigError(`${name} must be a number`);
  return value;
}

function onOff(env, name) {
  const raw = text(env, name).toLowerCase();
  if (raw === "" || raw === "off") return false;
  if (raw === "on") return true;
  throw new ConfigError(`${name} must be "on" or "off"`);
}

function whole(value, name, low, high) {
  if (!Number.isInteger(value) || value < low || value > high) {
    throw new ConfigError(`${name} must be a whole number between ${low} and ${high}`);
  }
  return value;
}

export function parseDevices(raw) {
  const devices = [];
  for (const part of String(raw ?? "").split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const bar = entry.indexOf("|");
    const sku = bar > 0 ? entry.slice(0, bar).trim() : "";
    const device = bar > 0 ? entry.slice(bar + 1).trim() : "";
    if (!sku || !device) {
      throw new ConfigError("GOVEE_DEVICES entries must look like SKU|DEVICE_ID, separated by commas");
    }
    devices.push({ sku, device });
  }
  if (!devices.length) throw new ConfigError("GOVEE_DEVICES is not set");
  return devices;
}

export function goveeApiKey(env) {
  const key = text(env, "GOVEE_API_KEY");
  if (!key) throw new ConfigError("GOVEE_API_KEY is not set");
  return key;
}

// ---- settings changed in the app ------------------------------------------------
// Saved in D1 and used instead of the matching [vars]. The all-clear levels follow
// each limit, 3 mph below it.

const LIMIT_SETTINGS = { sustained_mph: "Wind limit", gust_mph: "Gust limit", recorded_gust_mph: "Repeated gust limit" };
const SWITCH_SETTINGS = { recorded_gust_on: "Repeated gust rule", auto_turn_on: "Automatic turn-on" };
export const LIMIT_RANGE = [5, 100];
export const MAX_GUST_CHECKS = 12; // an hour of checks

const validChecks = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_GUST_CHECKS;
const validLimit = (v) => Number.isInteger(v) && v >= LIMIT_RANGE[0] && v <= LIMIT_RANGE[1];

/** Saved settings; anything missing or damaged is dropped, so wrangler.toml applies. */
export function normalizeSettings(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of Object.keys(LIMIT_SETTINGS)) if (validLimit(raw[key])) out[key] = raw[key];
  if (validChecks(raw.recorded_gust_checks)) out.recorded_gust_checks = raw.recorded_gust_checks;
  for (const key of Object.keys(SWITCH_SETTINGS)) if (typeof raw[key] === "boolean") out[key] = raw[key];
  return out;
}

/** Settings sent by the app. Every one is required; throws ConfigError with a readable reason. */
export function parseSettings(raw) {
  for (const [key, label] of Object.entries(LIMIT_SETTINGS)) {
    if (!validLimit(raw?.[key])) {
      throw new ConfigError(`${label} must be a whole number from ${LIMIT_RANGE[0]} to ${LIMIT_RANGE[1]} mph`);
    }
  }
  if (!validChecks(raw.recorded_gust_checks)) {
    throw new ConfigError(`Checks in a row must be a whole number from 1 to ${MAX_GUST_CHECKS}`);
  }
  for (const [key, label] of Object.entries(SWITCH_SETTINGS)) {
    if (typeof raw[key] !== "boolean") throw new ConfigError(`${label} must be on or off`);
  }
  return normalizeSettings(raw);
}

function withSettings(env, raw) {
  const s = normalizeSettings(raw);
  const out = { ...env };
  if ("sustained_mph" in s) Object.assign(out, { SUSTAINED_THRESHOLD_MPH: s.sustained_mph, RESUME_BELOW_SUSTAINED_MPH: "" });
  if ("gust_mph" in s) Object.assign(out, { GUST_THRESHOLD_MPH: s.gust_mph, RESUME_BELOW_MPH: "" });
  if ("recorded_gust_mph" in s) out.RECORDED_GUST_MPH = s.recorded_gust_mph;
  if ("recorded_gust_checks" in s) out.RECORDED_GUST_CHECKS = s.recorded_gust_checks;
  if ("recorded_gust_on" in s) out.RECORDED_GUST_RULE = s.recorded_gust_on ? "on" : "off";
  if ("auto_turn_on" in s) out.AUTO_TURN_ON = s.auto_turn_on ? "on" : "off";
  return out;
}

/** The settings in use, in the shape the app's form reads and sends back. */
export function settingsInUse(cfg) {
  return {
    sustained_mph: cfg.sustainedThresholdMph,
    gust_mph: cfg.gustThresholdMph,
    recorded_gust_on: cfg.recordedGustOn,
    recorded_gust_mph: cfg.recordedGustMph,
    recorded_gust_checks: cfg.recordedGustChecks,
    auto_turn_on: cfg.autoTurnOn,
  };
}

export function loadConfig(baseEnv, settings = null) {
  const env = withSettings(baseEnv, settings);
  const latitude = number(env, "LATITUDE");
  const longitude = number(env, "LONGITUDE");
  if (latitude < -90 || latitude > 90) throw new ConfigError("LATITUDE must be between -90 and 90");
  if (longitude < -180 || longitude > 180) throw new ConfigError("LONGITUDE must be between -180 and 180");

  const threshold = number(env, "GUST_THRESHOLD_MPH", 20);
  if (threshold < 1 || threshold > 150) throw new ConfigError("GUST_THRESHOLD_MPH must be between 1 and 150");
  const resume = number(env, "RESUME_BELOW_MPH", Math.max(threshold - 3, 0));
  if (resume < 0 || resume > threshold) {
    throw new ConfigError("RESUME_BELOW_MPH must be between 0 and the gust threshold");
  }
  // Optional sustained-wind limit: empty means only gusts count.
  const sustained = text(env, "SUSTAINED_THRESHOLD_MPH") === "" ? null : number(env, "SUSTAINED_THRESHOLD_MPH");
  let resumeSustained = null;
  if (sustained !== null) {
    if (sustained < 1 || sustained > 150) throw new ConfigError("SUSTAINED_THRESHOLD_MPH must be between 1 and 150");
    resumeSustained = number(env, "RESUME_BELOW_SUSTAINED_MPH", Math.max(sustained - 3, 0));
    if (resumeSustained < 0 || resumeSustained > sustained) {
      throw new ConfigError("RESUME_BELOW_SUSTAINED_MPH must be between 0 and the sustained threshold");
    }
  }
  const recordedGust = number(env, "RECORDED_GUST_MPH", 20);
  if (recordedGust < 1 || recordedGust > 150) throw new ConfigError("RECORDED_GUST_MPH must be between 1 and 150");
  const gustChecks = whole(number(env, "RECORDED_GUST_CHECKS", 2), "RECORDED_GUST_CHECKS", 1, MAX_GUST_CHECKS);
  const lookahead = whole(number(env, "LOOKAHEAD_HOURS", 3), "LOOKAHEAD_HOURS", 1, 48);
  const lead = whole(number(env, "LEAD_MINUTES", 30), "LEAD_MINUTES", 0, lookahead * 60);
  const calm = whole(number(env, "CALM_MINUTES", 30), "CALM_MINUTES", 0, 1440);

  const ntfyServer = (text(env, "NTFY_SERVER") || "https://ntfy.sh").replace(/\/+$/, "");
  if (!ntfyServer.startsWith("https://")) throw new ConfigError("NTFY_SERVER must start with https://");
  const statusPageUrl = text(env, "STATUS_PAGE_URL");
  if (statusPageUrl && !statusPageUrl.startsWith("https://")) {
    throw new ConfigError("STATUS_PAGE_URL must start with https:// or be empty");
  }
  // ntfy is optional now that the Home Screen app can receive alerts itself.
  const topic = text(env, "NTFY_TOPIC");
  if (topic && !TOPIC_RE.test(topic)) throw new ConfigError("NTFY_TOPIC must be 1-64 letters, digits, '-' or '_'");

  return {
    latitude,
    longitude,
    gustThresholdMph: threshold,
    resumeBelowMph: resume,
    sustainedThresholdMph: sustained,
    resumeBelowSustainedMph: resumeSustained,
    recordedGustOn: onOff(env, "RECORDED_GUST_RULE"),
    recordedGustMph: recordedGust,
    recordedGustChecks: gustChecks,
    autoTurnOn: onOff(env, "AUTO_TURN_ON"),
    lookaheadHours: lookahead,
    leadMinutes: lead,
    calmMinutes: calm,
    goveeApiKey: goveeApiKey(env),
    devices: parseDevices(env.GOVEE_DEVICES),
    ntfyServer,
    ntfyTopic: topic || null,
    statusPageUrl,
  };
}

/**
 * Home Screen app alerts (Web Push). Returns null when not set up: VAPID_PUBLIC_KEY,
 * VAPID_PRIVATE_KEY and PUSH_CODE are secrets; the subject is the dashboard address.
 */
export function loadPush(env) {
  const publicKey = text(env, "VAPID_PUBLIC_KEY");
  const privateKey = text(env, "VAPID_PRIVATE_KEY");
  const code = text(env, "PUSH_CODE");
  const subject = text(env, "VAPID_SUBJECT") || text(env, "STATUS_PAGE_URL");
  if (!publicKey || !privateKey || !code || !/^(https:|mailto:)/.test(subject)) return null;
  return { publicKey, privateKey, subject, code };
}
