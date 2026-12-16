import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { garminDaily, garminSleep, garminCreateWorkout, garminSetWeight, garminAddHydration, garminActivity } from "./garmin";
import { gearsFromFit } from "./fit";
import { handlePushRequest, isPushRoute, runPushSchedule } from "./push";
import { captureSnapshot, handleAppRequest, isAppRoute } from "./app";

const BASE = "https://intervals.icu/api/v1";

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      { days: z.number().optional().describe("Days back, default 14") },
      async ({ days = 14 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getWellness",
      { days: z.number().optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWellness",
      {
        date: z.string().describe("YYYY-MM-DD"),
        kcalConsumed: z.number().optional().describe("Calories eaten that day"),
        carbohydrates: z.number().optional().describe("Grams of carbohydrate eaten"),
        protein: z.number().optional().describe("Grams of protein eaten"),
        fatTotal: z.number().optional().describe("Grams of fat eaten"),
        weight: z.number().optional().describe("Body weight in kg"),
        comments: z.string().optional(),
      },
      async ({ date, ...fields }) => {
        const body: Record<string, unknown> = { id: date };
        for (const [k, v] of Object.entries(fields)) if (v !== undefined) body[k] = v;
        const data = await this.icu(`/athlete/${athlete}/wellness/${date}`, { method: "PUT", body: JSON.stringify(body) });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getGarminDaily",
      {
        days: z.number().optional().describe("How many days back including today, default 1, max 14"),
      },
      async ({ days = 1 }) => {
        const n = Math.min(14, Math.max(1, Math.round(days)));
        const out = [];
        for (let i = 0; i < n; i++) {
          const d = new Date(Date.now() + 3600000 - i * 86400000).toISOString().slice(0, 10);
          out.push(await garminDaily(this.env as any, d));
        }
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getGarminSleep",
      { days: z.number().optional().describe("Nights back including last night, default 1, max 14") },
      async ({ days = 1 }) => {
        const n = Math.min(14, Math.max(1, Math.round(days)));
        const out = [];
        for (let i = 0; i < n; i++) {
          const d = new Date(Date.now() + 3600000 - i * 86400000).toISOString().slice(0, 10);
          out.push(await garminSleep(this.env as any, d));
        }
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getActivityStreams",
      {
        activityId: z.string().describe("Activity ID from getRecentActivities, e.g. i215587371"),
        points: z.number().optional().describe("Max points to return, default 400, max 1500"),
      },
      async ({ activityId, points = 400 }) => {
        const n = Math.min(1500, Math.max(50, Math.round(points)));
        const raw = await this.icu(`/activity/${encodeURIComponent(activityId)}/streams?types=time,latlng,altitude,distance,watts,heartrate,cadence,temp`);
        const by: Record<string, any> = {};
        for (const s of raw as any[]) by[s.type] = s;
        const len = by.distance?.data?.length ?? by.altitude?.data?.length ?? 0;
        const step = Math.max(1, Math.ceil(len / n));
        const pick = (a?: number[]) => (a ? Array.from({ length: Math.ceil(a.length / step) }, (_, i) => a[i * step]) : []);
        const avg = (a?: number[]) =>
          a ? Array.from({ length: Math.ceil(a.length / step) }, (_, i) => {
                const w = a.slice(i * step, i * step + step).filter((v) => v != null);
                return w.length ? Math.round(w.reduce((x, y) => x + y, 0) / w.length) : null;
              }) : [];
        const r1 = (v: number | null, k: number) => (v == null ? null : Math.round(v * k) / k);
        // best average power over fixed durations, from the full-resolution stream (1 s samples)
        const w: number[] = (by.watts?.data ?? []).map((v: number | null) => v ?? 0);
        const best = (sec: number) => {
          if (w.length < sec) return null;
          let sum = 0, mx = 0;
          for (let i = 0; i < w.length; i++) {
            sum += w[i];
            if (i >= sec) sum -= w[i - sec];
            if (i >= sec - 1 && sum > mx) mx = sum;
          }
          return Math.round(mx / sec);
        };
        const cad: number[] = (by.cadence?.data ?? []).filter((v: number | null) => v != null && v > 0);
        const bands = [[0, 60], [60, 70], [70, 80], [80, 90], [90, 999]].map(([lo, hi]) => ({
          rpm: hi === 999 ? `${lo}+` : `${lo}-${hi}`,
          share: cad.length ? Math.round((cad.filter((v) => v >= lo && v < hi).length / cad.length) * 100) : 0,
        }));
        const out = {
          activityId,
          points: Math.ceil(len / step),
          km: pick(by.distance?.data).map((v) => r1(v / 1000, 100)),
          alt: pick(by.altitude?.data).map((v) => r1(v, 1)),
          lat: pick(by.latlng?.data).map((v) => r1(v, 100000)),
          lng: pick(by.latlng?.data2).map((v) => r1(v, 100000)),
          watts: avg(by.watts?.data),
          hr: avg(by.heartrate?.data),
          cad: avg(by.cadence?.data),
          temp: avg(by.temp?.data),
          bestPower: { s5: best(5), m1: best(60), m5: best(300), m20: best(1200), m60: best(3600) },
          cadence: { avg: cad.length ? Math.round(cad.reduce((x, y) => x + y, 0) / cad.length) : null, bands },
        };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getActivityGears",
      { activityId: z.string().describe("Activity ID from getRecentActivities, e.g. i215587371") },
      async ({ activityId }) => {
        // original .FIT file as uploaded by Garmin: the gear-change events (SRAM AXS, Di2) only live there
        const res = await fetch(`${BASE}/activity/${encodeURIComponent(activityId)}/file`, { headers: { Authorization: this.authHeader() } });
        if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const out = { activityId, ...(await gearsFromFit(await res.arrayBuffer())) };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "updateActivity",
      {
        activityId: z.string().describe("Activity ID from getRecentActivities, e.g. i215587371"),
        rpe: z.number().int().min(1).max(10).optional().describe("Perceived effort, 1 (very easy) to 10 (maximal)"),
        feel: z.number().int().min(1).max(5).optional().describe("How the athlete felt, intervals.icu scale: 1 strong, 2 good, 3 normal, 4 poor, 5 weak"),
        carbsIngested: z.number().min(0).max(2000).optional().describe("Carbohydrates eaten during the activity, grams"),
      },
      async ({ activityId, rpe, feel, carbsIngested }) => {
        const body: Record<string, number> = {};
        if (rpe != null) body.icu_rpe = rpe;
        if (feel != null) body.feel = feel;
        if (carbsIngested != null) body.carbs_ingested = Math.round(carbsIngested);
        if (!Object.keys(body).length) throw new Error("Nothing to update: give rpe, feel or carbsIngested");
        const a = await this.icu(`/activity/${encodeURIComponent(activityId)}`, { method: "PUT", body: JSON.stringify(body) });
        const out = { activityId, icu_rpe: a.icu_rpe ?? null, feel: a.feel ?? null, carbs_ingested: a.carbs_ingested ?? null, session_rpe: a.session_rpe ?? null };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getGarminActivity",
      { garminId: z.string().describe("Garmin activity ID (external_id in intervals.icu activities)") },
      async ({ garminId }) => {
        const r = await garminActivity(this.env as any, garminId);
        return { content: [{ type: "text", text: JSON.stringify(r) }] };
      },
    );

    this.server.tool(
      "createGarminWorkout",
      {
        name: z.string().describe("Workout name shown on the watch"),
        date: z.string().optional().describe("YYYY-MM-DD to schedule it in the Garmin Connect calendar"),
        sport: z.enum(["strength", "cardio"]).optional().describe("strength (default) or cardio"),
        description: z.string().optional(),
        steps: z
          .array(
            z.object({
              kind: z.enum(["warmup", "work", "rest", "cooldown"]),
              minutes: z.number().optional(),
              seconds: z.number().optional(),
              reps: z.number().optional(),
              sets: z.number().optional(),
              restSeconds: z.number().optional(),
              category: z.string().optional().describe("Garmin exercise category, e.g. INDOOR_BIKE, ROW, ELLIPTICAL, STAIR_STEPPER, RUN_INDOOR, SQUAT, DEADLIFT, LUNGE, HIP_RAISE, PLANK, CALF_RAISE, PULL_UP, BENCH_PRESS, LEG_CURL"),
              exercise: z.string().optional().describe("Garmin exercise name, e.g. STATIONARY_BIKE, INDOOR_ROW, ELLIPTICAL, STAIR_STEPPER, TREADMILL, GOBLET_SQUAT, LEG_PRESS, ROMANIAN_DEADLIFT, BARBELL_HIP_THRUST_WITH_BENCH, STEP_UP, DUMBBELL_ROW, SEATED_CABLE_ROW, LAT_PULLDOWN, LEG_CURL, PLANK, SIDE_PLANK, STANDING_CALF_RAISE"),
              note: z.string().optional(),
            }),
          )
          .min(1),
      },
      async ({ name, date, sport, description, steps }) => {
        const r = await garminCreateWorkout(this.env as any, name, steps as any, { sport, description, date });
        return { content: [{ type: "text", text: JSON.stringify(r) }] };
      },
    );

    this.server.tool(
      "setGarminWeight",
      { date: z.string().describe("YYYY-MM-DD"), kg: z.number().describe("Body weight in kg") },
      async ({ date, kg }) => {
        const r = await garminSetWeight(this.env as any, date, kg);
        return { content: [{ type: "text", text: JSON.stringify(r) }] };
      },
    );

    this.server.tool(
      "addGarminHydration",
      { date: z.string().describe("YYYY-MM-DD"), ml: z.number().describe("Millilitres to add (negative to subtract)") },
      async ({ date, ml }) => {
        const r = await garminAddHydration(this.env as any, date, ml);
        return { content: [{ type: "text", text: JSON.stringify(r) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );
  }
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

const oauth = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

export default {
  async fetch(request: Request, env: any, ctx: ExecutionContext) {
    const pathname = new URL(request.url).pathname;
    if (isPushRoute(pathname)) return handlePushRequest(request, env);
    if (isAppRoute(pathname)) return handleAppRequest(request, env);
    return oauth.fetch(request, env, ctx);
  },
  async scheduled(_controller: ScheduledController, env: any, ctx: ExecutionContext) {
    ctx.waitUntil(Promise.allSettled([runPushSchedule(env), captureSnapshot(env)]));
  },
};
