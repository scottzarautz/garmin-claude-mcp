// The Wolf Race como web app propia: fase 1, datos y confianza.
//
// Principios de esta fase:
// - Un único FTP vigente, con historial y estado (confirmado o provisional).
//   El eFTP de intervals.icu se muestra aparte y nunca se mezcla en silencio.
// - Cada dato externo lleva fuente, fecha del dato y hora de captura, y se
//   guarda un snapshot diario en D1 para que los números no cambien sin dejar
//   rastro.
// - TSB = CTL - ATL, calculado aquí, no copiado de ninguna pantalla.
// - La recuperación muestra su fórmula y el peso de cada señal.
// - Nada subjetivo viene precargado: los campos nacen vacíos.
//
// Rutas:
//   GET  /app            página de la app
//   POST /api/login      { password } -> cookie de sesión
//   GET  /api/estado     estado de hoy con fuentes y cálculos
//   POST /api/ftp        { ftp_w, source, note } confirma o cambia el FTP
//   POST /api/subjetivo  registro subjetivo de hoy, sin valores por defecto
//   GET  /api/export     copia completa de los datos propios en JSON

type AppEnv = {
  DB?: D1Database;
  MCP_PASSWORD?: string;
  INTERVALS_API_KEY?: string;
  INTERVALS_ATHLETE_ID?: string;
  PUSH_TIMEZONE?: string;
};

const INTERVALS_BASE = "https://intervals.icu/api/v1";
const APP_PATHS = new Set(["/app", "/api/login", "/api/estado", "/api/ftp", "/api/subjetivo", "/api/export"]);

export function isAppRoute(pathname: string) {
  return APP_PATHS.has(pathname);
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

function localDate(env: AppEnv, now = new Date()): string {
  const tz = env.PUSH_TIMEZONE || "Europe/Madrid";
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Sesión: cookie derivada de la contraseña, sin guardarla en ningún sitio
// ---------------------------------------------------------------------------

async function sessionToken(password: string): Promise<string> {
  const data = new TextEncoder().encode(`wolf-race-v1:${password}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authed(request: Request, env: AppEnv): Promise<boolean> {
  if (!env.MCP_PASSWORD) return false;
  const cookie = request.headers.get("cookie") ?? "";
  const match = cookie.match(/(?:^|;\s*)wolf_session=([0-9a-f]{64})/);
  if (!match) return false;
  return match[1] === (await sessionToken(env.MCP_PASSWORD));
}

// ---------------------------------------------------------------------------
// Datos externos: intervals.icu, con snapshot en D1
// ---------------------------------------------------------------------------

async function icu(env: AppEnv, path: string): Promise<any> {
  const res = await fetch(`${INTERVALS_BASE}${path}`, {
    headers: { Authorization: `Basic ${btoa(`API_KEY:${env.INTERVALS_API_KEY}`)}` },
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
  return res.json();
}

const WELLNESS_FIELDS = [
  "id", "ctl", "atl", "rampRate", "weight", "hrv", "restingHR",
  "sleepSecs", "sleepScore", "sleepQuality", "avgSleepingHR",
  "bodyFat", "steps", "spO2", "respiration", "stress", "mood", "fatigue", "soreness",
] as const;

function trimWellness(rows: any[]): any[] {
  return rows.map((r) => Object.fromEntries(WELLNESS_FIELDS.filter((f) => r[f] != null).map((f) => [f, r[f]])));
}

async function fetchWellness(env: AppEnv, date: string): Promise<any[]> {
  const rows: any[] = await icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/wellness?oldest=${addDays(date, -42)}`);
  return trimWellness(rows.filter((r) => String(r.id) <= date).sort((a, b) => String(a.id).localeCompare(String(b.id))));
}

export async function captureSnapshot(env: AppEnv): Promise<void> {
  if (!env.DB || !env.INTERVALS_API_KEY || !env.INTERVALS_ATHLETE_ID) return;
  const date = localDate(env);
  const rows = await fetchWellness(env, date);
  await env.DB.prepare(
    `INSERT INTO snapshots (date, source, kind, payload_json, fetched_at) VALUES (?, 'intervals.icu', 'wellness', ?, ?)
     ON CONFLICT(date, source, kind) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at`,
  ).bind(date, JSON.stringify(rows), new Date().toISOString()).run();
}

async function audit(env: AppEnv, action: string, details: unknown) {
  if (!env.DB) return;
  await env.DB.prepare("INSERT INTO audit_log (created_at, actor, action, details_json) VALUES (?, 'usuario', ?, ?)")
    .bind(new Date().toISOString(), action, JSON.stringify(details)).run();
}

// ---------------------------------------------------------------------------
// Cálculos transparentes
// ---------------------------------------------------------------------------

function stats(values: number[]) {
  if (!values.length) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
  return { mean, sd, n: values.length };
}

function recovery(rows: any[]) {
  const latest = [...rows].reverse().find((r) => num(r.hrv) != null || num(r.sleepSecs) != null || num(r.restingHR) != null);
  if (!latest) return null;
  const before = rows.filter((r) => String(r.id) < String(latest.id)).slice(-28);
  const pick = (f: string) => before.map((r) => num(r[f])).filter((v): v is number => v != null);

  const parts: { nombre: string; valor: string; puntos: number; peso: number; detalle: string }[] = [];

  const hrv = num(latest.hrv);
  const hrvStats = stats(pick("hrv"));
  if (hrv != null && hrvStats && hrvStats.n >= 7) {
    const sd = Math.max(hrvStats.sd, hrvStats.mean * 0.08);
    const puntos = clamp(50 + ((hrv - hrvStats.mean) / sd) * 20, 0, 100);
    parts.push({
      nombre: "VFC", valor: `${Math.round(hrv)} ms`, puntos: Math.round(puntos), peso: 40,
      detalle: `media 28 días ${Math.round(hrvStats.mean)} ms (${hrvStats.n} noches)`,
    });
  }

  const rhr = num(latest.restingHR);
  const rhrStats = stats(pick("restingHR"));
  if (rhr != null && rhrStats && rhrStats.n >= 7) {
    const puntos = clamp(50 - (rhr - rhrStats.mean) * 8, 0, 100);
    parts.push({
      nombre: "Pulso en reposo", valor: `${Math.round(rhr)} ppm`, puntos: Math.round(puntos), peso: 25,
      detalle: `media 28 días ${Math.round(rhrStats.mean)} ppm (${rhrStats.n} noches)`,
    });
  }

  const sleepScore = num(latest.sleepScore);
  const sleepSecs = num(latest.sleepSecs);
  if (sleepScore != null) {
    parts.push({
      nombre: "Sueño", valor: `${Math.round(sleepScore)}/100`, puntos: Math.round(clamp(sleepScore, 0, 100)), peso: 35,
      detalle: sleepSecs != null ? `${Math.floor(sleepSecs / 3600)} h ${String(Math.round((sleepSecs % 3600) / 60)).padStart(2, "0")} min` : "sin duración",
    });
  } else if (sleepSecs != null) {
    const puntos = clamp((sleepSecs / (8 * 3600)) * 100, 0, 100);
    parts.push({
      nombre: "Sueño", valor: `${Math.floor(sleepSecs / 3600)} h ${String(Math.round((sleepSecs % 3600) / 60)).padStart(2, "0")} min`,
      puntos: Math.round(puntos), peso: 35, detalle: "puntuado contra 8 h, sin nota de Garmin",
    });
  }

  if (!parts.length) return { fecha_dato: String(latest.id), score: null, partes: [], formula: "Sin señales suficientes todavía." };
  const totalPeso = parts.reduce((a, p) => a + p.peso, 0);
  const score = Math.round(parts.reduce((a, p) => a + p.puntos * p.peso, 0) / totalPeso);
  return {
    fecha_dato: String(latest.id),
    score,
    partes: parts,
    formula: "Media ponderada: VFC 40 %, sueño 35 %, pulso en reposo 25 %. Cada señal se puntúa contra tu media de 28 días; si falta una, su peso se reparte entre las demás.",
  };
}

function load(rows: any[], date: string) {
  const withCtl = rows.filter((r) => num(r.ctl) != null && num(r.atl) != null);
  const latest = withCtl[withCtl.length - 1];
  if (!latest) return null;
  const ctl = num(latest.ctl)!;
  const atl = num(latest.atl)!;
  const weekAgo = [...withCtl].reverse().find((r) => String(r.id) <= addDays(date, -7));
  const monthAgo = [...withCtl].reverse().find((r) => String(r.id) <= addDays(date, -28));
  return {
    fecha_dato: String(latest.id),
    ctl: round1(ctl),
    atl: round1(atl),
    tsb: round1(ctl - atl),
    tsb_formula: "TSB = CTL − ATL, calculado aquí",
    rampa_7d: weekAgo ? round1(ctl - num(weekAgo.ctl)!) : null,
    fitness_28d: monthAgo ? round1(ctl - num(monthAgo.ctl)!) : null,
  };
}

const ZONES: [string, number, number | null][] = [
  ["Z1 Recuperación", 0, 0.55],
  ["Z2 Fondo", 0.56, 0.75],
  ["Z3 Tempo", 0.76, 0.9],
  ["Z4 Umbral", 0.91, 1.05],
  ["Z5 VO2máx", 1.06, 1.2],
  ["Z6 Anaeróbica", 1.21, null],
];

function zones(ftp: number) {
  return ZONES.map(([nombre, lo, hi]) => ({
    nombre,
    desde_w: Math.round(ftp * lo),
    hasta_w: hi == null ? null : Math.round(ftp * hi),
  }));
}

// ---------------------------------------------------------------------------
// Estado completo
// ---------------------------------------------------------------------------

async function estado(env: AppEnv) {
  const date = localDate(env);
  const fetchedAt = new Date().toISOString();
  const rows = await fetchWellness(env, date);
  await captureSnapshot(env).catch(() => {});

  const settingsRows = env.DB
    ? (await env.DB.prepare("SELECT key, value, source, updated_at FROM settings").all()).results as any[]
    : [];
  const settings = Object.fromEntries(settingsRows.map((r) => [r.key, r]));
  const ftp = Number(settings.ftp_w?.value ?? 0) || null;
  const eftp = Number(settings.eftp_intervals_w?.value ?? 0) || null;
  const ftpHistory = env.DB
    ? (await env.DB.prepare("SELECT ftp_w, effective_from, source, note, created_at FROM ftp_history ORDER BY id DESC LIMIT 10").all()).results
    : [];
  const subjective = env.DB
    ? await env.DB.prepare("SELECT * FROM daily_subjective WHERE date = ?").bind(date).first()
    : null;
  const lastSnapshot = env.DB
    ? await env.DB.prepare("SELECT date, source, kind, fetched_at FROM snapshots ORDER BY fetched_at DESC LIMIT 1").first()
    : null;
  const weightRow = [...rows].reverse().find((r) => num(r.weight) != null);

  return {
    fecha: date,
    recuperacion: recovery(rows),
    carga: load(rows, date),
    ftp: {
      vigente_w: ftp,
      estado: settings.ftp_status?.value ?? null,
      fuente: settings.ftp_w?.source ?? null,
      eftp_intervals_w: eftp,
      discrepancia_pct: ftp && eftp ? round1(((eftp - ftp) / ftp) * 100) : null,
      historial: ftpHistory,
      zonas: ftp ? zones(ftp) : [],
    },
    peso: weightRow ? { kg: num(weightRow.weight), fecha_dato: String(weightRow.id), fuente: "intervals.icu" } : null,
    subjetivo_hoy: subjective ?? null,
    fuentes: [
      { nombre: "intervals.icu", capturado_en: fetchedAt, dias: rows.length, ultimo_dato: rows.length ? String(rows[rows.length - 1].id) : null },
      { nombre: "Base de datos propia (D1)", ultimo_snapshot: lastSnapshot ?? null },
    ],
  };
}

// ---------------------------------------------------------------------------
// Rutas
// ---------------------------------------------------------------------------

export async function handleAppRequest(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/app") {
    return new Response(page(), { headers: { "content-type": "text/html;charset=utf-8" } });
  }

  if (request.method === "POST" && url.pathname === "/api/login") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    if (!env.MCP_PASSWORD || String(body?.password ?? "") !== env.MCP_PASSWORD) {
      return Response.json({ error: "Contraseña incorrecta" }, { status: 401 });
    }
    const token = await sessionToken(env.MCP_PASSWORD);
    return Response.json({ ok: true }, {
      headers: { "set-cookie": `wolf_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 86400}` },
    });
  }

  if (!(await authed(request, env))) {
    return Response.json({ error: "Inicia sesión en /app" }, { status: 401 });
  }
  if (!env.DB) return Response.json({ error: "Falta la base de datos D1" }, { status: 503 });

  if (request.method === "GET" && url.pathname === "/api/estado") {
    try {
      return Response.json(await estado(env));
    } catch (e) {
      return Response.json({ error: `No se pudo leer intervals.icu: ${(e as Error).message}` }, { status: 502 });
    }
  }

  if (request.method === "POST" && url.pathname === "/api/ftp") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const ftp = Math.round(Number(body?.ftp_w));
    if (!Number.isFinite(ftp) || ftp < 80 || ftp > 450) {
      return Response.json({ error: "FTP fuera de rango (80-450 W)" }, { status: 400 });
    }
    const source = String(body?.source ?? "Confirmado por el usuario").slice(0, 200);
    const note = body?.note ? String(body.note).slice(0, 500) : null;
    const date = localDate(env);
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ftp_history (ftp_w, effective_from, source, note, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(ftp, date, source, note, now),
      env.DB.prepare("INSERT INTO settings (key, value, source, updated_at) VALUES ('ftp_w', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at")
        .bind(String(ftp), source, now),
      env.DB.prepare("INSERT INTO settings (key, value, source, updated_at) VALUES ('ftp_status', 'confirmado', ?, ?) ON CONFLICT(key) DO UPDATE SET value = 'confirmado', source = excluded.source, updated_at = excluded.updated_at")
        .bind(source, now),
    ]);
    await audit(env, "ftp_confirmado", { ftp_w: ftp, source, note });
    return Response.json({ ok: true, ftp_w: ftp, zonas: zones(ftp) });
  }

  if (request.method === "POST" && url.pathname === "/api/subjetivo") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const field = (name: string) => {
      const v = body?.[name];
      if (v == null || v === "") return null;
      const n = Math.round(Number(v));
      return Number.isFinite(n) && n >= 1 && n <= 10 ? n : undefined;
    };
    const values = ["energia", "piernas", "sueno", "animo", "hambre"].map(field);
    if (values.some((v) => v === undefined)) {
      return Response.json({ error: "Los valores subjetivos van de 1 a 10, o vacíos" }, { status: 400 });
    }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.date ?? "")) ? String(body.date) : localDate(env);
    await env.DB.prepare(
      `INSERT INTO daily_subjective (date, energia, piernas, sueno, animo, hambre, dolor, enfermedad, nota, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date) DO UPDATE SET energia = excluded.energia, piernas = excluded.piernas, sueno = excluded.sueno,
         animo = excluded.animo, hambre = excluded.hambre, dolor = excluded.dolor,
         enfermedad = excluded.enfermedad, nota = excluded.nota, updated_at = excluded.updated_at`,
    ).bind(
      date, values[0], values[1], values[2], values[3], values[4],
      body?.dolor ? String(body.dolor).slice(0, 200) : null,
      body?.enfermedad == null ? null : body.enfermedad ? 1 : 0,
      body?.nota ? String(body.nota).slice(0, 1000) : null,
      new Date().toISOString(),
    ).run();
    await audit(env, "subjetivo_guardado", { date });
    return Response.json({ ok: true, date });
  }

  if (request.method === "GET" && url.pathname === "/api/export") {
    const tables = ["settings", "ftp_history", "daily_subjective", "weight_log", "food_entries", "water_log", "habit_log", "audit_log"];
    const data: Record<string, unknown> = { exportado_en: new Date().toISOString() };
    for (const t of tables) {
      data[t] = (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results;
    }
    data.snapshots = (await env.DB.prepare("SELECT date, source, kind, fetched_at FROM snapshots ORDER BY date").all()).results;
    return Response.json(data, {
      headers: { "content-disposition": `attachment; filename="the-wolf-race-${localDate(env)}.json"` },
    });
  }

  return new Response("Not found", { status: 404 });
}

// ---------------------------------------------------------------------------
// Página
// ---------------------------------------------------------------------------

function page(): string {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>The Wolf Race</title>
<style>
  :root{color-scheme:dark}
  body{font-family:system-ui,sans-serif;background:#101418;color:#f2f5f7;margin:0;padding:1rem;max-width:34rem;margin-inline:auto}
  h1{font-size:1.4rem;margin:.2rem 0 1rem}
  .card{background:#1a2129;border:1px solid #2a333f;border-radius:14px;padding:1rem;margin-bottom:1rem}
  .big{font-size:2.6rem;font-weight:700;line-height:1}
  .muted{color:#9fb0bf;font-size:.85rem}
  .warn{color:#ffb454}
  .row{display:flex;justify-content:space-between;gap:1rem;padding:.35rem 0;border-bottom:1px solid #232c36}
  .row:last-child{border-bottom:0}
  input,select,textarea,button{width:100%;padding:.7rem;border-radius:10px;border:1px solid #2a333f;background:#12181f;color:#f2f5f7;margin:.3rem 0;box-sizing:border-box;font-size:1rem}
  button{background:#ffb454;color:#101418;font-weight:700;border:0}
  button.secondary{background:#232c36;color:#f2f5f7}
  label{font-size:.85rem;color:#9fb0bf}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
  a{color:#ffb454}
</style></head><body>
<h1>🐺 The Wolf Race</h1>

<div class="card" id="login">
  <p class="muted">Tu contraseña de siempre, la misma del MCP. Queda guardada solo como cookie de sesión en este dispositivo.</p>
  <input type="password" id="password" placeholder="Contraseña" autocomplete="current-password">
  <button id="loginBtn">Entrar</button>
  <p class="warn" id="loginError"></p>
</div>

<div id="app" hidden>
  <div class="card">
    <div class="muted">Recuperación · <span id="recFecha"></span></div>
    <div class="big" id="recScore">–</div>
    <div id="recPartes"></div>
    <p class="muted" id="recFormula"></p>
  </div>

  <div class="card">
    <div class="muted">Carga · <span id="cargaFecha"></span></div>
    <div id="carga"></div>
    <p class="muted" id="cargaFormula"></p>
  </div>

  <div class="card">
    <div class="muted">FTP único</div>
    <div class="big" id="ftpValor">–</div>
    <p id="ftpEstado"></p>
    <div id="zonas"></div>
    <label>Confirmar o cambiar el FTP (W)</label>
    <input type="number" id="ftpInput" min="80" max="450" inputmode="numeric">
    <label>De dónde sale</label>
    <select id="ftpSource">
      <option>Test de FTP</option>
      <option>Confirmo el valor actual</option>
      <option>Estimación de intervals.icu</option>
      <option>Otra fuente</option>
    </select>
    <button id="ftpBtn">Guardar FTP</button>
    <p class="muted" id="ftpMsg"></p>
  </div>

  <div class="card">
    <div class="muted">Cómo estás hoy · sin valores precargados</div>
    <div class="grid" id="subjetivo"></div>
    <label>Dolor o molestia (dónde)</label>
    <input type="text" id="dolor" placeholder="Vacío si nada">
    <label>Nota</label>
    <textarea id="nota" rows="2"></textarea>
    <button id="subBtn">Guardar</button>
    <p class="muted" id="subMsg"></p>
  </div>

  <div class="card">
    <div class="muted">Fuentes</div>
    <div id="fuentes"></div>
    <p><a href="/api/export">Descargar copia de tus datos (JSON)</a> · <a href="/notificaciones">Notificaciones</a></p>
  </div>
</div>

<script>
var $ = function(id){ return document.getElementById(id); };
var campos = [["energia","Energía"],["piernas","Piernas"],["sueno","Sueño"],["animo","Ánimo"],["hambre","Hambre"]];
$("subjetivo").innerHTML = campos.map(function(c){
  var opts = '<option value="">Sin registrar</option>';
  for (var i=1;i<=10;i++) opts += '<option value="'+i+'">'+i+'</option>';
  return '<div><label>'+c[1]+' (1-10)</label><select id="sub-'+c[0]+'">'+opts+'</select></div>';
}).join("");

function fila(a,b){ return '<div class="row"><span>'+a+'</span><strong>'+b+'</strong></div>'; }

async function cargar(){
  var res = await fetch("/api/estado");
  if (res.status === 401) { $("login").hidden = false; $("app").hidden = true; return; }
  var d = await res.json();
  $("login").hidden = true; $("app").hidden = false;

  var r = d.recuperacion;
  $("recFecha").textContent = r ? "datos del " + r.fecha_dato : "sin datos";
  $("recScore").textContent = r && r.score != null ? r.score + "/100" : "–";
  $("recPartes").innerHTML = r ? r.partes.map(function(p){
    return fila(p.nombre + " · " + p.valor, p.puntos + " pts · peso " + p.peso + "%") +
      '<div class="muted">' + p.detalle + "</div>";
  }).join("") : "";
  $("recFormula").textContent = r ? r.formula : "";

  var c = d.carga;
  $("cargaFecha").textContent = c ? "datos del " + c.fecha_dato : "sin datos";
  $("carga").innerHTML = c ?
    fila("Fitness (CTL)", c.ctl) + fila("Fatiga (ATL)", c.atl) + fila("Forma (TSB)", c.tsb) +
    fila("Rampa 7 días", c.rampa_7d == null ? "–" : c.rampa_7d) +
    fila("Fitness 28 días", c.fitness_28d == null ? "–" : (c.fitness_28d >= 0 ? "+" : "") + c.fitness_28d) : "";
  $("cargaFormula").textContent = c ? c.tsb_formula : "";

  var f = d.ftp;
  $("ftpValor").textContent = f.vigente_w ? f.vigente_w + " W" : "–";
  $("ftpInput").value = f.vigente_w || "";
  $("ftpEstado").innerHTML = f.estado === "confirmado"
    ? "Confirmado · " + (f.fuente || "")
    : '<span class="warn">Provisional, pendiente de confirmar.</span> intervals.icu estima ' +
      f.eftp_intervals_w + " W (" + (f.discrepancia_pct >= 0 ? "+" : "") + f.discrepancia_pct +
      "%). Hasta que lo confirmes, las zonas de abajo usan " + f.vigente_w + " W y son provisionales.";
  $("zonas").innerHTML = f.zonas.map(function(z){
    return fila(z.nombre, z.desde_w + (z.hasta_w ? "–" + z.hasta_w : "+") + " W");
  }).join("");

  if (d.subjetivo_hoy) {
    campos.forEach(function(c){
      var v = d.subjetivo_hoy[c[0]];
      if (v != null) $("sub-" + c[0]).value = String(v);
    });
    $("dolor").value = d.subjetivo_hoy.dolor || "";
    $("nota").value = d.subjetivo_hoy.nota || "";
  }

  $("fuentes").innerHTML = d.fuentes.map(function(s){
    var extra = s.capturado_en ? "capturado " + new Date(s.capturado_en).toLocaleString("es-ES") +
      " · último dato " + s.ultimo_dato + " · " + s.dias + " días" :
      (s.ultimo_snapshot ? "último snapshot " + new Date(s.ultimo_snapshot.fetched_at).toLocaleString("es-ES") : "sin snapshots aún");
    return fila(s.nombre, "") + '<div class="muted">' + extra + "</div>";
  }).join("") + (d.peso ? fila("Peso", d.peso.kg + " kg") + '<div class="muted">' + d.peso.fuente + " · " + d.peso.fecha_dato + "</div>" : "");
}

$("loginBtn").onclick = async function(){
  var res = await fetch("/api/login", { method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({ password: $("password").value }) });
  if (!res.ok) { $("loginError").textContent = "Contraseña incorrecta."; return; }
  $("loginError").textContent = "";
  cargar();
};
$("password").addEventListener("keydown", function(e){ if (e.key === "Enter") $("loginBtn").click(); });

$("ftpBtn").onclick = async function(){
  var res = await fetch("/api/ftp", { method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({ ftp_w: Number($("ftpInput").value), source: $("ftpSource").value }) });
  var d = await res.json();
  $("ftpMsg").textContent = res.ok ? "FTP guardado: " + d.ftp_w + " W. Zonas recalculadas." : d.error;
  if (res.ok) cargar();
};

$("subBtn").onclick = async function(){
  var body = { dolor: $("dolor").value || null, nota: $("nota").value || null };
  campos.forEach(function(c){
    var v = $("sub-" + c[0]).value;
    body[c[0]] = v === "" ? null : Number(v);
  });
  var res = await fetch("/api/subjetivo", { method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify(body) });
  $("subMsg").textContent = res.ok ? "Guardado." : "No se pudo guardar.";
};

cargar();
</script>
</body></html>`;
}
