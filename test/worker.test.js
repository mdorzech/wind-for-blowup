import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkAndSave, handleRequest } from "../src/app.js";
import { FakeD1, FakeNotifier, FakePlug, NOW, makeOutlook, quiet } from "./helpers.js";

const SECRETS = {
  LATITUDE: "41.5",
  LONGITUDE: "-87.5",
  GOVEE_API_KEY: "key",
  GOVEE_DEVICES: "H5080|AA:BB:CC:DD:EE:FF:00:11",
  NTFY_TOPIC: "topic1",
};

function setup(outlook = makeOutlook(30)) {
  const env = { ...SECRETS, DB: new FakeD1() };
  const plug = new FakePlug();
  const notifier = new FakeNotifier();
  const deps = { getOutlook: async () => outlook, plug, notifier };
  return { env, plug, notifier, deps };
}

const post = (path) => new Request(`https://wind.example${path}`, { method: "POST" });
const get = (path) => new Request(`https://wind.example${path}`);

describe("worker", () => {
  it("runs a check and saves state, status and history", async () => {
    const { env, plug, notifier, deps } = setup();
    const result = await checkAndSave(env, { now: NOW, deps, log: quiet });
    assert.equal(result.ran, true);
    assert.equal(plug.offCalls.length, 1);
    assert.deepEqual(notifier.titles, ["High wind: inflatables turned off"]);
    assert.equal(env.DB.doc("state").hold, true);
    assert.equal(env.DB.doc("status").level, "hold");
    assert.equal(env.DB.doc("history").checks.length, 1);
    assert.equal(env.DB.doc("lock"), undefined, "lock released");
  });

  it("carries state between checks", async () => {
    const { env, deps } = setup();
    await checkAndSave(env, { now: NOW, deps, log: quiet });
    const later = new Date(NOW.getTime() + 5 * 60000);
    const second = setup();
    await checkAndSave(env, { now: later, deps: { ...second.deps, plug: new FakePlug({ on: false }) }, log: quiet });
    assert.deepEqual(second.notifier.sent, [], "no repeat notification while held");
    assert.equal(env.DB.doc("history").checks.length, 2);
  });

  it("serves status and history, 404 before the first check", async () => {
    const { env, deps } = setup();
    assert.equal((await handleRequest(get("/status.json"), env)).status, 404);
    await checkAndSave(env, { now: NOW, deps, log: quiet });
    const res = await handleRequest(get("/status.json"), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal((await res.json()).level, "hold");
    assert.equal((await (await handleRequest(get("/history.json"), env)).json()).checks.length, 1);
  });

  it("runs a check when Refresh posts, at most once a minute", async () => {
    const { env, deps } = setup(makeOutlook(5));
    const first = await handleRequest(post("/api/check"), env, { now: NOW, deps, log: quiet });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).ran, true);

    const soon = await handleRequest(post("/api/check"), env, {
      now: new Date(NOW.getTime() + 30000),
      deps,
      log: quiet,
    });
    const body = await soon.json();
    assert.equal(body.ran, false);
    assert.equal(body.reason, "recent");
    assert.equal(body.status.level, "ok");

    const later = await handleRequest(post("/api/check"), env, {
      now: new Date(NOW.getTime() + 61000),
      deps,
      log: quiet,
    });
    assert.equal((await later.json()).ran, true);
  });

  it("does not start a second check while one is running", async () => {
    const { env, deps } = setup(makeOutlook(5));
    env.DB.rows.set("lock", String(NOW.getTime() - 1000));
    const res = await handleRequest(post("/api/check"), env, { now: NOW, deps, log: quiet });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).reason, "running");
  });

  it("ignores a stale lock left by a check that died", async () => {
    const { env, deps } = setup(makeOutlook(5));
    env.DB.rows.set("lock", String(NOW.getTime() - 5 * 60000));
    const result = await checkAndSave(env, { now: NOW, deps, log: quiet });
    assert.equal(result.ran, true);
  });

  it("only accepts the right methods", async () => {
    const { env } = setup();
    assert.equal((await handleRequest(get("/api/check"), env)).status, 405);
    assert.equal((await handleRequest(post("/status.json"), env)).status, 405);
  });

  it("shows a settings problem on the dashboard instead of failing silently", async () => {
    const { env, deps } = setup();
    delete env.GOVEE_DEVICES;
    const result = await checkAndSave(env, { now: NOW, deps, log: quiet });
    assert.equal(result.status.level, "error");
    assert.match(result.status.detail, /GOVEE_DEVICES/);
    assert.equal(env.DB.doc("status").headline, "Monitor settings problem");
  });

  const send = (path, body) =>
    new Request(`https://wind.example${path}`, { method: "POST", body: JSON.stringify(body) });
  const LIMITS = { sustained_mph: 15, gust_mph: 28, recorded_gust_on: false, recorded_gust_mph: 20, recorded_gust_checks: 3, auto_turn_on: true };

  it("saves settings with the right code only, and uses them at once", async () => {
    const { env, deps } = setup(makeOutlook(25));
    env.GUST_THRESHOLD_MPH = "30";
    env.PUSH_CODE = "sesame";
    const opts = { now: NOW, deps, log: quiet };
    for (const code of ["nope", "", undefined]) {
      assert.equal((await handleRequest(send("/api/settings", { code, settings: LIMITS }), env, opts)).status, 403);
    }
    assert.equal(env.DB.doc("settings"), undefined);
    const bad = await handleRequest(send("/api/settings", { code: "sesame", settings: { ...LIMITS, gust_mph: 0 } }), env, opts);
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /Gust limit/);

    for (const n of [0, 13, 1.5, undefined]) {
      const settings = { ...LIMITS, recorded_gust_checks: n };
      assert.equal((await handleRequest(send("/api/settings", { code: "sesame", settings }), env, opts)).status, 400);
    }

    const ok = await handleRequest(send("/api/settings", { code: "sesame", settings: LIMITS }), env, opts);
    assert.deepEqual(await ok.json(), { ok: true, settings: LIMITS, applied: true });
    assert.equal(env.DB.doc("status").threshold_mph, 28);
    assert.equal(env.DB.doc("status").resume_below_mph, 25);
    const read = await (await handleRequest(get("/api/settings"), env)).json();
    assert.deepEqual(read, { settings: LIMITS });
    delete env.PUSH_CODE;
    assert.equal((await handleRequest(send("/api/settings", { code: "", settings: LIMITS }), env, opts)).status, 503);
  });

  it("turns the plug on from the app only with the code and only in calm wind", async () => {
    const calm = setup(makeOutlook(5));
    calm.env.PUSH_CODE = "sesame";
    calm.plug.on = false;
    const opts = { now: NOW, deps: calm.deps, log: quiet };
    assert.equal((await handleRequest(send("/api/turn-on", { code: "nope" }), calm.env, opts)).status, 403);
    assert.equal((await handleRequest(get("/api/turn-on"), calm.env, opts)).status, 405);
    assert.deepEqual(calm.plug.onCalls, []);
    assert.equal((await handleRequest(send("/api/turn-on", { code: "sesame" }), calm.env, opts)).status, 200);
    assert.equal(calm.plug.onCalls.length, 1);
    assert.equal(calm.env.DB.doc("status").plug_on, true);
    assert.equal(calm.env.DB.doc("history").events.at(-1).text, "Inflatables turned on from the app");
    assert.equal(calm.env.DB.doc("lock"), undefined);

    for (const outlook of [makeOutlook(30), makeOutlook(5, 5, 5, 5, 5, 30)]) {
      const windy = setup(outlook);
      windy.env.PUSH_CODE = "sesame";
      const res = await handleRequest(send("/api/turn-on", { code: "sesame" }), windy.env, { now: NOW, deps: windy.deps, log: quiet });
      assert.equal(res.status, 409);
      assert.deepEqual(windy.plug.onCalls, []);
    }
  });

  it("reports a plug that does not answer and refuses while a check runs", async () => {
    const { env, plug, deps } = setup(makeOutlook(5));
    env.PUSH_CODE = "sesame";
    plug.onFails = true;
    const opts = { now: NOW, deps, log: quiet };
    assert.equal((await handleRequest(send("/api/turn-on", { code: "sesame" }), env, opts)).status, 502);
    assert.equal(env.DB.doc("lock"), undefined, "lock released");
    env.DB.rows.set("lock", String(NOW.getTime() - 1000));
    assert.equal((await handleRequest(send("/api/turn-on", { code: "sesame" }), env, opts)).status, 409);
  });

  it("hands other paths to the dashboard files", async () => {
    const { env } = setup();
    env.ASSETS = { fetch: async () => new Response("page") };
    assert.equal(await (await handleRequest(get("/"), env)).text(), "page");
  });
});
