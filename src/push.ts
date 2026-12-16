import { buildPushHTTPRequest } from "@pushforge/builder";
import { diarySummary } from "./app";

// Native Web Push notifications served by this same Worker.
//
// The subscription page lives at /notificaciones. Subscriptions are kept in
// the existing OAUTH_KV namespace under a push: prefix, and a Cloudflare cron
// trigger (every 30 minutes, see wrangler.jsonc) decides from the local time
// in PUSH_TIMEZONE which notification, if any, is due:
//
//   07:30          recovery summary (sleep, HRV, resting HR)
//   07:30-11:00    low-recovery alert, only when a signal is out of range
//   20:00          tomorrow's planned workout (or rest day)
//   Sunday 18:00   weekly review (cycling hours vs plan, fitness trend)
//
// Required secrets: VAPID_PUBLIC_KEY and VAPID_PRIVATE_JWK (generate both with
// `npx @pushforge/builder vapid`). VAPID_SUBJECT should be a mailto: or https:
// contact for the push services.

const SUB_PREFIX = "push:sub:";
const SENT_PREFIX = "push:sent:";
const INTERVALS_BASE = "https://intervals.icu/api/v1";

type PushEnv = {
  OAUTH_KV: KVNamespace;
  DB?: D1Database;
  MCP_PASSWORD?: string;
  INTERVALS_API_KEY?: string;
  INTERVALS_ATHLETE_ID?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_JWK?: string;
  VAPID_SUBJECT?: string;
  PUSH_TIMEZONE?: string;
};

type Subscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

type Notice = {
  title: string;
  body: string;
  tag: string;
  ttl: number;
  urgency?: "low" | "normal" | "high";
};

const PUSH_PATHS = new Set([
  "/notificaciones",
  "/sw.js",
  "/manifest.webmanifest",
  "/push-icon.svg",
  "/push/subscribe",
  "/push/unsubscribe",
  "/push/test",
]);

export function isPushRoute(pathname: string) {
  return PUSH_PATHS.has(pathname);
}

// ---------------------------------------------------------------------------
// HTTP routes: subscription page, service worker, manifest and JSON endpoints
// ---------------------------------------------------------------------------

export async function handlePushRequest(request: Request, env: PushEnv): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/notificaciones") {
    return new Response(page(env), { headers: { "content-type": "text/html;charset=utf-8" } });
  }
  if (request.method === "GET" && url.pathname === "/sw.js") {
    return new Response(SERVICE_WORKER, {
      headers: { "content-type": "text/javascript;charset=utf-8", "service-worker-allowed": "/" },
    });
  }
  if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
    return Response.json({
      name: "The Wolf Race · Avisos",
      short_name: "Avisos",
      start_url: "/notificaciones",
      scope: "/",
      display: "standalone",
      background_color: "#101418",
      theme_color: "#101418",
      icons: [{ src: "/push-icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
    });
  }
  if (request.method === "GET" && url.pathname === "/push-icon.svg") {
    return new Response(ICON, { headers: { "content-type": "image/svg+xml" } });
  }

  if (request.method !== "POST") return new Response("Not found", { status: 404 });

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "JSON no válido" }, { status: 400 });
  }
  if (!(await passwordOk(String(body?.password ?? ""), env.MCP_PASSWORD ?? ""))) {
    return Response.json({ error: "Contraseña incorrecta" }, { status: 401 });
  }

  if (url.pathname === "/push/subscribe") {
    const sub = validSubscription(body?.subscription);
    if (!sub) return Response.json({ error: "Suscripción no válida" }, { status: 400 });
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) {
      return Response.json({ error: "Faltan los secretos VAPID en Cloudflare" }, { status: 503 });
    }
    await env.OAUTH_KV.put(SUB_PREFIX + (await endpointId(sub.endpoint)), JSON.stringify(sub));
    return Response.json({ ok: true });
  }

  if (url.pathname === "/push/unsubscribe") {
    const endpoint = String(body?.endpoint ?? "");
    if (endpoint) await env.OAUTH_KV.delete(SUB_PREFIX + (await endpointId(endpoint)));
    return Response.json({ ok: true });
  }

  if (url.pathname === "/push/test") {
    const result = await sendToAll(env, {
      title: "Avisos activados",
      body: "Esto es una notificación de prueba de The Wolf Race.",
      tag: "prueba",
      ttl: 3600,
      urgency: "high",
    });
    return Response.json(result, { status: result.sent > 0 ? 200 : 503 });
  }

  return new Response("Not found", { status: 404 });
}

function validSubscription(value: any): Subscription | null {
  const endpoint = String(value?.endpoint ?? "");
  const p256dh = String(value?.keys?.p256dh ?? "");
  const auth = String(value?.keys?.auth ?? "");
  try {
    if (new URL(endpoint).protocol !== "https:") return null;
  } catch {
    return null;
  }
  if (p256dh.length < 80 || auth.length < 16) return null;
  return { endpoint, keys: { p256dh, auth } };
}

async function endpointId(endpoint: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordOk(given: string, expected: string) {
  if (!given || !expected) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(given)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function subscriptions(env: PushEnv): Promise<{ key: string; sub: Subscription }[]> {
  const out: { key: string; sub: Subscription }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: SUB_PREFIX, cursor });
    for (const key of page.keys) {
      const sub = await env.OAUTH_KV.get<Subscription>(key.name, "json");
      if (sub?.endpoint && sub.keys?.p256dh && sub.keys?.auth) out.push({ key: key.name, sub });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function sendToAll(env: PushEnv, notice: Notice) {
  if (!env.VAPID_PRIVATE_JWK) return { sent: 0, failed: 0, error: "Falta VAPID_PRIVATE_JWK" };
  const subs = await subscriptions(env);
  let sent = 0;
  let failed = 0;
  for (const { key, sub } of subs) {
    try {
      const { endpoint, headers, body } = await buildPushHTTPRequest({
        privateJWK: env.VAPID_PRIVATE_JWK,
        subscription: sub,
        message: {
          payload: { title: notice.title, body: notice.body, tag: notice.tag, url: "/notificaciones" },
          adminContact: env.VAPID_SUBJECT || "mailto:avisos@example.com",
          options: { ttl: notice.ttl, urgency: notice.urgency ?? "normal", topic: notice.tag.slice(0, 32) },
        },
      });
      const res = await fetch(endpoint, { method: "POST", headers, body });
      if (res.status === 404 || res.status === 410) {
        await env.OAUTH_KV.delete(key); // subscription is gone for good
        failed++;
      } else if (res.ok) {
        sent++;
      } else {
        console.error(`push ${res.status}: ${(await res.text()).slice(0, 200)}`);
        failed++;
      }
    } catch (e) {
      console.error("push failed", e);
      failed++;
    }
  }
  return { sent, failed, subscriptions: subs.length };
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

function localParts(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: get("weekday"), // Mon, Tue, ...
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

function addDays(date: string, days: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function runPushSchedule(env: PushEnv, now = new Date()) {
  const { date, weekday, minutes } = localParts(now, env.PUSH_TIMEZONE || "Europe/Madrid");
  const due: { kind: string; build: () => Promise<Notice | null> }[] = [];

  if (minutes === 7 * 60 + 30) due.push({ kind: "recuperacion", build: () => recoveryNotice(env, date) });
  if (minutes >= 7 * 60 + 30 && minutes <= 11 * 60) {
    due.push({ kind: "alerta-recuperacion", build: () => lowRecoveryNotice(env, date) });
  }
  if (minutes === 20 * 60) due.push({ kind: "entreno-manana", build: () => tomorrowNotice(env, date) });
  if (weekday === "Sun" && minutes === 18 * 60) due.push({ kind: "revision-semanal", build: () => weeklyNotice(env, date) });

  for (const { kind, build } of due) {
    const sentKey = `${SENT_PREFIX}${kind}:${date}`;
    if (await env.OAUTH_KV.get(sentKey)) continue;
    try {
      const notice = await build();
      if (!notice) continue;
      const result = await sendToAll(env, notice);
      if (result.sent > 0) await env.OAUTH_KV.put(sentKey, new Date().toISOString(), { expirationTtl: 3 * 86400 });
      else console.error(`push ${kind}: no se envió a nadie`, result);
    } catch (e) {
      console.error(`push ${kind} failed`, e);
    }
  }
}

// ---------------------------------------------------------------------------
// intervals.icu data and notice wording
// ---------------------------------------------------------------------------

async function icu(env: PushEnv, path: string): Promise<any> {
  if (!env.INTERVALS_API_KEY || !env.INTERVALS_ATHLETE_ID) throw new Error("Faltan los secretos de intervals.icu");
  const res = await fetch(`${INTERVALS_BASE}${path}`, {
    headers: { Authorization: `Basic ${btoa(`API_KEY:${env.INTERVALS_API_KEY}`)}` },
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
  return res.json();
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function stats(values: number[]) {
  if (!values.length) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
  return { mean, sd, n: values.length };
}

async function wellness(env: PushEnv, date: string) {
  const rows: any[] = await icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/wellness?oldest=${addDays(date, -35)}`);
  return rows.filter((r) => String(r.id) <= date).sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function recoverySignals(rows: any[]) {
  const latest = [...rows].reverse().find((r) => num(r.hrv) != null || num(r.sleepSecs) != null || num(r.restingHR) != null);
  if (!latest) return null;
  const before = rows.filter((r) => String(r.id) < String(latest.id)).slice(-28);
  const pick = (field: string) => before.map((r) => num(r[field])).filter((v): v is number => v != null);
  return {
    latest,
    hrv: num(latest.hrv),
    restingHR: num(latest.restingHR),
    sleepSecs: num(latest.sleepSecs),
    sleepScore: num(latest.sleepScore),
    hrvStats: stats(pick("hrv")),
    restingStats: stats(pick("restingHR")),
  };
}

function hours(secs: number) {
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min`;
}

async function recoveryNotice(env: PushEnv, date: string): Promise<Notice> {
  const s = recoverySignals(await wellness(env, date));
  if (!s) {
    return { title: "Recuperación", body: "Aún no hay datos de sueño ni de VFC sincronizados.", tag: "recuperacion", ttl: 4 * 3600 };
  }
  const bits: string[] = [];
  if (s.sleepScore != null) bits.push(`sueño ${Math.round(s.sleepScore)}/100`);
  if (s.sleepSecs != null) bits.push(hours(s.sleepSecs));
  if (s.hrv != null) bits.push(`VFC ${Math.round(s.hrv)} ms`);
  if (s.restingHR != null) bits.push(`pulso en reposo ${Math.round(s.restingHR)} ppm`);
  const stale = String(s.latest.id) !== date ? ` (datos del ${String(s.latest.id).slice(8, 10)}/${String(s.latest.id).slice(5, 7)})` : "";
  return {
    title: "Recuperación de hoy",
    body: bits.join(" · ") + stale,
    tag: "recuperacion",
    ttl: 4 * 3600,
  };
}

async function lowRecoveryNotice(env: PushEnv, date: string): Promise<Notice | null> {
  const s = recoverySignals(await wellness(env, date));
  if (!s || String(s.latest.id) !== date) return null; // wait for today's sync
  const reasons: string[] = [];
  if (s.hrv != null && s.hrvStats && s.hrvStats.n >= 7 && s.hrv < s.hrvStats.mean - Math.max(s.hrvStats.sd, s.hrvStats.mean * 0.15)) {
    reasons.push(`VFC ${Math.round(s.hrv)} ms frente a tu media de ${Math.round(s.hrvStats.mean)} ms`);
  }
  if (s.restingHR != null && s.restingStats && s.restingStats.n >= 7 && s.restingHR >= s.restingStats.mean + 5) {
    reasons.push(`pulso en reposo ${Math.round(s.restingHR)} ppm frente a tu media de ${Math.round(s.restingStats.mean)} ppm`);
  }
  if (s.sleepSecs != null && s.sleepSecs < 6 * 3600) reasons.push(`solo ${hours(s.sleepSecs)} de sueño`);
  if (s.sleepScore != null && s.sleepScore < 60) reasons.push(`nota de sueño ${Math.round(s.sleepScore)}/100`);
  if (!reasons.length) return null;
  return {
    title: "Recuperación baja",
    body: `${reasons.join(" · ")}. Valora bajar la intensidad de hoy.`,
    tag: "alerta-recuperacion",
    ttl: 4 * 3600,
    urgency: "high",
  };
}

function eventSeconds(e: any): number | null {
  return num(e.moving_time) ?? num(e.elapsed_time) ?? num(e.duration) ?? num(e.workout_doc?.duration);
}

async function tomorrowNotice(env: PushEnv, date: string): Promise<Notice> {
  const notice = await tomorrowNoticeBase(env, date);
  const diary = await diarySummary(env).catch(() => null);
  if (diary) notice.body += `\n${diary}`;
  return notice;
}

async function tomorrowNoticeBase(env: PushEnv, date: string): Promise<Notice> {
  const tomorrow = addDays(date, 1);
  const events: any[] = await icu(
    env,
    `/athlete/${env.INTERVALS_ATHLETE_ID}/events?oldest=${tomorrow}&newest=${tomorrow}`,
  );
  const workouts = events.filter((e) => String(e.start_date_local).slice(0, 10) === tomorrow && e.category === "WORKOUT");
  if (!workouts.length) {
    return {
      title: "Mañana: descanso",
      body: "No hay entreno en el plan. Camina o estira un poco.",
      tag: "entreno-manana",
      ttl: 12 * 3600,
    };
  }
  const lines = workouts.map((e) => {
    const secs = eventSeconds(e);
    const head = [e.name || e.type || "Entreno", secs ? hours(secs) : null].filter(Boolean).join(" · ");
    const desc = String(e.description ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
    return desc ? `${head}\n${desc}` : head;
  });
  return { title: "Entreno de mañana", body: lines.join("\n"), tag: "entreno-manana", ttl: 12 * 3600 };
}

async function weeklyNotice(env: PushEnv, date: string): Promise<Notice> {
  const from = addDays(date, -6);
  const [activities, events, rows] = await Promise.all([
    icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/activities?oldest=${from}`) as Promise<any[]>,
    icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/events?oldest=${from}&newest=${date}`) as Promise<any[]>,
    wellness(env, date),
  ]);
  const rides = activities.filter(
    (a) => String(a.start_date_local).slice(0, 10) >= from && /ride|bike|cycling/i.test(String(a.type ?? "")),
  );
  const rideSecs = rides.reduce((sum, a) => sum + (num(a.moving_time) ?? 0), 0);
  const plannedSecs = events
    .filter((e) => e.category === "WORKOUT" && /ride|bike|cycling/i.test(String(e.type ?? "")))
    .reduce((sum, e) => sum + (eventSeconds(e) ?? 0), 0);

  const bits = [`Bici: ${hours(rideSecs)} en ${rides.length} ${rides.length === 1 ? "salida" : "salidas"}`];
  if (plannedSecs > 0) bits.push(`planificado ${hours(plannedSecs)}`);
  const ctlRows = rows.filter((r) => num(r.ctl) != null);
  const ctl = ctlRows.length ? num(ctlRows[ctlRows.length - 1].ctl) : null;
  const ctlBefore = [...ctlRows].reverse().find((r) => String(r.id) <= addDays(date, -21));
  if (ctl != null) {
    const diff = ctlBefore ? ctl - (num(ctlBefore.ctl) ?? ctl) : null;
    bits.push(`fitness ${Math.round(ctl)}${diff != null ? ` (${diff >= 0 ? "+" : ""}${Math.round(diff)} en 4 semanas)` : ""}`);
  }
  const diary = await diarySummary(env).catch(() => null);
  return {
    title: "Revisión semanal",
    body: bits.join(" · ") + (diary ? `\n${diary}` : ""),
    tag: "revision-semanal", ttl: 24 * 3600,
  };
}

// ---------------------------------------------------------------------------
// Page, service worker and icon
// ---------------------------------------------------------------------------

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="40" fill="#101418"/><circle cx="62" cy="132" r="34" fill="none" stroke="#f2f5f7" stroke-width="10"/><circle cx="132" cy="132" r="34" fill="none" stroke="#f2f5f7" stroke-width="10"/><path d="M62 132 92 76h34l6 56M92 76l40 56" fill="none" stroke="#ffb454" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const SERVICE_WORKER = `
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(data.title || "The Wolf Race", {
    body: data.body || "",
    tag: data.tag || undefined,
    icon: "/push-icon.svg",
    badge: "/push-icon.svg",
    data: { url: data.url || "/notificaciones" },
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/notificaciones";
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const client of list) if ("focus" in client) { client.navigate(url); return client.focus(); }
    return clients.openWindow(url);
  }));
});
`;

function page(env: PushEnv) {
  const publicKey = env.VAPID_PUBLIC_KEY ?? "";
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Avisos · The Wolf Race</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/push-icon.svg">
<meta name="theme-color" content="#101418">
<style>
body{font-family:system-ui,sans-serif;background:#101418;color:#f2f5f7;max-width:26rem;margin:0 auto;padding:2rem 1.25rem;line-height:1.5}
input,button{width:100%;box-sizing:border-box;padding:.8rem;border-radius:.6rem;border:1px solid #39424c;font-size:1rem;margin:.4rem 0}
input{background:#171d23;color:inherit}
button{background:#ffb454;color:#101418;border:0;font-weight:650;cursor:pointer}
button.secondary{background:#232b33;color:#f2f5f7}
#estado{min-height:1.5em;color:#c8d2da}
small{color:#93a1ad}
</style></head><body>
<h1>Avisos</h1>
<p>Recuperación a las 7:30, alerta si sale de tu rango, entreno de mañana a las 20:00 y revisión semanal el domingo.</p>
<input type="password" id="password" placeholder="Contraseña del servidor" autocomplete="current-password">
<button id="activar">Activar notificaciones</button>
<button id="prueba" class="secondary">Enviar una de prueba</button>
<button id="desactivar" class="secondary">Desactivar en este dispositivo</button>
<p id="estado"></p>
<small>En iPhone, añade primero esta página a la pantalla de inicio y ábrela desde ahí.</small>
<script>
const PUBLIC_KEY = ${JSON.stringify(publicKey)};
const estado = document.getElementById("estado");
const say = (t) => { estado.textContent = t; };
function keyBytes(base64) {
  const pad = "=".repeat((4 - base64.length % 4) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function registration() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) throw new Error("Este navegador no admite notificaciones push.");
  return navigator.serviceWorker.register("/sw.js", { scope: "/" });
}
async function post(path, extra) {
  const password = document.getElementById("password").value;
  if (!password) throw new Error("Escribe la contraseña del servidor.");
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password, ...extra }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Algo ha fallado (" + res.status + ").");
  return data;
}
document.getElementById("activar").onclick = async () => {
  try {
    if (!PUBLIC_KEY) throw new Error("Falta configurar VAPID_PUBLIC_KEY en Cloudflare.");
    const reg = await registration();
    if (await Notification.requestPermission() !== "granted") throw new Error("Permiso de notificaciones denegado.");
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(PUBLIC_KEY) });
    await post("/push/subscribe", { subscription: sub.toJSON() });
    say("Notificaciones activadas en este dispositivo.");
  } catch (e) { say(e.message); }
};
document.getElementById("prueba").onclick = async () => {
  try { await post("/push/test", {}); say("Prueba enviada."); } catch (e) { say(e.message); }
};
document.getElementById("desactivar").onclick = async () => {
  try {
    const reg = await registration();
    const sub = await reg.pushManager.getSubscription();
    if (sub) { await post("/push/unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
    say("Notificaciones desactivadas en este dispositivo.");
  } catch (e) { say(e.message); }
};
registration().then(async (reg) => {
  const sub = await reg.pushManager.getSubscription();
  if (sub) say("Este dispositivo ya está suscrito.");
}).catch(() => {});
</script></body></html>`;
}
