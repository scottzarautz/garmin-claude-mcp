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
  AI?: any;
  MCP_PASSWORD?: string;
  INTERVALS_API_KEY?: string;
  INTERVALS_ATHLETE_ID?: string;
  PUSH_TIMEZONE?: string;
};

const INTERVALS_BASE = "https://intervals.icu/api/v1";
const APP_PATHS = new Set([
  "/app", "/api/login", "/api/estado", "/api/ftp", "/api/subjetivo", "/api/export",
  "/api/diario", "/api/comida", "/api/alimentos", "/api/agua", "/api/habito", "/api/objetivos",
  "/api/entreno", "/api/entreno/enviar", "/api/coach", "/api/comida/foto", "/api/carrera", "/api/carrera/ajustes", "/api/carrera/material", "/api/carrera/tolerancia", "/api/carrera/ruta", "/api/gimnasio", "/api/gimnasio/sesion", "/api/gimnasio/serie", "/api/gimnasio/finalizar", "/api/gimnasio/ejercicio",
]);

export function isAppRoute(pathname: string) {
  return APP_PATHS.has(pathname) || pathname.startsWith("/api/comida/") || pathname.startsWith("/api/alimentos/") || pathname.startsWith("/api/gimnasio/serie/");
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
  "bodyFat", "steps", "spO2", "respiration", "stress", "mood", "fatigue", "soreness", "bodyBattery", "bodyBatteryCharged", "bodyBatteryDrained", "avgWakingRespiration",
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
    cuerpo: (() => {
      const latest = [...rows].reverse().find((r) => num(r.hrv) != null || num(r.sleepSecs) != null);
      return latest ? {
        fecha_dato: String(latest.id),
        body_battery: num(latest.bodyBattery), estres: num(latest.stress),
        spo2: num(latest.spO2), respiracion: num(latest.respiration) ?? num(latest.avgWakingRespiration),
        pasos: num(latest.steps), grasa_pct: num(latest.bodyFat),
      } : null;
    })(),
    peso: weightRow ? { kg: num(weightRow.weight), fecha_dato: String(weightRow.id), fuente: "intervals.icu" } : null,
    subjetivo_hoy: subjective ?? null,
    series: rows.map((r) => ({
      fecha: String(r.id), ctl: num(r.ctl), atl: num(r.atl),
      tsb: num(r.ctl) != null && num(r.atl) != null ? round1(num(r.ctl)! - num(r.atl)!) : null,
      hrv: num(r.hrv), rhr: num(r.restingHR),
      sueno_h: num(r.sleepSecs) != null ? round1(num(r.sleepSecs)! / 3600) : null,
      peso: num(r.weight),
    })),
    fuentes: [
      { nombre: "intervals.icu", capturado_en: fetchedAt, dias: rows.length, ultimo_dato: rows.length ? String(rows[rows.length - 1].id) : null },
      { nombre: "Base de datos propia (D1)", ultimo_snapshot: lastSnapshot ?? null },
    ],
  };
}


// ---------------------------------------------------------------------------
// Diario: comida, agua y hábitos (fase 2)
// ---------------------------------------------------------------------------

async function settingNum(env: AppEnv, key: string, fallback: number): Promise<number> {
  if (!env.DB) return fallback;
  const row: any = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  const v = Number(row?.value);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

async function activityKcal(env: AppEnv, date: string): Promise<{ kcal: number; actividades: number }> {
  try {
    const acts: any[] = await icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/activities?oldest=${date}&newest=${date}`);
    const today = acts.filter((a) => String(a.start_date_local).slice(0, 10) === date);
    const kcal = today.reduce((sum, a) => {
      const c = num(a.calories);
      if (c != null) return sum + c;
      const j = num(a.icu_joules);
      return sum + (j != null ? j / 1000 : 0); // 1 kJ mecánico ≈ 1 kcal metabólica
    }, 0);
    return { kcal: Math.round(kcal), actividades: today.length };
  } catch {
    return { kcal: 0, actividades: 0 };
  }
}

async function diario(env: AppEnv, date: string) {
  const db = env.DB!;
  const [entries, water, habitDefs, habitLog, foods, gasto] = await Promise.all([
    db.prepare("SELECT * FROM food_entries WHERE date = ? ORDER BY id").bind(date).all(),
    db.prepare("SELECT COALESCE(SUM(ml), 0) AS total FROM water_log WHERE date = ?").bind(date).first() as Promise<any>,
    db.prepare("SELECT habit FROM habit_defs WHERE active = 1 ORDER BY sort, habit").all(),
    db.prepare("SELECT habit, done FROM habit_log WHERE date = ?").bind(date).all(),
    db.prepare("SELECT * FROM foods ORDER BY favorite DESC, name").all(),
    activityKcal(env, date),
  ]);
  const rows = entries.results as any[];
  const sum = (f: string) => round1(rows.reduce((a, r) => a + (num(r[f]) ?? 0), 0));
  const totals = {
    kcal: Math.round(sum("kcal")), carbs_g: sum("carbs_g"), protein_g: sum("protein_g"),
    fat_g: sum("fat_g"), fiber_g: sum("fiber_g"), sodium_mg: Math.round(sum("sodium_mg")),
  };

  const [baseKcal, proteinPerKg, fatG, waterGoal] = await Promise.all([
    settingNum(env, "nutrition_base_kcal", 2242),
    settingNum(env, "protein_g_per_kg", 2.0),
    settingNum(env, "fat_g", 74),
    settingNum(env, "water_goal_ml", 3000),
  ]);
  const weightRow: any = await db.prepare("SELECT kg FROM weight_log ORDER BY date DESC, id DESC LIMIT 1").first();
  const kg = num(weightRow?.kg) ?? 84.3;
  const proteinG = Math.round(proteinPerKg * kg);
  const objetivoKcal = Math.round(baseKcal + gasto.kcal);
  const carbsG = Math.max(0, Math.round((objetivoKcal - proteinG * 4 - fatG * 9) / 4));

  const doneMap = Object.fromEntries((habitLog.results as any[]).map((r) => [r.habit, r.done === 1]));
  const trendRows = (await db.prepare(
    `SELECT date, SUM(kcal) AS kcal, SUM(protein_g) AS protein_g FROM food_entries
     WHERE date >= ? GROUP BY date ORDER BY date`,
  ).bind(addDays(date, -13)).all()).results as any[];
  const waterRows = (await db.prepare(
    "SELECT date, SUM(ml) AS ml FROM water_log WHERE date >= ? GROUP BY date ORDER BY date",
  ).bind(addDays(date, -13)).all()).results as any[];
  const tendencia = Array.from({ length: 14 }, (_, i) => {
    const d = addDays(date, i - 13);
    const f = trendRows.find((r) => r.date === d);
    const w = waterRows.find((r) => r.date === d);
    return { fecha: d, kcal: Math.round(num(f?.kcal) ?? 0), proteina_g: Math.round(num(f?.protein_g) ?? 0), agua_ml: Number(w?.ml ?? 0) };
  });
  return {
    fecha: date,
    comidas: rows,
    totales: totals,
    objetivo: {
      kcal: objetivoKcal, carbs_g: carbsG, protein_g: proteinG, fat_g: fatG,
      base_descanso_kcal: baseKcal, gasto_entreno_kcal: gasto.kcal, actividades: gasto.actividades,
      formula: "Objetivo = base de descanso + gasto real del entreno ya hecho. Proteína fija por kg, grasa fija, el resto hidratos. Base y proteína editables; la base viene de la app anterior y es provisional.",
      peso_usado_kg: kg,
    },
    restante: {
      kcal: objetivoKcal - totals.kcal,
      carbs_g: round1(carbsG - totals.carbs_g),
      protein_g: round1(proteinG - totals.protein_g),
      fat_g: round1(fatG - totals.fat_g),
    },
    agua: { ml: Number(water?.total ?? 0), objetivo_ml: waterGoal },
    habitos: (habitDefs.results as any[]).map((r) => ({ habit: r.habit, done: doneMap[r.habit] ?? false })),
    catalogo: foods.results,
    tendencia,
  };
}

export async function diarySummary(env: AppEnv): Promise<string | null> {
  if (!env.DB) return null;
  const date = localDate(env);
  const d = await diario(env, date);
  const done = d.habitos.filter((h) => h.done).length;
  return `Diario de hoy: ${d.totales.kcal}/${d.objetivo.kcal} kcal, proteína ${Math.round(d.totales.protein_g)}/${d.objetivo.protein_g} g, agua ${(d.agua.ml / 1000).toFixed(1)}/${(d.agua.objetivo_ml / 1000).toFixed(1)} l, hábitos ${done}/${d.habitos.length}.`;
}


// ---------------------------------------------------------------------------
// Gimnasio (fase 3)
// ---------------------------------------------------------------------------

const epley = (weight: number, reps: number) => round1(weight * (1 + reps / 30));

async function gimnasio(env: AppEnv) {
  const db = env.DB!;
  const date = localDate(env);
  const [routines, routineEx, exercises, active, history] = await Promise.all([
    db.prepare("SELECT * FROM routines WHERE active = 1 ORDER BY id").all(),
    db.prepare(
      `SELECT re.*, e.name AS exercise_name, e.muscle, b.name AS backup_name
       FROM routine_exercises re
       JOIN exercises e ON e.id = re.exercise_id
       LEFT JOIN exercises b ON b.id = re.backup_exercise_id
       ORDER BY re.routine_id, re.sort`,
    ).all(),
    db.prepare("SELECT * FROM exercises WHERE active = 1 ORDER BY muscle, name").all(),
    db.prepare("SELECT * FROM gym_sessions WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1").first() as Promise<any>,
    db.prepare(
      `SELECT s.id AS session_id, s.date, gs.exercise_id, gs.kind, gs.weight_kg, gs.reps, gs.rir, gs.seconds
       FROM gym_sets gs JOIN gym_sessions s ON s.id = gs.session_id
       WHERE s.finished_at IS NOT NULL AND s.date >= ?
       ORDER BY s.date DESC, gs.id`,
    ).bind(addDays(date, -90)).all(),
  ]);

  const hist = history.results as any[];
  const hard = hist.filter((s) => s.kind !== "calentamiento" && num(s.reps) != null && num(s.reps)! > 0);
  const muscleOf = Object.fromEntries((exercises.results as any[]).map((e) => [e.id, e.muscle]));
  const nameOf = Object.fromEntries((exercises.results as any[]).map((e) => [e.id, e.name]));

  // Última sesión por ejercicio, para precargar y sugerir progresión.
  const lastByExercise: Record<number, { date: string; sets: any[] }> = {};
  for (const s of hard) {
    const cur = lastByExercise[s.exercise_id];
    if (!cur) lastByExercise[s.exercise_id] = { date: s.date, sets: [s] };
    else if (cur.date === s.date) cur.sets.push(s);
  }

  const suggestion = (re: any) => {
    const last = lastByExercise[re.exercise_id];
    if (!last) return { texto: "Sin registro previo: empieza conservador, RIR 3.", peso_sugerido: null };
    const weights = last.sets.map((s) => num(s.weight_kg)).filter((v): v is number => v != null);
    const topWeight = weights.length ? Math.max(...weights) : null;
    const allTop = last.sets.every((s) => num(s.reps)! >= re.reps_max && (num(s.rir) ?? 0) >= re.target_rir);
    const anyLow = last.sets.some((s) => num(s.reps)! < re.reps_min);
    const legMuscle = /cuádriceps|isquios|glúteo|gemelo/i.test(re.muscle);
    if (allTop && topWeight != null) {
      const inc = legMuscle ? 5 : 2.5;
      return { texto: `La última vez completaste el rango con margen: sube ${inc} kg.`, peso_sugerido: topWeight + inc };
    }
    if (anyLow && topWeight != null) {
      return { texto: "La última vez no llegaste al mínimo de repeticiones: repite peso y busca técnica.", peso_sugerido: topWeight };
    }
    return { texto: "Repite peso y suma repeticiones dentro del rango.", peso_sugerido: topWeight };
  };

  // Volumen semanal y fatiga reciente por músculo: series duras, sin calentamiento.
  const week = hard.filter((s) => s.date >= addDays(date, -6));
  const recent = hard.filter((s) => s.date >= addDays(date, -2));
  const countByMuscle = (rows: any[]) => {
    const out: Record<string, number> = {};
    for (const s of rows) out[muscleOf[s.exercise_id] ?? "?"] = (out[muscleOf[s.exercise_id] ?? "?"] ?? 0) + 1;
    return Object.entries(out).map(([muscle, series]) => ({ muscle, series })).sort((a, b) => b.series - a.series);
  };

  // Récords: mejor 1RM estimado (Epley, series de 12 repeticiones o menos).
  const prMap: Record<number, any> = {};
  for (const s of hard) {
    const w = num(s.weight_kg);
    const r = num(s.reps);
    if (w == null || r == null || r > 12 || w <= 0) continue;
    const est = epley(w, r);
    if (!prMap[s.exercise_id] || est > prMap[s.exercise_id].rm_estimado) {
      prMap[s.exercise_id] = { ejercicio: nameOf[s.exercise_id], rm_estimado: est, peso: w, reps: r, fecha: s.date };
    }
  }

  let activeSets: any[] = [];
  if (active) {
    activeSets = (await db.prepare(
      `SELECT gs.*, e.name AS exercise_name FROM gym_sets gs
       JOIN exercises e ON e.id = gs.exercise_id WHERE gs.session_id = ? ORDER BY gs.id`,
    ).bind(active.id).all()).results as any[];
  }

  // Aviso de interferencia: pierna dura antes de una salida larga.
  let interferencia: string | null = null;
  try {
    const tomorrow = addDays(date, 1);
    const events: any[] = await icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/events?oldest=${tomorrow}&newest=${addDays(date, 2)}`);
    const longRide = events.find((e) =>
      e.category === "WORKOUT" && /ride|bike|cycling/i.test(String(e.type ?? "")) &&
      (num(e.moving_time) ?? num(e.workout_doc?.duration) ?? 0) >= 9000);
    if (longRide) {
      interferencia = `Tienes una salida larga el ${String(longRide.start_date_local).slice(0, 10)} (${longRide.name ?? "bici"}). Si hoy haces pierna, que sea ligera: RIR 3-4 y sin llegar al fallo.`;
    }
  } catch { /* sin aviso si intervals no responde */ }

  const sessionsWeek = (await db.prepare(
    "SELECT COUNT(*) AS n FROM gym_sessions WHERE finished_at IS NOT NULL AND date >= ?",
  ).bind(addDays(date, -6)).first()) as any;

  return {
    fecha: date,
    rutinas: (routines.results as any[]).map((r) => ({
      ...r,
      ejercicios: (routineEx.results as any[])
        .filter((re) => re.routine_id === r.id)
        .map((re) => ({
          ...re,
          ultima_vez: lastByExercise[re.exercise_id]
            ? { fecha: lastByExercise[re.exercise_id].date, series: lastByExercise[re.exercise_id].sets.map((s) => ({ peso: s.weight_kg, reps: s.reps, rir: s.rir })) }
            : null,
          sugerencia: suggestion(re),
        })),
    })),
    catalogo: exercises.results,
    sesion_activa: active ? { ...active, series: activeSets } : null,
    semana: {
      sesiones: Number(sessionsWeek?.n ?? 0),
      volumen_por_musculo: countByMuscle(week),
      fatiga_reciente: countByMuscle(recent),
      nota: "Series duras de los últimos 7 días, sin calentamiento. La movilidad no cuenta como fuerza.",
    },
    records: Object.values(prMap).sort((a: any, b: any) => b.rm_estimado - a.rm_estimado),
    interferencia,
  };
}


// ---------------------------------------------------------------------------
// Análisis de entreno (fase 4)
// ---------------------------------------------------------------------------

function mondayOf(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return addDays(date, -dow);
}

async function entreno(env: AppEnv) {
  const date = localDate(env);
  const monday = mondayOf(date);
  const sunday = addDays(monday, 6);
  const [activities, events] = await Promise.all([
    icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/activities?oldest=${addDays(date, -42)}`) as Promise<any[]>,
    icu(env, `/athlete/${env.INTERVALS_ATHLETE_ID}/events?oldest=${monday}&newest=${sunday}`) as Promise<any[]>,
  ]);
  const rides = activities
    .filter((a) => /ride|bike|cycling/i.test(String(a.type ?? "")))
    .sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local)));
  const secs = (a: any) => num(a.moving_time) ?? num(a.elapsed_time) ?? 0;
  const eventSecs = (e: any) => num(e.moving_time) ?? num(e.elapsed_time) ?? num(e.duration) ?? num(e.workout_doc?.duration) ?? 0;

  const weekRides = rides.filter((a) => {
    const d = String(a.start_date_local).slice(0, 10);
    return d >= monday && d <= sunday;
  });
  const planned = events.filter((e) => e.category === "WORKOUT");
  const plannedPast = planned.filter((e) => String(e.start_date_local).slice(0, 10) <= date);
  const plannedSecs = planned.reduce((s, e) => s + eventSecs(e), 0);
  const plannedPastSecs = plannedPast.reduce((s, e) => s + eventSecs(e), 0);
  const doneSecs = weekRides.reduce((s, a) => s + secs(a), 0);
  const tss = (rows: any[]) => Math.round(rows.reduce((s, a) => s + (num(a.icu_training_load) ?? 0), 0));

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(monday, i);
    const dayPlanned = planned.filter((e) => String(e.start_date_local).slice(0, 10) === d);
    const dayDone = weekRides.filter((a) => String(a.start_date_local).slice(0, 10) === d);
    return {
      fecha: d,
      futuro: d > date,
      planificado: dayPlanned.map((e) => ({ nombre: e.name ?? e.type, minutos: Math.round(eventSecs(e) / 60) })),
      realizado: dayDone.map((a) => ({ nombre: a.name ?? a.type, minutos: Math.round(secs(a) / 60), tss: Math.round(num(a.icu_training_load) ?? 0) })),
    };
  });

  // Distribución de intensidad 7 días desde los tiempos en zona de intervals.
  const last7 = rides.filter((a) => String(a.start_date_local).slice(0, 10) >= addDays(date, -6));
  const zoneSecs: number[] = [];
  for (const a of last7) {
    const zones = Array.isArray(a.icu_zone_times) ? a.icu_zone_times : [];
    zones.forEach((z: any, i: number) => {
      const v = typeof z === "number" ? z : num(z?.secs) ?? num(z?.time) ?? 0;
      zoneSecs[i] = (zoneSecs[i] ?? 0) + v;
    });
  }
  const zoneTotal = zoneSecs.reduce((a, b) => a + b, 0);
  const intensidad = zoneTotal > 0
    ? {
        zonas_pct: zoneSecs.map((s) => Math.round((s / zoneTotal) * 100)),
        z1_z2_pct: Math.round((((zoneSecs[0] ?? 0) + (zoneSecs[1] ?? 0)) / zoneTotal) * 100),
        objetivo_z1_z2_pct: 80,
        nota: "Tiempo en zonas de potencia de los últimos 7 días, según intervals.icu.",
      }
    : null;

  const recientes = rides.slice(0, 10).map((a) => {
    const avg = num(a.icu_average_watts) ?? num(a.average_watts);
    const np = num(a.icu_weighted_avg_watts);
    return {
      id: String(a.id),
      fecha: String(a.start_date_local).slice(0, 10),
      nombre: a.name ?? a.type,
      minutos: Math.round(secs(a) / 60),
      km: num(a.distance) != null ? round1(num(a.distance)! / 1000) : null,
      desnivel_m: num(a.total_elevation_gain) != null ? Math.round(num(a.total_elevation_gain)!) : null,
      potencia_media: avg != null ? Math.round(avg) : null,
      np: np != null ? Math.round(np) : null,
      variabilidad: avg && np ? round1(np / avg) : null,
      if: num(a.icu_intensity) != null ? round1(num(a.icu_intensity)! / 100) : null,
      tss: Math.round(num(a.icu_training_load) ?? 0),
      fc_media: num(a.average_heartrate) != null ? Math.round(num(a.average_heartrate)!) : null,
      cadencia: num(a.average_cadence) != null ? Math.round(num(a.average_cadence)!) : null,
      desacoplamiento_pct: num(a.decoupling) != null ? round1(num(a.decoupling)!) : null,
      velocidad_kmh: num(a.average_speed) != null ? round1(num(a.average_speed)! * 3.6) : null,
      fc_max: num(a.max_heartrate) != null ? Math.round(num(a.max_heartrate)!) : null,
      potencia_max: num(a.max_watts) != null ? Math.round(num(a.max_watts)!) : null,
      calorias: num(a.calories) != null ? Math.round(num(a.calories)!) : null,
      trabajo_kj: num(a.icu_joules) != null ? Math.round(num(a.icu_joules)! / 1000) : null,
      eficiencia: num(a.icu_efficiency_factor) != null ? round1(num(a.icu_efficiency_factor)!) : null,
      temperatura: num(a.average_temp) != null ? Math.round(num(a.average_temp)!) : null,
      zonas_pct: (() => {
        const zt = Array.isArray(a.icu_zone_times) ? a.icu_zone_times.map((z: any) => num(z?.secs) ?? 0) : [];
        const total = zt.reduce((x: number, y: number) => x + y, 0);
        return total > 0 ? zt.slice(0, 6).map((s: number) => Math.round(s / total * 100)) : null;
      })(),
    };
  });

  // Durabilidad: salida larga más reciente de 2 h o más, primera contra
  // segunda mitad en potencia/FC, y potencia de la última hora.
  let durabilidad: any = null;
  const longRide = rides.find((a) => secs(a) >= 7200);
  if (longRide) {
    try {
      const raw: any[] = await icu(env, `/activity/${encodeURIComponent(longRide.id)}/streams?types=time,watts,heartrate`);
      const by: Record<string, any[]> = {};
      for (const s of raw) by[s.type] = s.data ?? [];
      const time = by.time ?? [];
      const watts = by.watts ?? [];
      const hr = by.heartrate ?? [];
      const n = Math.min(time.length, watts.length, hr.length);
      if (n > 600) {
        const mid = Math.floor(n / 2);
        const avg = (arr: any[], from: number, to: number) => {
          const vals = arr.slice(from, to).filter((v) => typeof v === "number" && v > 0);
          return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
        };
        const p1 = avg(watts, 0, mid), p2 = avg(watts, mid, n);
        const h1 = avg(hr, 0, mid), h2 = avg(hr, mid, n);
        const lastHourStart = Math.max(0, n - 3600);
        const pLast = avg(watts, lastHourStart, n);
        const pFirst = avg(watts, 0, Math.min(3600, n));
        durabilidad = {
          fecha: String(longRide.start_date_local).slice(0, 10),
          nombre: longRide.name ?? longRide.type,
          minutos: Math.round(secs(longRide) / 60),
          potencia_primera_mitad: p1 != null ? Math.round(p1) : null,
          potencia_segunda_mitad: p2 != null ? Math.round(p2) : null,
          desacoplamiento_pct: p1 && p2 && h1 && h2
            ? round1(((p1 / h1 - p2 / h2) / (p1 / h1)) * 100) : null,
          potencia_ultima_hora: pLast != null ? Math.round(pLast) : null,
          potencia_primera_hora: pFirst != null ? Math.round(pFirst) : null,
          nota: "Desacoplamiento menor del 5 % en una larga Z2 indica buena base aeróbica. Se calcula con los streams de potencia y FC de intervals.icu.",
        };
      }
    } catch { /* durabilidad opcional */ }
  }

  return {
    fecha: date,
    semana: {
      lunes: monday, domingo: sunday,
      planificado_h: round1(plannedSecs / 3600),
      planificado_hasta_hoy_h: round1(plannedPastSecs / 3600),
      realizado_h: round1(doneSecs / 3600),
      cumplimiento_pct: plannedPastSecs > 0 ? Math.round((doneSecs / plannedPastSecs) * 100) : null,
      tss_semana: tss(weekRides),
      dias: days,
      nota: "El cumplimiento solo cuenta lo planificado hasta hoy; las sesiones futuras no son sesiones saltadas.",
    },
    intensidad,
    recientes,
    durabilidad,
    indicadores: (() => {
      const cargaDia = (d: string) => activities
        .filter((a) => String(a.start_date_local).slice(0, 10) === d)
        .reduce((s, a) => s + (num(a.icu_training_load) ?? 0), 0);
      const ultimos7 = Array.from({ length: 7 }, (_, i) => cargaDia(addDays(date, i - 6)));
      const ultimos28 = Array.from({ length: 28 }, (_, i) => cargaDia(addDays(date, i - 27)));
      const media7 = ultimos7.reduce((a, b) => a + b, 0) / 7;
      const media28 = ultimos28.reduce((a, b) => a + b, 0) / 28;
      const sd = Math.sqrt(ultimos7.reduce((s, v) => s + (v - media7) ** 2, 0) / 7);
      return {
        acwr: media28 > 0 ? round1(media7 / media28) : null,
        monotonia: sd > 0 ? round1(media7 / sd) : null,
        strain: sd > 0 ? Math.round(ultimos7.reduce((a, b) => a + b, 0) * (media7 / sd)) : null,
        tss_7d: Math.round(ultimos7.reduce((a, b) => a + b, 0)),
      };
    })(),
    comparar: (() => {
      const bloque = (desde: string, hasta: string) => {
        const rowsB = rides.filter((a) => { const d = String(a.start_date_local).slice(0, 10); return d >= desde && d <= hasta; });
        const media = (f: string) => {
          const vals = rowsB.map((a) => num(a[f])).filter((v): v is number => v != null && v > 0);
          return vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
        };
        return {
          sesiones: rowsB.length,
          horas: round1(rowsB.reduce((s, a) => s + secs(a), 0) / 3600),
          km: Math.round(rowsB.reduce((s, a) => s + (num(a.distance) ?? 0), 0) / 1000),
          desnivel: Math.round(rowsB.reduce((s, a) => s + (num(a.total_elevation_gain) ?? 0), 0)),
          tss: Math.round(rowsB.reduce((s, a) => s + (num(a.icu_training_load) ?? 0), 0)),
          np: media("icu_weighted_avg_watts") != null ? Math.round(media("icu_weighted_avg_watts")!) : null,
          cadencia: media("average_cadence") != null ? Math.round(media("average_cadence")!) : null,
          fc: media("average_heartrate") != null ? Math.round(media("average_heartrate")!) : null,
        };
      };
      return {
        actual: bloque(addDays(date, -27), date),
        anterior: bloque(addDays(date, -55), addDays(date, -28)),
      };
    })(),
    reparto: (() => {
      const porTipo = new Map<string, { sesiones: number; tss: number; minutos: number }>();
      for (const a of activities) {
        const d = String(a.start_date_local).slice(0, 10);
        if (d < addDays(date, -27)) continue;
        const tipo = /ride|bike|cycling/i.test(String(a.type ?? "")) ? "Bici"
          : /weight|strength/i.test(String(a.type ?? "")) ? "Fuerza"
          : /walk|hike/i.test(String(a.type ?? "")) ? "Caminar"
          : /row/i.test(String(a.type ?? "")) ? "Remo" : String(a.type ?? "Otro");
        const cur = porTipo.get(tipo) ?? { sesiones: 0, tss: 0, minutos: 0 };
        cur.sesiones++; cur.tss += Math.round(num(a.icu_training_load) ?? 0); cur.minutos += Math.round(secs(a) / 60);
        porTipo.set(tipo, cur);
      }
      return [...porTipo.entries()].map(([tipo, v]) => ({ tipo, ...v })).sort((a, b) => b.tss - a.tss);
    })(),
    heatmap: Array.from({ length: 84 }, (_, i) => {
      const d = addDays(date, i - 83);
      const dayActs = activities.filter((a) => String(a.start_date_local).slice(0, 10) === d);
      return { fecha: d, minutos: Math.round(dayActs.reduce((s, a) => s + secs(a), 0) / 60),
        tss: Math.round(dayActs.reduce((s, a) => s + (num(a.icu_training_load) ?? 0), 0)) };
    }),
    horas_4_semanas: [3, 2, 1, 0].map((back) => {
      const from = addDays(monday, -7 * back);
      const to = addDays(from, 6);
      const rowsW = rides.filter((a) => { const d = String(a.start_date_local).slice(0, 10); return d >= from && d <= to; });
      return { semana: from, horas: round1(rowsW.reduce((s, a) => s + secs(a), 0) / 3600),
        tss: Math.round(rowsW.reduce((s, a) => s + (num(a.icu_training_load) ?? 0), 0)) };
    }),
    cadencia_media: (() => {
      const vals = last7.map((a) => num(a.average_cadence)).filter((v): v is number => v != null && v > 0);
      return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    })(),
    otras_actividades: activities
      .filter((a) => !/ride|bike|cycling/i.test(String(a.type ?? "")))
      .sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local)))
      .slice(0, 12)
      .map((a) => ({ fecha: String(a.start_date_local).slice(0, 10), tipo: a.type, nombre: a.name ?? a.type,
        minutos: Math.round(secs(a) / 60), tss: Math.round(num(a.icu_training_load) ?? 0) })),
    mejor_potencia: (() => {
      const fields: [string, string][] = [["5 s", "icu_pm_p_max"], ["1 min", "icu_pm_1m"], ["5 min", "icu_pm_5m"], ["20 min", "icu_pm_20m"], ["60 min", "icu_pm_60m"]];
      return fields.map(([label, f]) => {
        const vals = rides.map((a) => num(a[f])).filter((v): v is number => v != null && v > 0);
        return { duracion: label, vatios: vals.length ? Math.round(Math.max(...vals)) : null };
      });
    })(),
    fuente: { nombre: "intervals.icu", capturado_en: new Date().toISOString() },
  };
}


// ---------------------------------------------------------------------------
// Carrera W300 (fase 5)
// ---------------------------------------------------------------------------

async function carrera(env: AppEnv) {
  const db = env.DB!;
  const [settingsRows, checklist, tolerance] = await Promise.all([
    db.prepare("SELECT key, value, source FROM settings WHERE key LIKE 'race_%'").all(),
    db.prepare("SELECT * FROM race_checklist ORDER BY category, sort, item").all(),
    db.prepare("SELECT * FROM tolerance_log ORDER BY date DESC, id DESC LIMIT 30").all(),
  ]);
  const s = Object.fromEntries((settingsRows.results as any[]).map((r) => [r.key, r]));
  const get = (k: string, fallback: string) => s[k]?.value ?? fallback;
  const distance = Number(get("race_distance_km", "310.7"));
  const targetHours = Number(get("race_target_hours", "13.78"));
  const carbsH = Number(get("race_carbs_g_h", "80"));
  const fluidH = Number(get("race_fluid_l_h", "0.6"));
  const sodiumL = Number(get("race_sodium_mg_l", "700"));
  const raceDate = get("race_date", "2027-05-21");
  const daysLeft = Math.ceil((new Date(`${raceDate}T12:00:00Z`).getTime() - new Date(`${localDate(env)}T12:00:00Z`).getTime()) / 86400000);
  const ftpRow: any = await db.prepare("SELECT value FROM settings WHERE key = 'ftp_w'").first();
  const ftp = Number(ftpRow?.value ?? 201);

  const scenario = (name: string, speedFactor: number) => {
    const hours = targetHours / speedFactor;
    return {
      nombre: name,
      horas: round1(hours),
      velocidad_kmh: round1(distance / hours),
      hidratos_total_g: Math.round(carbsH * hours),
      liquido_total_l: round1(fluidH * hours),
      sodio_total_mg: Math.round(sodiumL * fluidH * hours),
      bidones_750: Math.ceil((fluidH * hours) / 0.75),
    };
  };

  let routeProfile: any = null;
  try { routeProfile = s.race_route_profile?.value ? JSON.parse(s.race_route_profile.value) : null; } catch { routeProfile = null; }

  return {
    nombre: get("race_name", "W300"),
    fecha: raceDate,
    salida: get("race_start", "22:00"),
    dias_restantes: daysLeft,
    distancia_km: distance,
    desnivel_m: Number(get("race_elevation_m", "4246")),
    objetivo_horas: targetHours,
    velocidad_objetivo_kmh: round1(distance / targetHours),
    potencia_objetivo_w: [Math.round(ftp * 0.6), Math.round(ftp * 0.72)],
    ftp_usado_w: ftp,
    hidratos_g_h: carbsH,
    liquido_l_h: fluidH,
    sodio_mg_l: sodiumL,
    cafeina_mg: Number(get("race_caffeine_mg", "200")),
    escenarios: [scenario("Objetivo", 1), scenario("Conservador", 0.92), scenario("Supervivencia", 0.82)],
    fuentes: Object.fromEntries(Object.entries(s).map(([k, v]: [string, any]) => [k, v.source])),
    ruta: routeProfile,
    material: checklist.results,
    tolerancia: tolerance.results,
    nota: "Datos provisionales de la app anterior y del GPX 2026. Confirmar fecha, recorrido, cortes y material obligatorio oficiales de 2027.",
  };
}


// ---------------------------------------------------------------------------
// Coach, foto de comida y envío a Garmin
// ---------------------------------------------------------------------------

async function coachContext(env: AppEnv): Promise<string> {
  const parts: string[] = [];
  try {
    const e = await estado(env);
    parts.push(`Recuperación ${e.recuperacion?.score ?? "sin datos"}/100 (${e.recuperacion?.partes.map((p) => `${p.nombre} ${p.valor}`).join(", ")}).`);
    if (e.carga) parts.push(`CTL ${e.carga.ctl}, ATL ${e.carga.atl}, TSB ${e.carga.tsb}, rampa 7d ${e.carga.rampa_7d}.`);
    parts.push(`FTP vigente ${e.ftp.vigente_w} W (${e.ftp.estado}), eFTP intervals ${e.ftp.eftp_intervals_w} W.`);
    if (e.subjetivo_hoy) parts.push(`Subjetivo hoy: ${JSON.stringify(e.subjetivo_hoy)}.`);
  } catch { /* contexto parcial */ }
  try {
    const d = await diario(env, localDate(env));
    parts.push(`Comida hoy ${d.totales.kcal}/${d.objetivo.kcal} kcal, proteína ${d.totales.protein_g}/${d.objetivo.protein_g} g, agua ${d.agua.ml}/${d.agua.objetivo_ml} ml, hábitos ${d.habitos.filter((h) => h.done).length}/${d.habitos.length}.`);
  } catch { /* contexto parcial */ }
  try {
    const tr = await entreno(env);
    parts.push(`Semana: ${tr.semana.realizado_h} h realizadas de ${tr.semana.planificado_h} h planificadas, cumplimiento ${tr.semana.cumplimiento_pct}%, TSS ${tr.semana.tss_semana}.`);
    if (tr.intensidad) parts.push(`Intensidad Z1-Z2 7 días: ${tr.intensidad.z1_z2_pct}%.`);
    if (tr.durabilidad) parts.push(`Durabilidad última larga: desacoplamiento ${tr.durabilidad.desacoplamiento_pct}%.`);
    parts.push(`Próximos días: ${tr.semana.dias.filter((d) => d.futuro).map((d) => `${d.fecha} ${d.planificado.map((x) => x.nombre).join(",") || "descanso"}`).join("; ")}.`);
  } catch { /* contexto parcial */ }
  try {
    const g = await gimnasio(env);
    parts.push(`Gimnasio semana: ${g.semana.sesiones} sesiones, volumen ${g.semana.volumen_por_musculo.map((m) => `${m.muscle} ${m.series}`).join(", ") || "sin series"}.`);
    if (g.interferencia) parts.push(g.interferencia);
  } catch { /* contexto parcial */ }
  try {
    const c = await carrera(env);
    parts.push(`Carrera ${c.nombre} en ${c.dias_restantes} días: ${c.distancia_km} km, ${c.desnivel_m} m+, objetivo ${c.objetivo_horas} h, ${c.hidratos_g_h} g/h hidratos.`);
  } catch { /* contexto parcial */ }
  return parts.join("\n");
}

async function coachReply(env: AppEnv, message: string): Promise<{ respuesta: string; fuente: string }> {
  const context = await coachContext(env);
  let historial: { role: string; content: string }[] = [];
  try {
    const rows = await env.DB!.prepare(
      "SELECT role, content FROM coach_log ORDER BY id DESC LIMIT 10",
    ).all();
    historial = (rows.results as any[]).reverse().map((r) => ({ role: r.role, content: r.content }));
  } catch { /* sin memoria todavía */ }
  if (env.AI) {
    const modelos = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-3.1-8b-instruct"];
    for (const modelo of modelos) {
      try {
        const out = await env.AI.run(modelo, {
          messages: [
            { role: "system", content: `Eres el coach personal de ciclismo y fuerza de Gravel, que prepara la W300, una nocturna de gravel de unos 310 km. Responde en español, directo y concreto, en máximo 220 palabras, con una recomendación clara y el porqué con sus números. Usa solo los datos del contexto y la conversación; si falta un dato, dilo. No inventes valores. Si recomiendas cambiar el entreno, di exactamente qué cambiar. Contexto de hoy:\n${context}` },
            ...historial,
            { role: "user", content: message },
          ],
          max_tokens: 700,
        });
        const text = String(out?.response ?? "").trim();
        if (text) {
          try {
            const now = new Date().toISOString();
            await env.DB!.batch([
              env.DB!.prepare("INSERT INTO coach_log (role, content, created_at) VALUES (?, ?, ?)").bind("user", message.slice(0, 2000), now),
              env.DB!.prepare("INSERT INTO coach_log (role, content, created_at) VALUES (?, ?, ?)").bind("assistant", text.slice(0, 4000), now),
            ]);
          } catch { /* la respuesta vale aunque no se guarde */ }
          return { respuesta: text, fuente: "Coach IA con tus datos de hoy y memoria de la conversación" };
        }
      } catch { /* prueba el siguiente modelo */ }
    }
  }
  return {
    respuesta: `Con los datos de hoy:\n${context}\n\nEl modelo de IA no ha respondido; este es el resumen directo de tus datos. Pregúntame en el chat de Muse para una recomendación completa.`,
    fuente: "Resumen de datos (IA no disponible)",
  };
}

async function foodPhoto(env: AppEnv, imageBase64: string) {
  if (!env.AI) throw new Error("Workers AI no está enlazado");
  const binary = atob(imageBase64);
  const bytes = [...binary].map((c) => c.charCodeAt(0));
  let text = "";
  const prompt = "Identify the food in this photo and estimate the portion. Reply with ONLY a JSON object, no other text: {\"name\": \"nombre del plato en español\", \"grams\": numero, \"kcal\": numero, \"carbs_g\": numero, \"protein_g\": numero, \"fat_g\": numero}. Estimate total values for the whole visible portion.";
  try {
    const out = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
      messages: [{ role: "user", content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
      ] }],
      max_tokens: 300,
    });
    text = String(out?.response ?? out?.description ?? "");
  } catch { /* cae al modelo anterior */ }
  if (!text.includes("{")) {
    const out = await env.AI.run("@cf/llava-hf/llava-1.5-7b-hf", { image: bytes, prompt, max_tokens: 300 });
    text = String(out?.description ?? out?.response ?? "");
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("No se pudo interpretar la foto");
  const parsed = JSON.parse(match[0]);
  const kcal = Number(parsed.kcal);
  if (!Number.isFinite(kcal) || kcal <= 0) throw new Error("La estimación no dio kcal válidas");
  return {
    name: String(parsed.name ?? "Comida de la foto").slice(0, 120),
    grams: Number(parsed.grams) || null,
    kcal: Math.round(kcal),
    carbs_g: Number(parsed.carbs_g) || null,
    protein_g: Number(parsed.protein_g) || null,
    fat_g: Number(parsed.fat_g) || null,
    aviso: "Estimación por foto: revisa gramos y valores antes de registrar. La etiqueta o la báscula mandan.",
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

  if (request.method === "POST" && url.pathname === "/api/logout") {
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json",
        "set-cookie": "wolf_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" },
    });
  }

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
    await env.DB!.batch([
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


  if (request.method === "GET" && url.pathname.startsWith("/api/entreno/actividad/")) {
    try {
      const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      const [raw, ftpW] = await Promise.all([
        icu(env, `/activity/${encodeURIComponent(id)}/streams?types=time,distance,watts,heartrate,cadence,altitude,velocity_smooth`) as Promise<any[]>,
        env.DB!.prepare("SELECT value FROM settings WHERE key = ?").bind("ftp_w").first().then((r: any) => Number(r?.value) || 201).catch(() => 201),
      ]);
      const by: Record<string, any[]> = {};
      for (const s of raw) by[s.type] = s.data ?? [];
      const time = by.time ?? [], dist = by.distance ?? [], watts = by.watts ?? [],
        hr = by.heartrate ?? [], cad = by.cadence ?? [], alt = by.altitude ?? [];
      const n = Math.max(time.length, dist.length, watts.length);
      const paso = Math.max(1, Math.floor(n / 240));
      const serie = (arr: any[]) => {
        const out: (number | null)[] = [];
        for (let i = 0; i < arr.length; i += paso) {
          const v = arr[i];
          out.push(typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
        }
        return out;
      };
      const media = (arr: any[], from = 0, to = arr.length) => {
        const vals = arr.slice(from, to).filter((v) => typeof v === "number" && v > 0);
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      };
      // Mejores potencias por ventana (segundos de stream, aprox 1 Hz)
      const mejor = (seg: number) => {
        if (watts.length < seg) return null;
        let suma = 0, max = 0;
        for (let i = 0; i < watts.length; i++) {
          suma += typeof watts[i] === "number" ? watts[i] : 0;
          if (i >= seg) suma -= typeof watts[i - seg] === "number" ? watts[i - seg] : 0;
          if (i >= seg - 1) max = Math.max(max, suma / seg);
        }
        return Math.round(max);
      };
      // Zonas de potencia por tiempo y de pulso por km
      const limitesW = [0, 0.55, 0.75, 0.9, 1.05, 1.2, 1.5].map((f) => f * ftpW);
      const zonasW = new Array(7).fill(0);
      for (const w of watts) {
        if (typeof w !== "number") continue;
        let z = 0;
        while (z < 6 && w >= limitesW[z + 1]) z++;
        zonasW[z]++;
      }
      const umbral = 168;
      const limitesFc = [0, 0.8, 0.9, 0.95, 1.0, 1.05].map((f) => f * umbral);
      const zonasFcKm = new Array(6).fill(0);
      for (let i = 1; i < Math.min(hr.length, dist.length); i++) {
        if (typeof hr[i] !== "number" || typeof dist[i] !== "number" || typeof dist[i - 1] !== "number") continue;
        let z = 0;
        while (z < 5 && hr[i] >= limitesFc[z + 1]) z++;
        zonasFcKm[z] += Math.max(0, dist[i] - dist[i - 1]) / 1000;
      }
      // Distribución de cadencia
      const cadBandas = [0, 0, 0, 0, 0];
      let cadTotal = 0;
      for (const c of cad) {
        if (typeof c !== "number" || c <= 0) continue;
        cadTotal++;
        cadBandas[c < 60 ? 0 : c < 70 ? 1 : c < 80 ? 2 : c < 90 ? 3 : 4]++;
      }
      // Tramos de 10 km con desnivel y pendiente
      const parciales: any[] = [];
      let inicio = 0;
      for (let km = 10; km <= 400; km += 10) {
        const idx = dist.findIndex((d, i) => i > inicio && typeof d === "number" && d >= km * 1000);
        if (idx < 0) break;
        let subida = 0;
        for (let i = inicio + 1; i <= idx; i++) {
          if (typeof alt[i] === "number" && typeof alt[i - 1] === "number" && alt[i] > alt[i - 1]) subida += alt[i] - alt[i - 1];
        }
        const altIni = typeof alt[inicio] === "number" ? alt[inicio] : null;
        const altFin = typeof alt[idx] === "number" ? alt[idx] : null;
        parciales.push({
          km: `${km - 10}–${km}`,
          minutos: time[idx] != null && time[inicio] != null ? Math.round((time[idx] - time[inicio]) / 60) : null,
          potencia: media(watts, inicio, idx) != null ? Math.round(media(watts, inicio, idx)!) : null,
          fc: media(hr, inicio, idx) != null ? Math.round(media(hr, inicio, idx)!) : null,
          desnivel_m: Math.round(subida),
          pendiente_pct: altIni != null && altFin != null ? round1((altFin - altIni) / 100) : null,
        });
        inicio = idx;
      }
      // Durabilidad primera contra última hora y desacoplamiento
      const hora = Math.min(3600, Math.floor(n / 2));
      const pPrimera = media(watts, 0, hora), pUltima = media(watts, n - hora, n);
      const fcPrimera = media(hr, 0, hora), fcUltima = media(hr, n - hora, n);
      const mitad = Math.floor(n / 2);
      const ef1 = media(watts, 0, mitad) && media(hr, 0, mitad) ? media(watts, 0, mitad)! / media(hr, 0, mitad)! : null;
      const ef2 = media(watts, mitad, n) && media(hr, mitad, n) ? media(watts, mitad, n)! / media(hr, mitad, n)! : null;
      const trabajoKj = watts.reduce((s, w) => s + (typeof w === "number" ? w : 0), 0) / 1000;
      return Response.json({
        ftp_w: ftpW,
        potencia: serie(watts), pulso: serie(hr), cadencia: serie(cad), altitud: serie(alt),
        distancia_km: serie(dist).map((v) => v == null ? null : Math.round(v / 100) / 10),
        mejores: [5, 60, 300, 1200, 3600].map((s) => ({ segundos: s, vatios: mejor(s) })),
        zonas_potencia: zonasW.map((seg, i) => ({
          zona: `Z${i + 1}`, desde_w: Math.round(limitesW[i]),
          hasta_w: i < 6 ? Math.round(limitesW[i + 1]) : null,
          segundos: seg, pct: watts.length ? Math.round(seg / watts.length * 100) : 0,
        })),
        zonas_pulso_km: zonasFcKm.map((km, i) => ({
          zona: ["Z1", "Z2 base", "Z3", "Z4", "Z5a", "Z5b+"][i],
          km: round1(km),
          pct: dist.length && typeof dist[dist.length - 1] === "number"
            ? Math.round(km / (dist[dist.length - 1] / 1000) * 100) : 0,
        })),
        cadencia_distribucion: cadBandas.map((v, i) => ({
          banda: ["0-60", "60-70", "70-80", "80-90", "90+"][i],
          pct: cadTotal ? Math.round(v / cadTotal * 100) : 0,
        })),
        parciales,
        durabilidad: {
          primera_hora_w: pPrimera != null ? Math.round(pPrimera) : null,
          ultima_hora_w: pUltima != null ? Math.round(pUltima) : null,
          pct: pPrimera && pUltima ? Math.round(pUltima / pPrimera * 100) : null,
          fc_delta: fcPrimera != null && fcUltima != null ? Math.round(fcUltima - fcPrimera) : null,
        },
        desacoplamiento_pct: ef1 && ef2 ? round1((ef1 - ef2) / ef1 * 100) : null,
        eficiencia: media(watts) && media(hr) ? round1(media(watts)! / media(hr)! * 10) / 10 : null,
        trabajo_kj: Math.round(trabajoKj),
        hidratos_g: Math.round(trabajoKj * 0.23),
        ascenso_m: Math.round(alt.reduce((s, v, i) => s + (i > 0 && typeof v === "number" && typeof alt[i - 1] === "number" && v > alt[i - 1] ? v - alt[i - 1] : 0), 0)),
        descenso_m: Math.round(alt.reduce((s, v, i) => s + (i > 0 && typeof v === "number" && typeof alt[i - 1] === "number" && v < alt[i - 1] ? alt[i - 1] - v : 0), 0)),
        alt_max: alt.length ? Math.round(Math.max(...alt.filter((v) => typeof v === "number"))) : null,
        alt_min: alt.length ? Math.round(Math.min(...alt.filter((v) => typeof v === "number"))) : null,
      });
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : "No se pudo cargar el detalle" }, { status: 502 });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/entreno") {
    try {
      return Response.json(await entreno(env));
    } catch (e) {
      return Response.json({ error: `No se pudo leer intervals.icu: ${(e as Error).message}` }, { status: 502 });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/diario") {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("date") ?? "")
      ? url.searchParams.get("date")! : localDate(env);
    return Response.json(await diario(env, date));
  }

  if (request.method === "POST" && url.pathname === "/api/comida") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.date ?? "")) ? String(body.date) : localDate(env);
    const meal = String(body?.meal ?? "Comida").slice(0, 40);
    let entry: any;
    if (body?.food_id != null) {
      const food: any = await env.DB.prepare("SELECT * FROM foods WHERE id = ?").bind(Number(body.food_id)).first();
      if (!food) return Response.json({ error: "Alimento no encontrado" }, { status: 404 });
      const grams = Number(body?.grams);
      if (!Number.isFinite(grams) || grams <= 0 || grams > 3000) {
        return Response.json({ error: "Gramos fuera de rango" }, { status: 400 });
      }
      const f = grams / 100;
      entry = {
        name: food.name, grams, kcal: round1(food.kcal_100 * f), carbs_g: round1(food.carbs_100 * f),
        protein_g: round1(food.protein_100 * f), fat_g: round1(food.fat_100 * f),
        fiber_g: food.fiber_100 == null ? null : round1(food.fiber_100 * f),
        sodium_mg: food.sodium_100_mg == null ? null : Math.round(food.sodium_100_mg * f),
        source: food.source,
      };
    } else {
      const kcal = Number(body?.kcal);
      if (!String(body?.name ?? "").trim() || !Number.isFinite(kcal) || kcal <= 0) {
        return Response.json({ error: "Un alimento necesita nombre y kcal mayores que 0" }, { status: 400 });
      }
      const opt = (v: unknown) => {
        const n = Number(v);
        return v == null || v === "" || !Number.isFinite(n) || n < 0 ? null : round1(n);
      };
      entry = {
        name: String(body.name).slice(0, 120), grams: opt(body?.grams), kcal: round1(kcal),
        carbs_g: opt(body?.carbs_g), protein_g: opt(body?.protein_g), fat_g: opt(body?.fat_g),
        fiber_g: opt(body?.fiber_g), sodium_mg: opt(body?.sodium_mg),
        source: String(body?.source ?? "Manual").slice(0, 120),
      };
    }
    await env.DB.prepare(
      `INSERT INTO food_entries (date, meal, name, grams, kcal, carbs_g, protein_g, fat_g, fiber_g, sodium_mg, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(date, meal, entry.name, entry.grams, entry.kcal, entry.carbs_g, entry.protein_g,
      entry.fat_g, entry.fiber_g, entry.sodium_mg, entry.source, new Date().toISOString()).run();
    await audit(env, "comida_registrada", { date, name: entry.name, kcal: entry.kcal });
    return Response.json({ ok: true });
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/api/comida/")) {
    const id = Number(url.pathname.split("/").pop());
    if (!Number.isInteger(id)) return Response.json({ error: "Id no válido" }, { status: 400 });
    await env.DB.prepare("DELETE FROM food_entries WHERE id = ?").bind(id).run();
    await audit(env, "comida_borrada", { id });
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/alimentos") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const kcal = Number(body?.kcal_100);
    if (!String(body?.name ?? "").trim() || !Number.isFinite(kcal) || kcal <= 0) {
      return Response.json({ error: "El alimento necesita nombre y kcal por 100 g mayores que 0" }, { status: 400 });
    }
    const req0 = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? round1(n) : 0;
    };
    await env.DB.prepare(
      `INSERT INTO foods (name, kcal_100, carbs_100, protein_100, fat_100, fiber_100, sodium_100_mg, favorite, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET kcal_100 = excluded.kcal_100, carbs_100 = excluded.carbs_100,
         protein_100 = excluded.protein_100, fat_100 = excluded.fat_100, fiber_100 = excluded.fiber_100,
         sodium_100_mg = excluded.sodium_100_mg, source = excluded.source`,
    ).bind(String(body.name).slice(0, 120), round1(kcal), req0(body?.carbs_100), req0(body?.protein_100),
      req0(body?.fat_100), body?.fiber_100 == null ? null : req0(body.fiber_100),
      body?.sodium_100_mg == null ? null : req0(body.sodium_100_mg),
      body?.favorite ? 1 : 0, String(body?.source ?? "Etiqueta del producto").slice(0, 120),
      new Date().toISOString()).run();
    await audit(env, "alimento_guardado", { name: String(body.name) });
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && /^\/api\/alimentos\/\d+\/favorito$/.test(url.pathname)) {
    const id = Number(url.pathname.split("/")[3]);
    await env.DB.prepare("UPDATE foods SET favorite = 1 - favorite WHERE id = ?").bind(id).run();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/agua") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const date = localDate(env);
    if (body?.undo) {
      await env.DB.prepare(
        "DELETE FROM water_log WHERE id = (SELECT id FROM water_log WHERE date = ? ORDER BY id DESC LIMIT 1)",
      ).bind(date).run();
      return Response.json({ ok: true });
    }
    const ml = Math.round(Number(body?.ml));
    if (!Number.isFinite(ml) || ml <= 0 || ml > 3000) {
      return Response.json({ error: "Cantidad de agua fuera de rango" }, { status: 400 });
    }
    await env.DB.prepare("INSERT INTO water_log (date, ml, created_at) VALUES (?, ?, ?)")
      .bind(date, ml, new Date().toISOString()).run();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/habito") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const habit = String(body?.habit ?? "").slice(0, 120);
    if (!habit) return Response.json({ error: "Falta el hábito" }, { status: 400 });
    if (body?.add) {
      await env.DB.prepare("INSERT OR IGNORE INTO habit_defs (habit, sort) VALUES (?, 99)").bind(habit).run();
      return Response.json({ ok: true });
    }
    if (body?.remove) {
      await env.DB.prepare("UPDATE habit_defs SET active = 0 WHERE habit = ?").bind(habit).run();
      return Response.json({ ok: true });
    }
    const date = localDate(env);
    await env.DB.prepare(
      `INSERT INTO habit_log (date, habit, done, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(date, habit) DO UPDATE SET done = excluded.done, updated_at = excluded.updated_at`,
    ).bind(date, habit, body?.done ? 1 : 0, new Date().toISOString()).run();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/objetivos") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const allowed: Record<string, [number, number]> = {
      nutrition_base_kcal: [1000, 6000], protein_g_per_kg: [0.5, 4],
      fat_g: [20, 300], water_goal_ml: [500, 8000],
    };
    const now = new Date().toISOString();
    for (const [key, [lo, hi]] of Object.entries(allowed)) {
      if (body?.[key] == null) continue;
      const v = Number(body[key]);
      if (!Number.isFinite(v) || v < lo || v > hi) {
        return Response.json({ error: `${key} fuera de rango (${lo}-${hi})` }, { status: 400 });
      }
      await env.DB.prepare(
        `INSERT INTO settings (key, value, source, updated_at) VALUES (?, ?, 'Editado por el usuario en /app', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(key, String(v), now).run();
    }
    await audit(env, "objetivos_editados", body);
    return Response.json({ ok: true });
  }


  if (request.method === "GET" && url.pathname === "/api/gimnasio") {
    return Response.json(await gimnasio(env));
  }

  if (request.method === "POST" && url.pathname === "/api/gimnasio/sesion") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const open: any = await env.DB.prepare("SELECT id FROM gym_sessions WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1").first();
    if (open) return Response.json({ ok: true, session_id: open.id, ya_estaba: true });
    const routine: any = body?.routine_id
      ? await env.DB.prepare("SELECT * FROM routines WHERE id = ?").bind(Number(body.routine_id)).first()
      : null;
    const name = routine?.name ?? String(body?.name ?? "Sesión libre").slice(0, 80);
    const res = await env.DB.prepare(
      "INSERT INTO gym_sessions (date, routine_id, name, started_at) VALUES (?, ?, ?, ?)",
    ).bind(localDate(env), routine?.id ?? null, name, new Date().toISOString()).run();
    await audit(env, "gimnasio_sesion_iniciada", { name });
    return Response.json({ ok: true, session_id: res.meta.last_row_id });
  }

  if (request.method === "POST" && url.pathname === "/api/gimnasio/serie") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const sessionId = Number(body?.session_id);
    const exerciseId = Number(body?.exercise_id);
    if (!Number.isInteger(sessionId) || !Number.isInteger(exerciseId)) {
      return Response.json({ error: "Falta sesión o ejercicio" }, { status: 400 });
    }
    const kind = ["calentamiento", "normal", "drop", "fallo"].includes(body?.kind) ? body.kind : "normal";
    const optNum = (v: unknown, lo: number, hi: number) => {
      if (v == null || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= lo && n <= hi ? n : undefined;
    };
    const weight = optNum(body?.weight_kg, 0, 500);
    const reps = optNum(body?.reps, 0, 200);
    const rir = optNum(body?.rir, 0, 10);
    const seconds = optNum(body?.seconds, 0, 3600);
    if ([weight, reps, rir, seconds].some((v) => v === undefined)) {
      return Response.json({ error: "Valores de la serie fuera de rango" }, { status: 400 });
    }
    if (reps == null && seconds == null) {
      return Response.json({ error: "La serie necesita repeticiones o segundos" }, { status: 400 });
    }
    await env.DB.prepare(
      `INSERT INTO gym_sets (session_id, exercise_id, kind, weight_kg, reps, rir, seconds, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(sessionId, exerciseId, kind, weight, reps == null ? null : Math.round(reps), rir,
      seconds == null ? null : Math.round(seconds), new Date().toISOString()).run();
    return Response.json({ ok: true });
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/api/gimnasio/serie/")) {
    const id = Number(url.pathname.split("/").pop());
    if (!Number.isInteger(id)) return Response.json({ error: "Id no válido" }, { status: 400 });
    await env.DB.prepare("DELETE FROM gym_sets WHERE id = ?").bind(id).run();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/gimnasio/finalizar") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    await env.DB.prepare("UPDATE gym_sessions SET finished_at = ?, notes = ? WHERE id = ? AND finished_at IS NULL")
      .bind(new Date().toISOString(), body?.notes ? String(body.notes).slice(0, 1000) : null, Number(body?.session_id)).run();
    await audit(env, "gimnasio_sesion_finalizada", { session_id: Number(body?.session_id) });
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/gimnasio/ejercicio") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    if (!String(body?.name ?? "").trim() || !String(body?.muscle ?? "").trim()) {
      return Response.json({ error: "El ejercicio necesita nombre y músculo" }, { status: 400 });
    }
    await env.DB.prepare("INSERT OR IGNORE INTO exercises (name, muscle, equipment, source) VALUES (?, ?, ?, 'Creado por el usuario')")
      .bind(String(body.name).slice(0, 100), String(body.muscle).slice(0, 60),
        body?.equipment ? String(body.equipment).slice(0, 60) : null).run();
    return Response.json({ ok: true });
  }


  if (request.method === "GET" && url.pathname === "/api/carrera") {
    return Response.json(await carrera(env));
  }

  if (request.method === "POST" && url.pathname === "/api/carrera/ajustes") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const allowed: Record<string, [number, number]> = {
      race_distance_km: [50, 600], race_elevation_m: [0, 12000], race_target_hours: [4, 40],
      race_carbs_g_h: [20, 140], race_fluid_l_h: [0.2, 1.5], race_sodium_mg_l: [0, 2000], race_caffeine_mg: [0, 800],
    };
    const now = new Date().toISOString();
    for (const [key, [lo, hi]] of Object.entries(allowed)) {
      if (body?.[key] == null) continue;
      const v = Number(body[key]);
      if (!Number.isFinite(v) || v < lo || v > hi) return Response.json({ error: `${key} fuera de rango` }, { status: 400 });
      await env.DB.prepare(
        `INSERT INTO settings (key, value, source, updated_at) VALUES (?, ?, 'Editado por el usuario en /app', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(key, String(v), now).run();
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(body?.race_date ?? ""))) {
      await env.DB.prepare(
        `INSERT INTO settings (key, value, source, updated_at) VALUES ('race_date', ?, 'Editado por el usuario en /app', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(String(body.race_date), now).run();
    }
    await audit(env, "carrera_ajustes", body);
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/carrera/material") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    if (body?.add && String(body?.item ?? "").trim()) {
      await env.DB.prepare("INSERT OR IGNORE INTO race_checklist (category, item, sort) VALUES (?, ?, 99)")
        .bind(String(body.category ?? "Extra").slice(0, 40), String(body.item).slice(0, 120)).run();
      return Response.json({ ok: true });
    }
    await env.DB.prepare("UPDATE race_checklist SET done = ? WHERE id = ?")
      .bind(body?.done ? 1 : 0, Number(body?.id)).run();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/carrera/tolerancia") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    if (!String(body?.product ?? "").trim()) return Response.json({ error: "Falta el producto" }, { status: 400 });
    const score = body?.score == null || body.score === "" ? null : Math.round(Number(body.score));
    if (score != null && (score < 1 || score > 5)) return Response.json({ error: "Tolerancia de 1 a 5" }, { status: 400 });
    await env.DB.prepare(
      "INSERT INTO tolerance_log (date, product, dose, score, symptoms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(localDate(env), String(body.product).slice(0, 120),
      body?.dose ? String(body.dose).slice(0, 80) : null, score,
      body?.symptoms ? String(body.symptoms).slice(0, 300) : null, new Date().toISOString()).run();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/carrera/ruta") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const points = Array.isArray(body?.points) ? body.points.slice(0, 400) : [];
    if (points.length < 10) return Response.json({ error: "GPX sin puntos suficientes" }, { status: 400 });
    const profile = {
      distancia_km: Number(body.distance_km), desnivel_m: Number(body.elevation_m),
      puntos: points, subido_en: new Date().toISOString(), fuente: "GPX subido por el usuario",
    };
    const now = new Date().toISOString();
    await env.DB!.batch([
      env.DB.prepare(
        `INSERT INTO settings (key, value, source, updated_at) VALUES ('race_route_profile', ?, 'GPX subido por el usuario', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(JSON.stringify(profile), now),
      env.DB.prepare(
        `INSERT INTO settings (key, value, source, updated_at) VALUES ('race_distance_km', ?, 'GPX subido por el usuario', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(String(profile.distancia_km), now),
      env.DB.prepare(
        `INSERT INTO settings (key, value, source, updated_at) VALUES ('race_elevation_m', ?, 'GPX subido por el usuario', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(String(profile.desnivel_m), now),
    ]);
    await audit(env, "carrera_ruta_gpx", { distancia_km: profile.distancia_km, desnivel_m: profile.desnivel_m });
    return Response.json({ ok: true });
  }


  if (request.method === "GET" && url.pathname === "/api/coach/historial") {
    try {
      const rows = await env.DB!.prepare(
        "SELECT role, content, created_at FROM coach_log ORDER BY id DESC LIMIT 30",
      ).all();
      return Response.json({ mensajes: (rows.results as any[]).reverse() });
    } catch {
      return Response.json({ mensajes: [] });
    }
  }

  if (request.method === "POST" && url.pathname === "/api/coach") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const message = String(body?.message ?? "").slice(0, 1000).trim();
    if (!message) return Response.json({ error: "Escribe tu pregunta" }, { status: 400 });
    return Response.json(await coachReply(env, message));
  }

  if (request.method === "POST" && url.pathname === "/api/comida/foto") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const image = String(body?.image ?? "");
    if (image.length < 1000 || image.length > 4000000) {
      return Response.json({ error: "Foto no válida o demasiado grande" }, { status: 400 });
    }
    try {
      return Response.json(await foodPhoto(env, image));
    } catch (e) {
      return Response.json({ error: `No se pudo analizar la foto: ${(e as Error).message}` }, { status: 502 });
    }
  }

  if (request.method === "POST" && url.pathname === "/api/entreno/enviar") {
    let body: any;
    try { body = await request.json(); } catch { return Response.json({ error: "JSON no válido" }, { status: 400 }); }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.date ?? "")) ? String(body.date) : addDays(localDate(env), 1);
    const name = String(body?.name ?? "Entreno").slice(0, 80);
    const description = String(body?.description ?? "").slice(0, 2000);
    if (!description) return Response.json({ error: "Falta la estructura del entreno" }, { status: 400 });
    try {
      const res = await fetch(`${INTERVALS_BASE}/athlete/${env.INTERVALS_ATHLETE_ID}/events`, {
        method: "POST",
        headers: { Authorization: `Basic ${btoa(`API_KEY:${env.INTERVALS_API_KEY}`)}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          start_date_local: `${date}T00:00:00`, category: "WORKOUT",
          type: String(body?.type ?? "Ride"), name, description,
        }),
      });
      if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
      await audit(env, "entreno_enviado_garmin", { date, name });
      return Response.json({ ok: true, date, name, nota: "Creado en intervals.icu; se sincroniza a tu Garmin con la conexión que ya tienes." });
    } catch (e) {
      return Response.json({ error: `No se pudo enviar: ${(e as Error).message}` }, { status: 502 });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/export") {
    const tables = ["settings", "ftp_history", "daily_subjective", "weight_log", "foods", "food_entries", "water_log", "habit_defs", "habit_log", "exercises", "routines", "routine_exercises", "gym_sessions", "gym_sets", "race_checklist", "tolerance_log", "audit_log"];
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
  :root{color-scheme:dark;--bg:#060707;--card:#141516;--card2:#1a1b1c;--line:#2a2c2e;--text:#f5f5f0;--muted:#b9bbb5;--faint:#8b8e89;--accent:#f6b81e;--good:#8ed081;--teal:#35c4b5;--blue:#4ea8de;--purple:#b388ff;--orange:#f2994a;--bad:#eb5757}
  *{box-sizing:border-box}
  body{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);margin:0;padding:.8rem 1rem 7rem;max-width:44rem;margin-inline:auto;font-size:15.5px;line-height:1.45;-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
  header{display:flex;align-items:center;gap:.7rem;background:rgba(14,15,16,.92);backdrop-filter:blur(10px);border:1px solid var(--line);border-radius:18px;padding:.75rem 1rem;margin-bottom:.6rem;position:sticky;top:.6rem;z-index:40}
  header h1{font-size:1.15rem;margin:0;font-weight:800;letter-spacing:-.02em}
  header .sub{color:var(--faint);font-size:.75rem}
  header .spacer{flex:1}
  .pill{border:1px solid var(--line);border-radius:999px;padding:.35rem .8rem;font-size:.8rem;font-weight:700;white-space:nowrap}
  .pill .dot{display:inline-block;width:.5rem;height:.5rem;border-radius:50%;background:var(--good);margin-right:.4rem}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:1.25rem;margin-bottom:1rem}
  .card .muted:first-child{text-transform:uppercase;letter-spacing:.16em;font-size:.7rem;font-weight:700;color:var(--faint)}
  .big{font-size:3.1rem;font-weight:800;line-height:1.02;margin:.35rem 0;letter-spacing:-.03em}
  .muted{color:var(--muted);font-size:.87rem}
  .warn{color:var(--accent)}
  .row{display:flex;justify-content:space-between;gap:1rem;padding:.45rem 0;border-bottom:1px solid rgba(255,255,255,.06)}
  .row:last-child{border-bottom:0}
  input,select,textarea,button{width:100%;padding:.75rem .9rem;border-radius:12px;border:1px solid var(--line);background:#0a0b0c;color:var(--text);margin:.3rem 0;font-size:1rem;font-family:inherit}
  button{background:var(--accent);color:#14100a;font-weight:800;border:0;cursor:pointer;border-radius:999px}
  .seg{display:flex;gap:.35rem;background:#0a0b0c;border:1px solid var(--line);border-radius:999px;padding:.3rem;margin:.7rem 0}
  .seg button{flex:1;width:auto;background:transparent;color:var(--muted);border:none;padding:.55rem .3rem;font-size:.82rem;margin:0;border-radius:999px;font-weight:700}
  .seg button.active{background:#f5f5f0;color:#0a0b0c}
  #errorBanner{display:none;background:#3a1414;border:1px solid #eb5757;color:#ffd7d7;border-radius:14px;padding:.8rem 1rem;margin:.8rem 0;font-size:.9rem}
  .macrobar{height:.55rem;background:#1a1b1c;border-radius:999px;overflow:hidden;margin:.25rem 0 .7rem}
  .macrobar i{display:block;height:100%;border-radius:999px}
  button.secondary{background:#1a1b1c;color:var(--text);border:1px solid var(--line)}
  button:active{transform:scale(.99)}
  label{font-size:.85rem;color:var(--muted)}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
  a{color:var(--accent)}
  details{margin-top:.6rem}
  summary{cursor:pointer;padding:.4rem 0}
  .module{display:none;animation:fade .25s ease}
  .module.active{display:block}
  @keyframes fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .module h2{font-size:.78rem;margin:.1rem 0 .55rem;text-transform:uppercase;letter-spacing:.2em;color:var(--accent);font-weight:800}
  nav{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(.7rem + env(safe-area-inset-bottom));background:#0e0f10;border:1px solid var(--line);border-radius:999px;display:flex;gap:.1rem;padding:.4rem .5rem;z-index:10;box-shadow:0 14px 40px rgba(0,0,0,.55);max-width:96vw}
  nav button{width:auto;background:none;color:#9a9d97;font-weight:600;font-size:.66rem;padding:.35rem .55rem;border-radius:999px;margin:0;display:flex;flex-direction:column;align-items:center;gap:.12rem}
  nav button svg{width:21px;height:21px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
  nav button.active{color:var(--accent)}
  .chart{margin:.6rem 0}
  .chart svg{width:100%;height:auto;display:block}
  .legend{display:flex;gap:1rem;flex-wrap:wrap;font-size:.78rem;color:var(--muted)}
  .legend i{display:inline-block;width:.65rem;height:.65rem;border-radius:3px;margin-right:.3rem}
  .bar-row{display:grid;grid-template-columns:7.5rem 1fr 3.5rem;align-items:center;gap:.6rem;padding:.25rem 0;font-size:.85rem}
  .bar-track{background:#0a0b0c;border-radius:999px;height:.55rem;overflow:hidden}
  .bar-fill{height:100%;border-radius:999px;background:var(--accent)}
  .kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:.6rem;margin:.6rem 0}
  .kpi{background:#0a0b0c;border:1px solid var(--line);border-radius:14px;padding:.75rem;text-align:center}
  .kpi b{font-size:1.3rem;display:block;font-weight:800;letter-spacing:-.02em}
  .kpi span{color:var(--faint);font-size:.68rem;text-transform:uppercase;letter-spacing:.1em}
  .bodymap{display:grid;grid-template-columns:1fr 1fr;gap:.5rem}
  .bodymap figure{margin:0;text-align:center}
  .bodymap figcaption{color:var(--faint);font-size:.72rem;text-transform:uppercase;letter-spacing:.14em;margin-top:.2rem}
  .bodymap svg{width:100%;max-width:205px;height:auto}
  .bodymap .muscle{stroke:#060707;stroke-width:1.6;cursor:pointer;transition:filter .15s}
  .bodymap .muscle:hover{filter:brightness(1.25)}
  .bodymap .muscle.selected{stroke:#f6b81e;stroke-width:2.6;filter:brightness(1.2)}
  .bodymap .neutral{fill:#232526;stroke:#060707;stroke-width:1.4}
  .muscle{cursor:pointer;stroke:#060707;stroke-width:1.6;transition:filter .15s}
  .muscle:hover,.muscle.selected{filter:brightness(1.4) drop-shadow(0 0 5px rgba(246,184,30,.55))}
  .neutral{fill:#232526;stroke:#060707;stroke-width:1.6}
  .heat-legend{display:flex;align-items:center;gap:.5rem;font-size:.75rem;color:var(--muted);margin-top:.5rem}
  .heat-legend .grad{flex:1;height:.5rem;border-radius:999px;background:linear-gradient(90deg,#2a2c2e,#4ea8de,#8ed081,#f6b81e,#f2994a,#eb5757)}
  .subnav{display:flex;gap:.45rem;overflow-x:auto;padding:.55rem .2rem .7rem;scrollbar-width:none;position:sticky;top:5.4rem;z-index:39;background:rgba(6,7,7,.92);backdrop-filter:blur(10px);border-radius:14px}
  details.actividad{border-bottom:1px solid #232526;padding:.55rem 0}
  details.actividad summary{cursor:pointer;list-style:none}
  details.actividad summary::-webkit-details-marker{display:none}
  .estado{display:inline-block;padding:.12rem .55rem;border-radius:999px;font-size:.72rem;font-weight:800}
  .estado.verde{background:#1d3320;color:#8ed081}
  .estado.ambar{background:#3a2c10;color:#f6b81e}
  .estado.rojo{background:#3a1414;color:#ff8a8a}
  .estado.azul{background:#12283a;color:#7cc4ff}
  .subnav::-webkit-scrollbar{display:none}
  .subnav button{width:auto;white-space:nowrap;background:transparent;color:var(--muted);border:1px solid transparent;font-weight:600;font-size:.88rem;padding:.5rem 1rem;border-radius:999px;margin:0}
  .subnav button.active{background:#f5f5f0;color:#0a0b0c;border-color:#f5f5f0}
  .panel{display:none;animation:fade .25s ease}
  .panel.active{display:block}
  .chat{display:flex;flex-direction:column;gap:.6rem;margin:.6rem 0}
  .msg{max-width:88%;padding:.75rem 1rem;border-radius:18px;white-space:pre-wrap;font-size:.95rem}
  .msg.me{align-self:flex-end;background:var(--accent);color:#14100a;border-bottom-right-radius:6px;font-weight:600}
  .msg.coach{align-self:flex-start;background:#1a1b1c;border:1px solid var(--line);border-bottom-left-radius:6px}
  .chips{display:flex;gap:.45rem;flex-wrap:wrap;margin:.5rem 0}
  .chips button{width:auto;background:#1a1b1c;color:var(--text);border:1px solid var(--line);font-weight:600;font-size:.83rem;padding:.5rem .9rem;margin:0}
  .heatmap{display:grid;grid-template-columns:repeat(14,1fr);gap:3px}
  .heatmap i{aspect-ratio:1;border-radius:3px;background:#1a1b1c;display:block}
  .calendario{display:grid;grid-template-columns:repeat(7,1fr);gap:.4rem;margin:.6rem 0}
  .calendario .dia{background:#0a0b0c;border:1px solid var(--line);border-radius:12px;padding:.5rem .35rem;text-align:center;font-size:.72rem;color:var(--muted)}
  .calendario .dia b{display:block;color:var(--text);font-size:.95rem}
  .calendario .dia.hecho{border-color:var(--good)}
  .calendario .dia.hoy{border-color:var(--accent)}
  .ring-wrap{display:flex;align-items:center;gap:1.2rem}
  .stacked{display:flex;height:.8rem;border-radius:999px;overflow:hidden;margin:.6rem 0}
  .stacked i{display:block;height:100%}
</style></head><body>
<header><div style="font-size:1.7rem;filter:grayscale(1) brightness(2.2)">🐺</div><div><h1>The Wolf Race</h1><div class="sub">Datos propios · sin caja negra</div></div><div class="spacer"></div><span class="pill" id="headerDays">W300</span><span class="pill"><span class="dot"></span>Conectado</span></header>

<div class="card" id="login">
  <p class="muted">Tu contraseña de siempre, la misma del MCP. Queda guardada solo como cookie de sesión en este dispositivo.</p>
  <input type="password" id="password" placeholder="Contraseña" autocomplete="current-password">
  <button id="loginBtn">Entrar</button>
  <p class="warn" id="loginError"></p>
</div>

<div id="app" hidden>
  <section class="module active" id="mod-hoy"><h2>Hoy</h2>
<div class="subnav"><button data-sub="hoy:resumen" class="active">Resumen</button><button data-sub="hoy:estado" class="">Cómo estoy</button><button data-sub="hoy:coach" class="">Coach</button><button data-sub="hoy:revision" class="">Revisión semanal</button></div>
<div class="panel active" id="panel-hoy-resumen">
  <div class="card">
    <div class="muted">Recuperación · <span id="recFecha"></span></div>
    <div class="ring-wrap"><div id="recRing"></div><div><div class="big" id="recScore">–</div><div class="muted" id="recLabel"></div></div></div>
    <div id="recPartes"></div>
    <div class="chart" id="chartRec"></div><p class="muted" id="recFormula"></p>
  </div>

  <div class="card">
    <div class="muted">Carga · <span id="cargaFecha"></span></div>
    <div id="carga"></div>
    <div class="chart" id="chartCarga"></div><p class="muted" id="cargaFormula"></p>
  </div>

  <div class="card">
    <div class="muted">¿Cómo te encuentras?</div>
    <div class="chips" id="sensacionChips">
      <button data-sensacion="Bien">Bien</button>
      <button data-sensacion="Cansado">Cansado</button>
      <button data-sensacion="Enfermo">Enfermo</button>
      <button data-sensacion="Lesión">Lesión</button>
    </div>
    <p class="muted" id="sensacionMsg"></p>
  </div>
  <div class="card">
    <div class="muted">Tu semana</div>
    <div class="big" id="semanaHoy">–</div>
    <div class="macrobar"><i id="semanaHoyBarra" style="width:0%;background:#8ed081"></i></div>
    <div class="calendario" id="calendarioHoy"></div>
    <p class="muted"><span style="color:#eb5757">●</span> Bici · <span style="color:#d8c49a">●</span> Gimnasio · <span style="color:#8ed081">●</span> Casa · ○ Hecho</p>
  </div>
  <div class="card">
    <div class="muted">Tu coach hoy</div>
    <div id="recordatorios"></div>
    <button class="secondary" id="irCoach">Hablar con el coach</button>
  </div>
  <div class="card">
    <div class="muted">Combustible de hoy</div>
    <div class="ring-wrap"><div id="anillosCombustible"></div><div id="combustibleTexto"></div></div>
    <button class="secondary" id="irComida">Abrir el diario</button>
  </div>
  <div class="card">
    <div class="muted">Hábitos de hoy · <span id="habitosHoyCuenta"></span></div>
    <div id="habitosHoy"></div>
  </div>
  <div class="card">
    <details>
      <summary class="muted">Tu semana, competiciones y reglas</summary>
      <div id="competiciones"></div>
      <p><strong>Semana tipo:</strong> lunes descanso · martes cadencia y pierna · miércoles descanso · jueves rodaje Z2 y core · viernes descanso · sábado larga Z2 · domingo rodaje Z2.</p>
      <p><strong>Reglas:</strong> salida antes de las 6:30 solo con frontal; días de serie sin otros entrenos; domingo bici sin gimnasio; fuerza martes y viernes según la semana; movilidad en casa.</p>
      <p class="muted">Si estás cansado, baja a Z1-Z2. Enfermo o con lesión, descanso y avisa al coach. Con lluvia, rodillo o mover la larga. Con poco tiempo, recorta el rodaje, no el sueño. De viaje sin bici, caminar y movilidad.</p>
    </details>
  </div>

  </div>
<div class="panel" id="panel-hoy-estado">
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



  </div>
<div class="panel" id="panel-hoy-coach">
  <div class="card">
    <div class="muted">Coach personal</div>
    <details class="actividad"><summary>Lo que recuerda de ti</summary>
      <p class="muted">El coach guarda la conversación en tu base de datos y la usa en cada respuesta, junto a tus datos del día. Nada sale de tu Worker salvo la llamada al modelo de Cloudflare.</p>
      <div id="coachMemoria"></div>
    </details>
    <div class="chat" id="coachChat">
      <div class="msg coach">Soy tu coach. Veo tu recuperación, tu carga, tu comida, tu gimnasio y la cuenta atrás de la W300. Pregúntame qué hacer hoy o cómo ajustar la semana.</div>
    </div>
    <div class="chips">
      <button data-coach="¿Qué hago hoy según mi recuperación?">¿Qué hago hoy?</button>
      <button data-coach="¿Cómo ajusto esta semana de entreno?">Ajustar la semana</button>
      <button data-coach="¿Voy bien de comida y proteína para el objetivo?">Comida y proteína</button>
      <button data-coach="¿Cuándo meto el gimnasio sin interferir con la bici?">Gimnasio y bici</button>
    </div>
    <input type="text" id="coachInput" placeholder="Pregunta a tu coach…">
    <button id="coachSend">Enviar</button>
    <p class="muted" id="coachSource"></p>
  </div>
</div>
<div class="panel" id="panel-hoy-revision">
  <div class="card">
    <div class="muted">Revisión semanal</div>
    <div id="revisionSemanal"><p class="muted">Cargando…</p></div>
    <p class="muted">Sin valores precargados: la revisión se construye con lo registrado, no con notas inventadas.</p>
  </div>
  </div>
  </section>
  <section class="module" id="mod-entreno"><h2>Entreno</h2>
<div class="subnav"><button data-sub="entreno:semana" class="active">Semana</button><button data-sub="entreno:plan" class="">Plan</button><button data-sub="entreno:ciclismo" class="">Ciclismo</button><button data-sub="entreno:gimnasio" class="">Gimnasio</button><button data-sub="entreno:mapa" class="">Mapa muscular</button><button data-sub="entreno:otras" class="">Otras actividades</button></div>
<div class="panel active" id="panel-entreno-semana">
  <div class="card">
    <div class="muted">Semana · planificado contra realizado</div>
    <div class="kpis" id="entrenoKpis"></div><div class="calendario" id="calendarioSemana"></div>
    <div class="chart" id="chartSemana"></div>
    <div id="entrenoDias"></div>
    <p class="muted" id="entrenoNota"></p>
  </div>
  <div class="card" data-cic-card="progreso">
    <div class="muted">Intensidad 7 días</div>
    <div class="stacked" id="zonasStacked"></div><div class="chart" id="chartIntensidad"></div>
    <div id="intensidadTexto"></div>
  </div>

  <div class="card">
    <div class="muted">Enviar entreno al Garmin</div>
    <p class="muted">Se crea en intervals.icu con estructura por %FTP y se sincroniza a tu Garmin.</p>
    <div class="grid">
      <div><label>Fecha</label><input type="date" id="garminDate"></div>
      <div><label>Tipo</label>
        <select id="garminPreset">
          <option value="z2">Rodaje Z2</option>
          <option value="cadencia">Cadencia y técnica</option>
          <option value="sweetspot">Sweet spot</option>
          <option value="larga">Larga Z2 con desnivel</option>
        </select>
      </div>
      <div><label>Duración minutos</label><input type="number" id="garminMinutes" value="90" min="20" max="600" inputmode="numeric"></div>
    </div>
    <button id="garminSend">Enviar al Garmin</button>
    <p class="muted" id="garminMsg"></p>
  </div>
</div>

<div class="panel" id="panel-entreno-plan">
  <div class="card">
    <div class="muted">Plan hasta la W300</div>
    <div class="chart" id="chartPlan"></div>
    <div id="planSemanas"></div>
    <p class="muted">Plan generado desde la fecha de carrera con fases Base, Construcción, Específico y Semana de carrera, descarga cada cuarta semana. Es la estructura; las sesiones concretas se crean y envían desde Semana.</p>
  </div>
</div>
<div class="panel" id="panel-entreno-ciclismo">
  <div class="seg" id="cicSeg">
    <button data-cic="hoy" class="active">Hoy</button>
    <button data-cic="biblioteca">Biblioteca</button>
    <button data-cic="progreso">Progreso</button>
    <button data-cic="historial">Historial</button>
  </div>
  <div class="card" data-cic-card="biblioteca">
    <div class="muted">Biblioteca de ciclismo</div>
    <input type="text" id="biblioBuscar" placeholder="Buscar sesión…">
    <div class="chips" id="biblioChips">
      <button data-cat="Todas">Todas</button><button data-cat="Base">Base</button>
      <button data-cat="Cadencia">Cadencia</button><button data-cat="Tempo">Tempo</button>
      <button data-cat="Sweet spot">Sweet spot</button><button data-cat="Umbral">Umbral</button>
      <button data-cat="VO2">VO2</button><button data-cat="Larga">Larga</button>
      <button data-cat="Recuperación">Recuperación</button>
    </div>
    <div id="biblioLista"></div>
    <div class="chips">
      <button data-biblio="z2:90">Rodaje Z2 · 90 min</button>
      <button data-biblio="cadencia:60">Cadencia y técnica · 60 min</button>
      <button data-biblio="sweetspot:75">Sweet spot 3×12 · 75 min</button>
      <button data-biblio="larga:240">Larga Z2 · 4 h</button>
      <button data-biblio="z2:45">Recuperación Z1-Z2 · 45 min</button>
    </div>
    <p class="muted">Toca una sesión y queda preparada en Semana para enviarla al Garmin con estructura por %FTP.</p>
    <div class="chart" id="chartHoras4"></div>
  </div>

  <div class="card" data-cic-card="hoy">
    <div class="muted">Combustible en la larga · tus productos W300</div>
    <div id="fuelLarga"></div>
    <p class="muted">Practica con el sobrante de la compra: Maurten 80 g por sobre en 500 ml, gel 50 g, barrita 35 g. Objetivo en larga: 60-90 g/h como en carrera.</p>
  </div>
  <div class="card" data-cic-card="hoy">
    <div class="muted">Durabilidad · última larga</div>
    <div id="durabilidad"></div>
  </div>
  
  <div class="card" data-cic-card="historial">
    <div class="muted">Salidas recientes</div>
    <div class="chart" id="chartTss"></div>
    <div id="recientes"></div>
    <div id="actividadDetalle"></div>
  </div>
  </div>
<div class="panel" id="panel-entreno-mapa">
  <div class="card">
    <div class="muted">Mapa muscular · series duras esta semana</div>
    <div class="bodymap">
      <figure>
<svg viewBox="0 0 200 420" role="img" aria-label="Mapa muscular frontal">
  <circle class="neutral" cx="100" cy="26" r="19"/>
  <path class="neutral" d="M90 42 h20 l3 16 h-26 Z"/>
  <path class="muscle" data-muscle="Hombro" d="M76 58 Q52 52 40 70 Q34 86 46 94 Q62 98 72 86 Q78 70 76 58 Z"/>
  <path class="muscle" data-muscle="Hombro" d="M124 58 Q148 52 160 70 Q166 86 154 94 Q138 98 128 86 Q122 70 124 58 Z"/>
  <path class="muscle" data-muscle="Pecho" d="M98 60 L78 62 Q64 70 66 88 Q68 104 84 106 Q95 106 98 98 Z"/>
  <path class="muscle" data-muscle="Pecho" d="M102 60 L122 62 Q136 70 134 88 Q132 104 116 106 Q105 106 102 98 Z"/>
  <path class="muscle" data-muscle="Bíceps" d="M44 96 Q34 112 36 132 Q44 140 52 134 Q56 112 52 96 Q47 92 44 96 Z"/>
  <path class="muscle" data-muscle="Bíceps" d="M156 96 Q166 112 164 132 Q156 140 148 134 Q144 112 148 96 Q153 92 156 96 Z"/>
  <path class="neutral" d="M37 138 Q30 160 33 180 Q40 186 47 180 Q50 156 50 138 Z"/>
  <path class="neutral" d="M163 138 Q170 160 167 180 Q160 186 153 180 Q150 156 150 138 Z"/>
  <circle class="neutral" cx="40" cy="190" r="8"/>
  <circle class="neutral" cx="160" cy="190" r="8"/>
  <path class="muscle" data-muscle="Core" d="M82 108 h36 q4 26 2 52 h-40 q-2 -26 2 -52 Z"/>
  <path class="muscle" data-muscle="Core" d="M80 108 Q66 114 64 134 Q66 154 78 162 L80 134 Z"/>
  <path class="muscle" data-muscle="Core" d="M120 108 Q134 114 136 134 Q134 154 122 162 L120 134 Z"/>
  <g stroke="#060707" stroke-width="2" opacity=".55">
    <line x1="100" y1="110" x2="100" y2="158"/>
    <line x1="83" y1="124" x2="117" y2="124"/>
    <line x1="83" y1="140" x2="117" y2="140"/>
  </g>
  <path class="muscle" data-muscle="Glúteo medio" d="M64 162 Q76 156 84 164 L82 184 Q68 186 62 176 Z"/>
  <path class="muscle" data-muscle="Glúteo medio" d="M136 162 Q124 156 116 164 L118 184 Q132 186 138 176 Z"/>
  <path class="muscle" data-muscle="Cuádriceps" d="M64 186 Q80 178 96 186 Q98 220 92 246 Q78 252 68 242 Q60 214 64 186 Z"/>
  <path class="muscle" data-muscle="Cuádriceps" d="M136 186 Q120 178 104 186 Q102 220 108 246 Q122 252 132 242 Q140 214 136 186 Z"/>
  <g stroke="#060707" stroke-width="2" opacity=".4" fill="none">
    <path d="M80 190 Q78 218 82 244"/>
    <path d="M120 190 Q122 218 118 244"/>
  </g>
  <ellipse class="neutral" cx="81" cy="256" rx="10" ry="8"/>
  <ellipse class="neutral" cx="119" cy="256" rx="10" ry="8"/>
  <path class="muscle" data-muscle="Gemelo" d="M68 266 Q81 260 94 266 Q92 300 86 338 L74 338 Q66 302 68 266 Z"/>
  <path class="muscle" data-muscle="Gemelo" d="M132 266 Q119 260 106 266 Q108 300 114 338 L126 338 Q134 302 132 266 Z"/>
  <ellipse class="neutral" cx="78" cy="354" rx="15" ry="8"/>
  <ellipse class="neutral" cx="122" cy="354" rx="15" ry="8"/>
</svg><figcaption>Frente</figcaption></figure>
      <figure>
<svg viewBox="0 0 200 420" role="img" aria-label="Mapa muscular posterior">
  <circle class="neutral" cx="100" cy="26" r="19"/>
  <path class="neutral" d="M90 42 h20 l3 16 h-26 Z"/>
  <path class="muscle" data-muscle="Hombro posterior" d="M76 58 Q52 52 40 70 Q34 86 46 94 Q62 98 72 86 Q78 70 76 58 Z"/>
  <path class="muscle" data-muscle="Hombro posterior" d="M124 58 Q148 52 160 70 Q166 86 154 94 Q138 98 128 86 Q122 70 124 58 Z"/>
  <path class="muscle" data-muscle="Espalda" d="M84 56 L116 56 L108 84 L100 96 L92 84 Z"/>
  <path class="muscle" data-muscle="Espalda" d="M74 78 Q62 104 70 134 Q84 148 98 146 L98 100 Q86 82 74 78 Z"/>
  <path class="muscle" data-muscle="Espalda" d="M126 78 Q138 104 130 134 Q116 148 102 146 L102 100 Q114 82 126 78 Z"/>
  <path class="muscle" data-muscle="Tríceps" d="M44 96 Q34 112 36 132 Q44 140 52 134 Q56 112 52 96 Q47 92 44 96 Z"/>
  <path class="muscle" data-muscle="Tríceps" d="M156 96 Q166 112 164 132 Q156 140 148 134 Q144 112 148 96 Q153 92 156 96 Z"/>
  <path class="neutral" d="M37 138 Q30 160 33 180 Q40 186 47 180 Q50 156 50 138 Z"/>
  <path class="neutral" d="M163 138 Q170 160 167 180 Q160 186 153 180 Q150 156 150 138 Z"/>
  <circle class="neutral" cx="40" cy="190" r="8"/>
  <circle class="neutral" cx="160" cy="190" r="8"/>
  <path class="muscle" data-muscle="Glúteo" d="M64 150 Q82 142 98 150 Q100 176 90 188 Q72 190 64 172 Z"/>
  <path class="muscle" data-muscle="Glúteo" d="M136 150 Q118 142 102 150 Q100 176 110 188 Q128 190 136 172 Z"/>
  <path class="muscle" data-muscle="Isquios" d="M64 192 Q80 186 96 192 Q96 224 90 246 Q76 250 68 240 Q60 216 64 192 Z"/>
  <path class="muscle" data-muscle="Isquios" d="M136 192 Q120 186 104 192 Q104 224 110 246 Q124 250 132 240 Q140 216 136 192 Z"/>
  <g stroke="#060707" stroke-width="2" opacity=".4" fill="none">
    <path d="M80 196 Q80 222 82 244"/>
    <path d="M120 196 Q120 222 118 244"/>
  </g>
  <ellipse class="neutral" cx="81" cy="256" rx="10" ry="8"/>
  <ellipse class="neutral" cx="119" cy="256" rx="10" ry="8"/>
  <path class="muscle" data-muscle="Gemelo" d="M66 266 Q81 258 96 266 Q94 296 87 338 L73 338 Q64 300 66 266 Z"/>
  <path class="muscle" data-muscle="Gemelo" d="M134 266 Q119 258 104 266 Q106 296 113 338 L127 338 Q136 300 134 266 Z"/>
  <g stroke="#060707" stroke-width="2" opacity=".45" fill="none">
    <path d="M81 264 L81 330"/>
    <path d="M119 264 L119 330"/>
  </g>
  <ellipse class="neutral" cx="78" cy="354" rx="15" ry="8"/>
  <ellipse class="neutral" cx="122" cy="354" rx="15" ry="8"/>
</svg><figcaption>Espalda</figcaption></figure>
    </div>
    <div class="heat-legend"><span>Sin trabajo</span><div class="grad"></div><span>Mucho volumen</span></div>
    <p class="muted">Toca un músculo para ver su volumen, su fatiga reciente y sus ejercicios. Como en GymMane y openGym, el color es el volumen semanal; el detalle, al tocar.</p>
    <div id="muscleDetail"></div>
  </div>
  </div>
<div class="panel" id="panel-entreno-gimnasio">
  <div class="card">
    <div class="muted">Gimnasio</div>
    <p class="warn" id="gymInterferencia"></p>
    <div id="gymSemana"></div><div class="chart" id="chartGym"></div>
    <label>Rutina</label>
    <select id="routineSelect"></select>
    <button id="gymStart">Empezar sesión</button>
    <div id="gymSesion"></div>
    <div class="grid">
      <button class="secondary" data-descanso="60">Descanso 60 s</button>
      <button class="secondary" data-descanso="90">Descanso 90 s</button>
      <button class="secondary" data-descanso="120">Descanso 120 s</button>
      <button class="secondary" data-descanso="180">Descanso 180 s</button>
    </div>
    <div class="big" id="gymTimer"></div>
    <details>
      <summary class="muted">Récords (1RM estimado)</summary>
      <div id="gymRecords"></div>
    </details>
    <details>
      <summary class="muted">Añadir ejercicio al catálogo</summary>
      <label>Nombre</label><input type="text" id="exName">
      <label>Músculo</label><input type="text" id="exMuscle" placeholder="Cuádriceps, Espalda, Core…">
      <label>Material</label><input type="text" id="exEquip">
      <button class="secondary" id="exAdd">Guardar ejercicio</button>
    </details>
    <p class="muted" id="gymMsg"></p>
  </div>

  </div>
<div class="panel" id="panel-entreno-otras">
  <div class="card">
    <div class="muted">Otras actividades</div>
    <div id="otrasActividades"></div>
    <p class="muted">Fuerza está en su pantalla. Movilidad, caminar, monte y remo se leen de intervals.icu y su carga cuenta en el mapa de días, sin mezclarla con la fuerza.</p>
  </div>
  <div class="card">
    <div class="muted">Movilidad · rutina de 12 minutos</div>
    <div id="movilidadLista"></div>
    <button class="secondary" id="movilidadHecha">Marcar movilidad hecha</button>
    <p class="muted" id="movilidadMsg"></p>
  </div>
  <div class="card">
    <div class="muted">Caminar y monte</div>
    <p>45-90 min en Z1 con desnivel suave suma base sin castigar. No sustituye a la larga del sábado. Calzado cómodo e hidratos si pasa de la hora.</p>
    <div class="muted">Remo</div>
    <p>30-45 min suave, damper medio y técnica primero. Evítalo el día antes de series o de pierna dura.</p>
  </div>
  <div class="card">
    <div class="muted">Calculadora de discos</div>
    <div class="grid">
      <div><label>Peso objetivo kg</label><input type="number" id="discosObjetivo" value="60" inputmode="decimal"></div>
      <div><label>Barra kg</label><select id="discosBarra"><option>20</option><option>15</option><option>10</option></select></div>
    </div>
    <div id="discosResultado"></div>
  </div>
  <div class="card">
    <div class="muted">Mapa de días entrenados · 12 semanas</div>
    <div class="chart" id="chartHeatmap"></div>
  </div>
</div>
  </section>
  <section class="module" id="mod-comida"><h2>Comida</h2>
<div class="subnav"><button data-sub="comida:hoy" class="active">Hoy</button><button data-sub="comida:agua" class="">Agua y hábitos</button><button data-sub="comida:guia" class="">Guía</button></div>
<div class="panel active" id="panel-comida-hoy">
  <div class="card">
    <div class="muted">Comida de hoy</div>
    <div class="big" id="kcalHoy">–</div>
    <div id="macros"></div>
    <div class="chart" id="chartMacros"></div><div class="chart" id="chartComida"></div><p class="muted" id="objetivoFormula"></p>
    <div id="comidas"></div>

    <details open>
      <summary class="muted">📷 Calcular con una foto</summary>
      <input type="file" id="foodPhoto" accept="image/*" capture="environment">
      <img id="foodPhotoPreview" style="width:100%;border-radius:14px;display:none" alt="Foto de la comida">
      <div id="photoResult"></div>
      <button class="secondary" id="photoAnalyze">Analizar foto</button>
    </details>
    <label>Favoritos</label>
    <div class="chips" id="favChips"></div>
    <label>Alimento del catálogo</label>
    <select id="foodSelect"></select>
    <div class="grid">
      <div><label>Gramos</label><input type="number" id="foodGrams" value="100" min="1" inputmode="numeric"></div>
      <div><label>Comida</label>
        <select id="mealSelect"><option>Desayuno</option><option>Comida</option><option>Merienda</option><option>Cena</option><option>Entreno</option><option>Snack</option></select>
      </div>
    </div>
    <button id="foodBtn">Añadir</button>
    <button class="secondary" id="favBtn">Marcar favorito</button>
    <details>
      <summary class="muted">Añadir a mano o crear alimento</summary>
      <label>Nombre</label><input type="text" id="manualName">
      <div class="grid">
        <div><label>kcal totales</label><input type="number" id="manualKcal" min="1" inputmode="numeric"></div>
        <div><label>Proteína g</label><input type="number" id="manualProtein" min="0" inputmode="numeric"></div>
        <div><label>Hidratos g</label><input type="number" id="manualCarbs" min="0" inputmode="numeric"></div>
        <div><label>Grasa g</label><input type="number" id="manualFat" min="0" inputmode="numeric"></div>
      </div>
      <button class="secondary" id="manualBtn">Registrar esta comida</button>
      <p class="muted">Para guardarlo en el catálogo, pon los valores por 100 g con el mismo nombre y pulsa:</p>
      <button class="secondary" id="catalogBtn">Guardar en catálogo (por 100 g)</button>
    </details>
    <p class="muted" id="foodMsg"></p>
    <details>
      <summary class="muted">Objetivos</summary>
      <div class="grid">
        <div><label>Base descanso kcal</label><input type="number" id="objBase" inputmode="numeric"></div>
        <div><label>Proteína g/kg</label><input type="number" id="objProtein" step="0.1" inputmode="decimal"></div>
        <div><label>Grasa g</label><input type="number" id="objFat" inputmode="numeric"></div>
        <div><label>Agua ml</label><input type="number" id="objWater" inputmode="numeric"></div>
      </div>
      <button class="secondary" id="objBtn">Guardar objetivos</button>
    </details>
  </div>

  </div>
<div class="panel" id="panel-comida-agua">
  <div class="card">
    <div class="muted">Agua de hoy</div>
    <div class="big" id="aguaHoy">–</div>
    <div class="grid">
      <button class="secondary" data-agua="250">+250 ml</button>
      <button class="secondary" data-agua="500">+500 ml</button>
    </div>
    <button class="secondary" id="aguaUndo">Deshacer último vaso</button>
  </div>

  <div class="card">
    <div class="muted">Hábitos de hoy</div>
    <div id="habitos"></div>
    <label>Nuevo hábito</label>
    <input type="text" id="habitNew">
    <button class="secondary" id="habitAdd">Añadir hábito</button>
  </div>


  </div>
<div class="panel" id="panel-comida-guia">
  <div class="card">
    <div class="muted">Guía de combustible</div>
    <div id="guiaComida"></div>
    <details class="actividad"><summary>Principios</summary><p>Proteína 1,8-2 g/kg cada día. Hidratos según el día: pocos en descanso, muchos en larga. El déficit, si lo hay, solo en días de descanso y nunca en semana de carga.</p></details>
    <details class="actividad"><summary>Antes, durante y después de la larga</summary><p>Antes: hidratos 2-3 h antes. Durante: 60-90 g/h de hidratos, sodio 500-1.000 mg/h y líquido según calor. Después: proteína e hidratos en la primera hora.</p></details>
    <details class="actividad"><summary>Hidratación</summary><p>Base diaria según tu objetivo de agua. En bici, 0,5-0,8 l/h según temperatura; en la W300, planifica bidones por tramo en Carrera.</p></details>
    <details class="actividad"><summary>Equivalencias de proteína</summary><p>2 huevos 12 g · vaso de leche 8 g · yogur griego 15 g · lata de atún 25 g · pechuga de pollo 30 g · scoop de whey 24 g.</p></details>
    <details class="actividad"><summary>Lista de compra base</summary><p>Huevos, yogur griego, leche, avena, arroz, pasta, patata, pollo, atún, fruta, verdura, aceite de oliva, frutos secos, geles y sales para la larga.</p></details>
    <details class="actividad"><summary>Suplementos</summary><p>Creatina 3-5 g al día si te sienta bien. Cafeína solo por la mañana y planificada en carrera. Electrolitos en largas y calor. Evita productos milagro.</p></details>
    <p class="muted">La guía se calcula con tus objetivos actuales. En salidas largas practica los hidratos por hora que luego usarás en carrera y registra la tolerancia en el módulo Carrera.</p>
  </div>
  </div>
  </section>
    <section class="module" id="mod-carrera"><h2>Carrera</h2>
<div class="subnav"><button data-sub="carrera:resumen" class="active">Resumen</button><button data-sub="carrera:ruta" class="">Ruta y ritmo</button><button data-sub="carrera:avituallamiento" class="">Avituallamiento</button><button data-sub="carrera:material" class="">Material</button></div>
<div class="panel active" id="panel-carrera-resumen">

  <div class="card">
    <div class="muted">W300 · cuenta atrás</div>
    <div class="big" id="raceCountdown">–</div>
    <div class="kpis" id="raceKpis"></div>
    <div id="raceResumen"></div>
    <p class="warn" id="raceNota"></p>
    <div class="muted" style="margin-top:1rem">Fases hasta la carrera</div>
    <div class="chips" id="fasesCarrera">
      <button data-fase="Base 1">Base 1</button><button data-fase="Base 2">Base 2</button>
      <button data-fase="Construcción">Construcción</button><button data-fase="Específico">Específico</button>
      <button data-fase="Afinar">Afinar</button><button data-fase="Carrera">Carrera</button>
    </div>
    <p class="muted" id="faseTexto"></p>
    <div class="muted" style="margin-top:1rem">Qué te falta</div>
    <div id="queTeFalta"></div>
    <details><summary class="muted">Editar datos de carrera</summary>
      <div class="grid">
        <div><label>Fecha</label><input type="date" id="raceDate"></div>
        <div><label>Distancia km</label><input type="number" step="0.1" id="raceDist" inputmode="decimal"></div>
        <div><label>Desnivel m+</label><input type="number" id="raceElev" inputmode="numeric"></div>
        <div><label>Objetivo horas</label><input type="number" step="0.1" id="raceHours" inputmode="decimal"></div>
      </div>
      <button class="secondary" id="raceSave">Guardar</button>
    </details>
  </div>
  </div>
<div class="panel" id="panel-carrera-ruta">

  <div class="card">
    <div class="muted">Ruta y ritmo</div>
    <div class="chart" id="chartRuta"></div>
    <div id="rutaTexto"></div>
    <label>Subir GPX de la ruta</label>
    <input type="file" id="gpxFile" accept=".gpx,application/gpx+xml">
    <p class="muted" id="gpxMsg">El perfil se calcula en tu móvil desde el GPX y se guarda resumido en tu base de datos.</p>
  </div>
  <div class="card">
    <div class="muted">Escenarios de ritmo</div>
    <div id="raceEscenarios"></div>
    <div class="muted" style="margin-top:1rem">Tiempos de paso objetivo</div>
    <div id="raceSplits"></div>
    <div class="muted" style="margin-top:1rem">Simulador de la noche</div>
    <label>Velocidad media km/h <span id="simVelVal"></span></label>
    <input type="range" id="simVel" min="14" max="30" step="0.5" value="21">
    <label>Paradas totales minutos <span id="simParadasVal"></span></label>
    <input type="range" id="simParadas" min="0" max="180" step="10" value="60">
    <div id="simNoche"></div>
    <p class="muted">Sin GPX todavía: el simulador usa distancia y salida de tus datos de carrera. Cuando tengas el recorrido oficial, súbelo aquí y verás mapa y perfil.</p>
  </div>
  </div>
<div class="panel" id="panel-carrera-avituallamiento">

  <div class="card">
    <div class="muted">Plan de alimentación W300 · 20 h desde las 22:00</div>
    <div class="kpis">
      <div class="kpi"><b>1.325 g</b><span>Hidratos en carrera</span></div>
      <div class="kpi"><b>66 g/h</b><span>Media</span></div>
      <div class="kpi"><b>3 × 160 mg</b><span>Cafeína</span></div>
      <div class="kpi"><b>208,65 €</b><span>Compra Deporvillage</span></div>
    </div>
    <div id="planAlimentacion"></div>
    <p class="muted">Reserva encima: 1 sobre extra de Maurten y 1 gel extra de limón. Si al amanecer desayunas de verdad, sustituye el gel de esa hora por bocadillo y café. Sales en cápsula según calor y sudor.</p>
    <details class="actividad"><summary>Compra y sobrante para entrenos</summary>
      <div id="compraAlimentacion"></div>
      <p class="muted">El sobrante queda para tiradas largas de preparación: practica con los mismos productos que usarás en carrera.</p>
    </details>
  </div>
  <div class="card">
    <div class="muted">Avituallamiento</div>
    <div id="raceFuel"></div>
    <div class="grid">
      <div><label>Hidratos g/h</label><input type="number" id="fuelCarbs" inputmode="numeric"></div>
      <div><label>Líquido l/h</label><input type="number" step="0.1" id="fuelFluid" inputmode="decimal"></div>
      <div><label>Sodio mg/l</label><input type="number" id="fuelSodium" inputmode="numeric"></div>
      <div><label>Cafeína total mg</label><input type="number" id="fuelCaffeine" inputmode="numeric"></div>
    </div>
    <button class="secondary" id="fuelSave">Guardar plan</button>
  </div>
  <div class="card">
    <div class="muted">Tolerancia practicada</div>
    <div id="toleranciaLista"></div>
    <label>Producto</label><input type="text" id="tolProduct" placeholder="Gel, barrita, isotónico…">
    <div class="grid">
      <div><label>Dosis</label><input type="text" id="tolDose" placeholder="1 gel/h"></div>
      <div><label>Tolerancia 1-5</label><input type="number" min="1" max="5" id="tolScore" inputmode="numeric"></div>
    </div>
    <label>Síntomas</label><input type="text" id="tolSymptoms" placeholder="Vacío si nada">
    <button id="tolAdd">Registrar práctica</button>
    <p class="muted">Sin 5/5 precargado: solo cuenta lo que practiques en salidas reales.</p>
  </div>
  </div>
<div class="panel" id="panel-carrera-material">

  <div class="card">
    <div class="muted">Material</div>
    <div id="materialLista"></div>
    <label>Añadir elemento</label>
    <div class="grid">
      <div><input type="text" id="matItem" placeholder="Elemento"></div>
      <div><input type="text" id="matCat" placeholder="Categoría"></div>
    </div>
    <button class="secondary" id="matAdd">Añadir</button>
  </div>
  </div>
  </section>
    <section class="module" id="mod-datos"><h2>Datos</h2>
<div class="subnav"><button data-sub="datos:rendimiento" class="active">Rendimiento</button><button data-sub="datos:cuerpo" class="">Cuerpo</button><button data-sub="datos:actividades" class="">Actividades</button></div>
<div class="panel active" id="panel-datos-rendimiento">
  <div class="card">
    <div class="muted">Rendimiento</div>
    <div class="kpis" id="datosKpis"></div>
    <div class="chart" id="chartDatosCarga"></div>
    <div id="datosRendimiento"></div>
  </div>
  <div class="card">
    <div class="muted">Curva de potencia</div>
    <div class="chart" id="chartPotencia"></div>
    <div id="curvaPotencia"></div>
    <p class="muted">Mejores valores registrados en tus salidas de intervals.icu. Si un campo no viene de la fuente, se muestra vacío, no inventado.</p>
  </div>
<div class="panel" id="panel-datos-extra" style="display:none"></div>
<div class="card" data-datos-rendimiento>
    <div class="muted">Más indicadores</div>
    <div id="indicadores"></div>
  </div>
  <div class="card">
    <div class="muted">Comparar periodos · 4 semanas contra las 4 anteriores</div>
    <div id="comparar"></div>
  </div>
  <div class="card">
    <div class="muted">Reparto por deporte · 4 semanas</div>
    <div class="chart" id="chartReparto"></div>
    <div id="reparto"></div>
  </div>
  <div class="card">
    <div class="muted">Tus 4 focos</div>
    <div id="focos"></div>
  </div>
<div class="panel" id="panel-datos-cuerpo">
  <div class="card">
    <div class="muted">Cuerpo</div>
    <div class="kpis" id="cuerpoKpis"></div>
    <div class="chart" id="chartCuerpo"></div>
    <div id="cuerpoDetalle"></div>
  </div>
</div>
<div class="panel" id="panel-datos-actividades">
  <div class="card">
    <div class="muted">Actividades</div>
    <div class="chips" id="actividadFiltros">
      <button data-filtro="todas">Todas</button>
      <button data-filtro="bici">Bici</button>
      <button data-filtro="otras">Otras</button>
    </div>
    <div id="datosActividades"></div>
  </div>
</div>
  </section>
  <section class="module" id="mod-ajustes"><h2>Ajustes</h2>
<div class="subnav"><button data-sub="ajustes:perfil" class="active">Perfil y FTP</button><button data-sub="ajustes:conexiones" class="">Conexiones y copia</button></div>
<div class="panel active" id="panel-ajustes-perfil">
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

  </div>
<div class="panel" id="panel-ajustes-conexiones">
  <div class="card">
    <div class="muted">Fuentes</div>
    <div id="fuentes"></div>
    <p><a href="/api/export">Descargar copia de tus datos (JSON)</a> · <a href="/notificaciones">Notificaciones</a></p>
  </div>
  <div class="card">
    <div class="muted">Notificaciones</div>
    <p>Recuperación 07:30, alerta si sale de tu rango, entreno de mañana 20:00 y revisión semanal domingo 18:00.</p>
    <p><a href="/notificaciones">Activar o probar notificaciones en este dispositivo</a></p>
  </div>
  <div class="card">
    <details class="actividad"><summary>Usar como app móvil</summary>
      <p>En Android, abre esta página en Chrome y elige «Añadir a pantalla de inicio». En iPhone, Compartir y «Añadir a pantalla de inicio». Queda como app, con su icono y sin barra del navegador.</p>
    </details>
    <details class="actividad"><summary>Cómo medir</summary>
      <p><strong>Peso:</strong> por la mañana, tras ir al baño, misma báscula. <strong>FTP:</strong> test de 20 min o rampa, descansado. <strong>Pulso en reposo y VFC:</strong> al despertar, antes de levantarte, como los da Garmin. <strong>Comida:</strong> pesa al principio; la foto estima, la báscula manda.</p>
    </details>
    <details class="actividad"><summary>Diagnóstico</summary>
      <div id="diagnostico"></div>
    </details>
  </div>

  </div>
  
  </section>
  <nav id="mainNav">
    <button data-mod="hoy" class="active"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg><span>Hoy</span></button>
    <button data-mod="entreno"><svg viewBox="0 0 24 24"><circle cx="6" cy="17" r="3.5"/><circle cx="18" cy="17" r="3.5"/><path d="M6 17 10 8h5l3 9M10 8 8.5 5H6M15 8l-1.5-3H11"/></svg><span>Entreno</span></button>
    <button data-mod="comida"><svg viewBox="0 0 24 24"><path d="M5 3v7M8.5 3v7M6.7 3v18M6.7 10h1.8M17 3c-1.7 1.8-2.5 4.5-2.5 7 0 1.7.8 2.5 2.5 2.5V21"/></svg><span>Comida</span></button>
    <button data-mod="carrera"><svg viewBox="0 0 24 24"><path d="M5 21V4h11l-2.5 4L16 12H5"/></svg><span>Carrera</span></button>
    <button data-mod="datos"><svg viewBox="0 0 24 24"><path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/></svg><span>Datos</span></button>
    <button data-mod="ajustes"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/></svg><span>Ajustes</span></button>
  </nav>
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
  ring($("recRing"), r ? r.score : null);
  $("recLabel").textContent = r && r.score != null ? (r.score >= 75 ? "Recuperado" : r.score >= 55 ? "Aceptable" : "Recuperación baja") : "Sin datos";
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

  cargarDiario();
  cargarGimnasio();
  cargarEntreno();
  cargarCarrera();
  if (d.series) {
    lineChart($("chartCarga"), [
      { name: "Fitness CTL", color: "#52d273", values: d.series.map(function(s){ return s.ctl; }) },
      { name: "Fatiga ATL", color: "#ff6b6b", values: d.series.map(function(s){ return s.atl; }) },
      { name: "Forma TSB", color: "#4cc2ff", values: d.series.map(function(s){ return s.tsb; }) },
    ], "Carga 6 semanas");
    lineChart($("chartRec"), [
      { name: "VFC ms", color: "#4cc2ff", values: d.series.map(function(s){ return s.hrv; }) },
      { name: "Pulso reposo", color: "#ffb454", values: d.series.map(function(s){ return s.rhr; }) },
      { name: "Sueño h", color: "#c77dff", values: d.series.map(function(s){ return s.sueno_h; }) },
    ], "Recuperación 6 semanas");
  }
  $("datosKpis").innerHTML =
    '<div class="kpi"><b>' + (c ? c.ctl : "–") + '</b><span>Fitness CTL</span></div>' +
    '<div class="kpi"><b>' + (c ? c.atl : "–") + '</b><span>Fatiga ATL</span></div>' +
    '<div class="kpi"><b style="color:' + (c ? (c.tsb >= 5 ? "#8ed081" : c.tsb >= -10 ? "#f6b81e" : "#eb5757") : "inherit") + '">' + (c ? c.tsb : "–") + '</b><span>Forma TSB</span></div>' +
    '<div class="kpi"><b>' + (f.vigente_w || "–") + ' W</b><span>FTP</span></div>' +
    '<div class="kpi"><b>' + (f.eftp_intervals_w || "–") + ' W</b><span>eFTP</span></div>' +
    '<div class="kpi"><b>' + (d.peso ? d.peso.kg + " kg" : "–") + '</b><span>Peso</span></div>';
  if (d.series) {
    lineChart($("chartDatosCarga"), [
      { name: "CTL", color: "#8ed081", values: d.series.map(function(s){ return s.ctl; }) },
      { name: "ATL", color: "#eb5757", values: d.series.map(function(s){ return s.atl; }) },
      { name: "TSB", color: "#4ea8de", values: d.series.map(function(s){ return s.tsb; }) },
    ], "Carga");
    lineChart($("chartCuerpo"), [
      { name: "VFC", color: "#35c4b5", values: d.series.map(function(s){ return s.hrv; }) },
      { name: "Pulso reposo", color: "#f6b81e", values: d.series.map(function(s){ return s.rhr; }) },
      { name: "Peso", color: "#b388ff", values: d.series.map(function(s){ return s.peso; }) },
    ], "Cuerpo");
  }
  $("datosRendimiento").innerHTML =
    fila("Rampa 7 días", c && c.rampa_7d != null ? c.rampa_7d : "–") +
    fila("Fitness 28 días", c && c.fitness_28d != null ? (c.fitness_28d >= 0 ? "+" : "") + c.fitness_28d : "–") +
    fila("FTP estado", f.estado === "confirmado" ? "Confirmado" : "Provisional, pendiente de confirmar") +
    '<p class="muted">CTL fitness, ATL fatiga, TSB forma = CTL − ATL. Glosario rápido para leer la pantalla sin caja negra.</p>';
  var cu = d.cuerpo || {};
  $("cuerpoKpis").innerHTML =
    '<div class="kpi"><b>' + (cu.body_battery == null ? "–" : Math.round(cu.body_battery)) + '</b><span>Body Battery</span></div>' +
    '<div class="kpi"><b>' + (cu.estres == null ? "–" : Math.round(cu.estres)) + '</b><span>Estrés</span></div>' +
    '<div class="kpi"><b>' + (cu.spo2 == null ? "–" : Math.round(cu.spo2) + "%") + '</b><span>SpO2</span></div>' +
    '<div class="kpi"><b>' + (cu.respiracion == null ? "–" : Math.round(cu.respiracion)) + '</b><span>Respiración</span></div>' +
    '<div class="kpi"><b>' + (cu.pasos == null ? "–" : Math.round(cu.pasos)) + '</b><span>Pasos</span></div>' +
    '<div class="kpi"><b>' + (cu.grasa_pct == null ? "–" : cu.grasa_pct + "%") + '</b><span>Grasa</span></div>';
  $("cuerpoDetalle").innerHTML = '<p class="muted">Señales de Garmin vía intervals.icu' +
    (cu.fecha_dato ? ", datos del " + cu.fecha_dato : "") + '. Lo que la fuente no manda se muestra vacío.</p>';
  $("revisionSemanal").innerHTML =
    fila("Recuperación hoy", r && r.score != null ? r.score + "/100" : "sin datos") +
    fila("Fitness · fatiga · forma", c ? c.ctl + " · " + c.atl + " · " + c.tsb : "sin datos") +
    fila("Fitness 28 días", c && c.fitness_28d != null ? (c.fitness_28d >= 0 ? "+" : "") + c.fitness_28d : "–") +
    '<p class="muted">El detalle de la semana está en Entreno, el diario en Comida y el gimnasio en su módulo. Aquí solo el resumen para revisar el domingo.</p>';
  $("fuentes").innerHTML = d.fuentes.map(function(s){
    var extra = s.capturado_en ? "capturado " + new Date(s.capturado_en).toLocaleString("es-ES") +
      " · último dato " + s.ultimo_dato + " · " + s.dias + " días" :
      (s.ultimo_snapshot ? "último snapshot " + new Date(s.ultimo_snapshot.fetched_at).toLocaleString("es-ES") : "sin snapshots aún");
    return fila(s.nombre, "") + '<div class="muted">' + extra + "</div>";
  }).join("") + (d.peso ? fila("Peso", d.peso.kg + " kg") + '<div class="muted">' + d.peso.fuente + " · " + d.peso.fecha_dato + "</div>" : "");
}


async function cargarDiario(){
  var res = await fetch("/api/diario");
  if (!res.ok) return;
  var d = await res.json();
  $("kcalHoy").textContent = d.totales.kcal + " / " + d.objetivo.kcal + " kcal";
  function barraMacro(nombre, valor, objetivo, color){
    var pct = objetivo > 0 ? Math.min(100, Math.round(valor / objetivo * 100)) : 0;
    return fila(nombre, valor + " / " + objetivo + " g · " + pct + "%") +
      '<div class="macrobar"><i style="width:' + pct + '%;background:' + color + '"></i></div>';
  }
  $("macros").innerHTML =
    barraMacro("Hidratos", d.totales.carbs_g, d.objetivo.carbs_g, "#ffb454") +
    barraMacro("Proteína", d.totales.protein_g, d.objetivo.protein_g, "#52d273") +
    barraMacro("Grasa", d.totales.fat_g, d.objetivo.fat_g, "#4cc2ff") +
    fila("Fibra · sodio", d.totales.fiber_g + " g · " + d.totales.sodium_mg + " mg") +
    fila("Te quedan", d.restante.kcal + " kcal");
  $("objetivoFormula").textContent = d.objetivo.formula +
    " Hoy: base " + d.objetivo.base_descanso_kcal + " + entreno " + d.objetivo.gasto_entreno_kcal +
    " kcal (" + d.objetivo.actividades + " actividades), peso usado " + d.objetivo.peso_usado_kg + " kg.";
  donut($("chartMacros"), [
    { name: "Hidratos", value: d.totales.carbs_g * 4, color: "#ffb454" },
    { name: "Proteína", value: d.totales.protein_g * 4, color: "#52d273" },
    { name: "Grasa", value: d.totales.fat_g * 9, color: "#4cc2ff" },
  ], d.totales.kcal);
  if (d.tendencia) {
    barChart($("chartComida"), d.tendencia.map(function(x){
      return { label: x.fecha.slice(8), value: x.kcal, color: x.kcal >= d.objetivo.kcal * 0.9 ? "#52d273" : "#ffb454" };
    }), "Kcal últimos 14 días");
  }
  anillos($("anillosCombustible"), [
    { valor: d.totales.kcal, objetivo: d.objetivo.kcal, color: "#f5f5f0" },
    { valor: d.totales.carbs_g, objetivo: d.objetivo.carbs_g, color: "#d8c49a" },
    { valor: d.totales.protein_g, objetivo: d.objetivo.protein_g, color: "#4ea8de" },
    { valor: d.totales.fat_g, objetivo: d.objetivo.fat_g, color: "#b388ff" },
  ]);
  $("combustibleTexto").innerHTML =
    fila("Kcal", d.totales.kcal + " / " + d.objetivo.kcal) +
    fila("Hidratos", d.totales.carbs_g + " / " + d.objetivo.carbs_g + " g") +
    fila("Proteína", d.totales.protein_g + " / " + d.objetivo.protein_g + " g") +
    fila("Grasa", d.totales.fat_g + " / " + d.objetivo.fat_g + " g") +
    fila("Agua", (d.agua.ml / 1000) + " / " + (d.agua.objetivo_ml / 1000) + " l");
  $("habitosHoyCuenta").textContent = d.habitos.filter(function(h){ return h.done; }).length + " de " + d.habitos.length;
  $("habitosHoy").innerHTML = d.habitos.map(function(h){
    return '<label class="row"><span>' + h.habit + '</span><input type="checkbox" style="width:auto" data-habito-hoy="' +
      h.habit.replace(/"/g, "&quot;") + '"' + (h.done ? " checked" : "") + "></label>";
  }).join("");
  document.querySelectorAll("[data-habito-hoy]").forEach(function(cb){
    cb.onchange = async function(){
      await fetch("/api/habito", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ habit: cb.getAttribute("data-habito-hoy"), done: cb.checked }) });
      cargarDiario();
    };
  });
  $("guiaComida").innerHTML =
    fila("Descanso", d.objetivo.base_descanso_kcal + " kcal") +
    fila("Con entreno", "base + gasto real del día") +
    fila("Proteína", d.objetivo.protein_g + " g · " + Math.round(d.objetivo.protein_g / d.objetivo.peso_usado_kg * 10) / 10 + " g/kg") +
    fila("Grasa", d.objetivo.fat_g + " g") +
    fila("Agua", (d.agua.objetivo_ml / 1000) + " l") +
    '<p class="muted">En carrera el objetivo es otro: mira el plan de avituallamiento en el módulo Carrera y practícalo en las largas.</p>';
  $("objBase").value = d.objetivo.base_descanso_kcal;
  $("objFat").value = d.objetivo.fat_g;
  $("objWater").value = d.agua.objetivo_ml;
  $("objProtein").value = Math.round(d.objetivo.protein_g / d.objetivo.peso_usado_kg * 10) / 10;

  $("favChips").innerHTML = d.catalogo.filter(function(a){ return a.favorite; }).map(function(a){
    return '<button data-fav="' + a.id + '">' + a.name + "</button>";
  }).join("");
  document.querySelectorAll("[data-fav]").forEach(function(b){
    b.onclick = function(){ $("foodSelect").value = b.getAttribute("data-fav"); $("foodGrams").focus(); };
  });
  var ordenMomentos = ["Desayuno", "Comida", "Merienda", "Entreno", "Cena", "Snack"];
  $("comidas").innerHTML = d.comidas.length ? ordenMomentos.map(function(momento){
    var delMomento = d.comidas.filter(function(c){ return (c.meal || "Comida") === momento; });
    if (!delMomento.length) return "";
    var kcalMomento = delMomento.reduce(function(s, c){ return s + c.kcal; }, 0);
    return '<div class="muted" style="margin-top:.8rem">' + momento + " · " + Math.round(kcalMomento) + " kcal</div>" +
      delMomento.map(function(c){
        return '<div class="row"><span>' + c.name + (c.grams ? " · " + c.grams + " g" : "") +
          '</span><strong>' + Math.round(c.kcal) + ' kcal</strong></div>' +
          '<button class="secondary" data-borrar="' + c.id + '">Borrar</button>';
      }).join("");
  }).join("") : '<p class="muted">Nada registrado todavía.</p>';
  document.querySelectorAll("[data-borrar]").forEach(function(b){
    b.onclick = async function(){
      await fetch("/api/comida/" + b.getAttribute("data-borrar"), { method:"DELETE" });
      cargarDiario();
    };
  });

  var sel = $("foodSelect");
  var previo = sel.value;
  sel.innerHTML = d.catalogo.map(function(f){
    return '<option value="' + f.id + '">' + (f.favorite ? "★ " : "") + f.name + " · " + f.kcal_100 + " kcal/100 g</option>";
  }).join("");
  if (previo) sel.value = previo;

  $("aguaHoy").textContent = (d.agua.ml / 1000).toFixed(2).replace(".", ",") + " / " +
    (d.agua.objetivo_ml / 1000).toFixed(1).replace(".", ",") + " l";

  $("habitos").innerHTML = d.habitos.map(function(h){
    return '<label class="row" style="color:#f2f5f7"><span>' + h.habit + '</span>' +
      '<input type="checkbox" style="width:auto" data-habito="' + h.habit.replace(/"/g, "&quot;") + '"' +
      (h.done ? " checked" : "") + "></label>";
  }).join("");
  document.querySelectorAll("[data-habito]").forEach(function(cb){
    cb.onchange = async function(){
      await fetch("/api/habito", { method:"POST", headers:{"content-type":"application/json"},
        body: JSON.stringify({ habit: cb.getAttribute("data-habito"), done: cb.checked }) });
    };
  });
}

async function postJson(url, body){
  var res = await fetch(url, { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(body) });
  return { ok: res.ok, data: await res.json().catch(function(){ return {}; }) };
}

$("foodBtn").onclick = async function(){
  var r = await postJson("/api/comida", { food_id: Number($("foodSelect").value),
    grams: Number($("foodGrams").value), meal: $("mealSelect").value });
  $("foodMsg").textContent = r.ok ? "Registrado." : (r.data.error || "No se pudo registrar.");
  if (r.ok) cargarDiario();
};
$("favBtn").onclick = async function(){
  await postJson("/api/alimentos/" + $("foodSelect").value + "/favorito", {});
  cargarDiario();
};
$("manualBtn").onclick = async function(){
  var r = await postJson("/api/comida", { name: $("manualName").value, kcal: Number($("manualKcal").value),
    protein_g: $("manualProtein").value, carbs_g: $("manualCarbs").value, fat_g: $("manualFat").value,
    meal: $("mealSelect").value });
  $("foodMsg").textContent = r.ok ? "Registrado." : (r.data.error || "No se pudo registrar.");
  if (r.ok) cargarDiario();
};
$("catalogBtn").onclick = async function(){
  var r = await postJson("/api/alimentos", { name: $("manualName").value, kcal_100: Number($("manualKcal").value),
    protein_100: $("manualProtein").value, carbs_100: $("manualCarbs").value, fat_100: $("manualFat").value });
  $("foodMsg").textContent = r.ok ? "Guardado en el catálogo." : (r.data.error || "No se pudo guardar.");
  if (r.ok) cargarDiario();
};
$("objBtn").onclick = async function(){
  var r = await postJson("/api/objetivos", { nutrition_base_kcal: Number($("objBase").value),
    protein_g_per_kg: Number($("objProtein").value), fat_g: Number($("objFat").value),
    water_goal_ml: Number($("objWater").value) });
  $("foodMsg").textContent = r.ok ? "Objetivos guardados." : (r.data.error || "No se pudieron guardar.");
  if (r.ok) cargarDiario();
};
document.querySelectorAll("[data-agua]").forEach(function(b){
  b.onclick = async function(){
    await postJson("/api/agua", { ml: Number(b.getAttribute("data-agua")) });
    cargarDiario();
  };
});
$("aguaUndo").onclick = async function(){
  await postJson("/api/agua", { undo: true });
  cargarDiario();
};
$("habitAdd").onclick = async function(){
  if (!$("habitNew").value.trim()) return;
  await postJson("/api/habito", { habit: $("habitNew").value.trim(), add: true });
  $("habitNew").value = "";
  cargarDiario();
};


var gymData = null;
var gymTimerId = null;


function heatColor(series){
  if (!series) return "#26313f";
  if (series <= 3) return "#4cc2ff";
  if (series <= 6) return "#52d273";
  if (series <= 9) return "#ffd166";
  if (series <= 13) return "#ffb454";
  return "#ff6b6b";
}
function pintarMapaMuscular(d){
  var vol = {}, fat = {};
  var add = function(map, muscle, series){
    if (muscle === "Isquios y glúteo") { map["Isquios"] = (map["Isquios"] || 0) + series; map["Glúteo"] = (map["Glúteo"] || 0) + series; }
    else map[muscle] = (map[muscle] || 0) + series;
  };
  d.semana.volumen_por_musculo.forEach(function(m){ add(vol, m.muscle, m.series); });
  d.semana.fatiga_reciente.forEach(function(m){ add(fat, m.muscle, m.series); });
  document.querySelectorAll(".muscle").forEach(function(shape){
    var muscle = shape.getAttribute("data-muscle");
    shape.setAttribute("fill", heatColor(vol[muscle] || 0));
    shape.onclick = function(){
      document.querySelectorAll(".muscle").forEach(function(s){ s.classList.toggle("selected", s.getAttribute("data-muscle") === muscle); });
      var ejercicios = d.catalogo.filter(function(e){
        return e.muscle === muscle || (muscle === "Isquios" && e.muscle === "Isquios y glúteo") || (muscle === "Glúteo" && e.muscle === "Isquios y glúteo");
      }).map(function(e){ return e.name; });
      $("muscleDetail").innerHTML =
        fila(muscle, (vol[muscle] || 0) + " series esta semana") +
        fila("Fatiga 48 h", (fat[muscle] || 0) + " series") +
        '<div class="muted">Ejercicios: ' + (ejercicios.join(", ") || "sin ejercicios en el catálogo") + "</div>" +
        ((vol[muscle] || 0) === 0 ? '<div class="warn">Sin trabajo esta semana: candidato a meter en la próxima sesión.</div>' : "") +
        ((fat[muscle] || 0) >= 6 ? '<div class="warn">Fatiga reciente alta: valora aligerar o cambiar de grupo hoy.</div>' : "");
    };
  });
}

async function cargarGimnasio(){
  var res = await fetch("/api/gimnasio");
  if (!res.ok) return;
  gymData = await res.json();
  var d = gymData;
  $("gymInterferencia").textContent = d.interferencia || "";
  $("gymSemana").innerHTML =
    fila("Sesiones esta semana", d.semana.sesiones) +
    (d.semana.volumen_por_musculo.length
      ? d.semana.volumen_por_musculo.map(function(m){ return fila(m.muscle, m.series + " series"); }).join("")
      : '<p class="muted">Sin series registradas esta semana.</p>') +
    '<p class="muted">' + d.semana.nota + "</p>" +
    (d.semana.fatiga_reciente.length
      ? '<p class="muted">Fatiga reciente (48 h): ' + d.semana.fatiga_reciente.map(function(m){ return m.muscle + " " + m.series; }).join(", ") + "</p>"
      : "");
  var sel = $("routineSelect");
  var previo = sel.value;
  sel.innerHTML = d.rutinas.map(function(r){ return '<option value="' + r.id + '">' + r.name + "</option>"; }).join("");
  if (previo) sel.value = previo;
  muscleBars($("chartGym"), d.semana.volumen_por_musculo);
  pintarMapaMuscular(d);
  $("gymRecords").innerHTML = d.records.length
    ? d.records.map(function(r){ return fila(r.ejercicio, r.rm_estimado + " kg · " + r.peso + "×" + r.reps + " · " + r.fecha); }).join("")
    : '<p class="muted">Aún sin récords: se calculan con tus series.</p>';
  pintarSesion();
}

function pintarSesion(){
  var d = gymData;
  var box = $("gymSesion");
  if (!d.sesion_activa) { box.innerHTML = ""; $("gymStart").hidden = false; return; }
  $("gymStart").hidden = true;
  var rutina = d.rutinas.find(function(r){ return r.id === d.sesion_activa.routine_id; });
  var ejercicios = rutina ? rutina.ejercicios : [];
  var html = '<p><strong>' + d.sesion_activa.name + "</strong> · en curso</p>";
  ejercicios.forEach(function(re){
    var hechas = d.sesion_activa.series.filter(function(s){ return s.exercise_id === re.exercise_id; });
    html += '<div class="card" style="background:#12181f"><strong>' + re.exercise_name + "</strong>" +
      '<div class="muted">' + re.target_sets + "×" + re.reps_min + "-" + re.reps_max +
      " · RIR " + re.target_rir + " · descanso " + re.rest_secs + " s" +
      (re.backup_name ? " · reserva: " + re.backup_name : "") + "</div>" +
      (re.ultima_vez ? '<div class="muted">Última vez (' + re.ultima_vez.fecha + "): " +
        re.ultima_vez.series.map(function(s){ return (s.peso == null ? "" : s.peso + " kg × ") + s.reps; }).join(", ") + "</div>" : "") +
      '<div class="muted">' + re.sugerencia.texto + "</div>" +
      hechas.map(function(s){
        return '<div class="row"><span>' + s.kind + " · " + (s.weight_kg == null ? "" : s.weight_kg + " kg × ") +
          (s.reps == null ? s.seconds + " s" : s.reps) + (s.rir == null ? "" : " · RIR " + s.rir) +
          '</span><button class="secondary" style="width:auto" data-borrar-serie="' + s.id + '">Borrar</button></div>';
      }).join("") +
      '<div class="grid">' +
      '<div><label>Peso kg</label><input type="number" step="0.5" inputmode="decimal" id="w-' + re.exercise_id + '" value="' + (re.sugerencia.peso_sugerido == null ? "" : re.sugerencia.peso_sugerido) + '"></div>' +
      '<div><label>Reps</label><input type="number" inputmode="numeric" id="r-' + re.exercise_id + '"></div>' +
      '<div><label>RIR</label><input type="number" step="0.5" inputmode="decimal" id="rir-' + re.exercise_id + '" value="' + re.target_rir + '"></div>' +
      '<div><label>Tipo</label><select id="k-' + re.exercise_id + '"><option value="normal">Normal</option><option value="calentamiento">Calentamiento</option><option value="drop">Drop</option><option value="fallo">Al fallo</option></select></div>' +
      "</div>" +
      '<button data-serie="' + re.exercise_id + '">Registrar serie</button></div>';
  });
  html += '<label>Notas de la sesión (dolor, técnica…)</label><textarea id="gymNotes" rows="2"></textarea>' +
    '<button id="gymFinish">Finalizar sesión</button>';
  box.innerHTML = html;

  box.querySelectorAll("[data-serie]").forEach(function(b){
    b.onclick = async function(){
      var exId = b.getAttribute("data-serie");
      var r = await postJson("/api/gimnasio/serie", {
        session_id: gymData.sesion_activa.id, exercise_id: Number(exId),
        weight_kg: $("w-" + exId).value, reps: $("r-" + exId).value,
        rir: $("rir-" + exId).value, kind: $("k-" + exId).value });
      $("gymMsg").textContent = r.ok ? "Serie registrada." : (r.data.error || "No se pudo registrar.");
      if (r.ok) cargarGimnasio();
    };
  });
  box.querySelectorAll("[data-borrar-serie]").forEach(function(b){
    b.onclick = async function(){
      await fetch("/api/gimnasio/serie/" + b.getAttribute("data-borrar-serie"), { method:"DELETE" });
      cargarGimnasio();
    };
  });
  $("gymFinish").onclick = async function(){
    await postJson("/api/gimnasio/finalizar", { session_id: gymData.sesion_activa.id, notes: $("gymNotes").value });
    $("gymMsg").textContent = "Sesión guardada.";
    cargarGimnasio();
  };
}

$("gymStart").onclick = async function(){
  var r = await postJson("/api/gimnasio/sesion", { routine_id: Number($("routineSelect").value) });
  $("gymMsg").textContent = r.ok ? "Sesión en curso." : "No se pudo empezar.";
  if (r.ok) cargarGimnasio();
};
document.querySelectorAll("[data-descanso]").forEach(function(b){
  b.onclick = function(){
    var left = Number(b.getAttribute("data-descanso"));
    clearInterval(gymTimerId);
    $("gymTimer").textContent = left + " s";
    gymTimerId = setInterval(function(){
      left--;
      $("gymTimer").textContent = left > 0 ? left + " s" : "¡A por la serie!";
      if (left <= 0) { clearInterval(gymTimerId); if (navigator.vibrate) navigator.vibrate([200, 100, 200]); }
    }, 1000);
  };
});
$("exAdd").onclick = async function(){
  var r = await postJson("/api/gimnasio/ejercicio", { name: $("exName").value, muscle: $("exMuscle").value, equipment: $("exEquip").value });
  $("gymMsg").textContent = r.ok ? "Ejercicio guardado." : (r.data.error || "No se pudo guardar.");
  if (r.ok) cargarGimnasio();
};


// --- Módulos ---
function showModule(name){
  document.querySelectorAll(".module").forEach(function(s){ s.classList.toggle("active", s.id === "mod-" + name); });
  document.querySelectorAll("#mainNav button").forEach(function(b){ b.classList.toggle("active", b.getAttribute("data-mod") === name); });
  try { localStorage.setItem("wolf-modulo", name); } catch(e) {}
  window.scrollTo(0, 0);
}
document.querySelectorAll("#mainNav button").forEach(function(b){
  b.onclick = function(){ showModule(b.getAttribute("data-mod")); };
});
try { var savedMod = localStorage.getItem("wolf-modulo"); if (savedMod) showModule(savedMod); } catch(e) {}

// --- Gráficos SVG sin librerías ---
function lineChart(el, series, titulo){
  var W = 640, H = 190, pad = 14;
  var all = [];
  series.forEach(function(s){ s.values.forEach(function(v){ if (v != null) all.push(v); }); });
  if (!all.length) { el.innerHTML = '<p class="muted">Sin datos todavía.</p>'; return; }
  var min = Math.min.apply(null, all), max = Math.max.apply(null, all);
  if (max === min) { max += 1; min -= 1; }
  var gid = "g" + Math.random().toString(36).slice(2, 8);
  function punto(v, i, n){
    var x = pad + (W - 2 * pad) * (n <= 1 ? 0 : i / (n - 1));
    var y = H - pad - (H - 2 * pad) * ((v - min) / (max - min));
    return [x, y];
  }
  function suave(pts){
    if (pts.length < 3) return "M" + pts.map(function(p){ return p[0].toFixed(1) + "," + p[1].toFixed(1); }).join(" L");
    var d = "M" + pts[0][0].toFixed(1) + "," + pts[0][1].toFixed(1);
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
      var c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
      var c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += " C" + c1x.toFixed(1) + "," + c1y.toFixed(1) + " " + c2x.toFixed(1) + "," + c2y.toFixed(1) + " " + p2[0].toFixed(1) + "," + p2[1].toFixed(1);
    }
    return d;
  }
  var paths = series.map(function(s, si){
    var pts = [];
    s.values.forEach(function(v, i){ if (v != null) pts.push(punto(v, i, s.values.length)); });
    if (!pts.length) return "";
    var d = suave(pts);
    var area = si === 0 ? '<path d="' + d + " L" + pts[pts.length - 1][0].toFixed(1) + "," + (H - pad) + " L" + pts[0][0].toFixed(1) + "," + (H - pad) + ' Z" fill="url(#' + gid + ')" stroke="none"/>' : "";
    var last = pts[pts.length - 1];
    return area + '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2.4" stroke-linecap="round"/>' +
      '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.6" fill="' + s.color + '"/>';
  }).join("");
  el.innerHTML = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + titulo + '">' +
    '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0" stop-color="' + series[0].color + '" stop-opacity=".28"/>' +
    '<stop offset="1" stop-color="' + series[0].color + '" stop-opacity="0"/></linearGradient></defs>' +
    [0.25, 0.5, 0.75].map(function(f){
      var y = pad + (H - 2 * pad) * f;
      return '<line x1="' + pad + '" x2="' + (W - pad) + '" y1="' + y + '" y2="' + y + '" stroke="#232526" stroke-width="1"/>';
    }).join("") + paths + "</svg>" +
    '<div class="legend"><span>min ' + Math.round(min * 10) / 10 + " · max " + Math.round(max * 10) / 10 + "</span>" + series.map(function(s){
      var vals = s.values.filter(function(v){ return v != null; });
      return '<span><i style="background:' + s.color + '"></i>' + s.name + (vals.length ? " · " + Math.round(vals[vals.length - 1] * 10) / 10 : "") + "</span>";
    }).join("") + "</div>";
}

function barChart(el, items, titulo, color){
  var W = 640, H = 220, pad = 30;
  var max = Math.max.apply(null, items.map(function(i){ return i.value; }).concat([1]));
  var bw = (W - pad * 2) / Math.max(items.length, 1);
  var svg = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + titulo + '">';
  items.forEach(function(it, i){
    var h = (H - 60) * (it.value / max);
    var bx = pad + i * bw + bw * 0.18, by = H - 34 - h;
    svg += '<rect x="' + bx + '" y="' + by + '" width="' + bw * 0.64 + '" height="' + h + '" rx="6" fill="' + (it.color || color || "#ffb454") + '"/>' +
      '<text x="' + (bx + bw * 0.32) + '" y="' + (by - 6) + '" fill="#eef3f7" font-size="15" text-anchor="middle">' + it.value + "</text>" +
      '<text x="' + (bx + bw * 0.32) + '" y="' + (H - 10) + '" fill="#93a5b5" font-size="14" text-anchor="middle">' + it.label + "</text>";
  });
  svg += "</svg>";
  el.innerHTML = svg;
}

function donut(el, parts, centro){
  var total = parts.reduce(function(a, p){ return a + p.value; }, 0);
  if (!total) { el.innerHTML = ""; return; }
  var R = 80, C = 2 * Math.PI * R, offset = 0;
  var svg = '<svg viewBox="0 0 220 220" style="max-width:220px;margin:auto" role="img">';
  parts.forEach(function(p){
    var len = C * (p.value / total);
    svg += '<circle cx="110" cy="110" r="' + R + '" fill="none" stroke="' + p.color + '" stroke-width="30" ' +
      'stroke-dasharray="' + len + " " + (C - len) + '" stroke-dashoffset="' + (-offset) + '" transform="rotate(-90 110 110)"/>';
    offset += len;
  });
  svg += '<text x="110" y="106" fill="#eef3f7" font-size="24" font-weight="800" text-anchor="middle">' + centro + "</text>" +
    '<text x="110" y="130" fill="#93a5b5" font-size="14" text-anchor="middle">kcal</text></svg>';
  svg += '<div class="legend" style="justify-content:center">' + parts.map(function(p){
    return '<span><i style="background:' + p.color + '"></i>' + p.name + " " + Math.round(p.value / total * 100) + "%</span>";
  }).join("") + "</div>";
  el.innerHTML = svg;
}

function muscleBars(el, items){
  if (!items.length) { el.innerHTML = ""; return; }
  var max = Math.max.apply(null, items.map(function(i){ return i.series; }));
  el.innerHTML = items.map(function(m){
    return '<div class="bar-row"><span>' + m.muscle + '</span><div class="bar-track"><div class="bar-fill" style="width:' +
      Math.round(m.series / max * 100) + '%"></div></div><strong>' + m.series + " series</strong></div>";
  }).join("");
}


function ring(el, score){
  var R = 52, C = 2 * Math.PI * R;
  var pct = score == null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  var color = score == null ? "#2a2c2e" : score >= 75 ? "#8ed081" : score >= 55 ? "#f6b81e" : "#eb5757";
  el.innerHTML = '<svg viewBox="0 0 130 130" style="width:118px;height:118px">' +
    '<circle cx="65" cy="65" r="' + R + '" fill="none" stroke="#1a1b1c" stroke-width="11"/>' +
    '<circle cx="65" cy="65" r="' + R + '" fill="none" stroke="' + color + '" stroke-width="11" stroke-linecap="round" ' +
    'stroke-dasharray="' + (C * pct) + " " + C + '" transform="rotate(-90 65 65)"/>' +
    '<text x="65" y="72" fill="#f5f5f0" font-size="30" font-weight="800" text-anchor="middle">' + (score == null ? "–" : score) + "</text></svg>";
}

function pintarPlan(d){
  // Plan de 25 semanas de tu app original, auditado el 16 dic 2026.
  var plan = [
    ["2026-11-30","Base 1",7.3],["2026-12-07","Base 1",7.5],["2026-12-14","Base 1",7.8],
    ["2026-12-21","Base 1 · descarga",4.3],["2026-12-28","Base 1",8.3],["2027-01-04","Base 2",8.6],
    ["2027-01-11","Base 2",8.4],["2027-01-18","Base 2 · descarga",4.5],["2027-01-25","Base 2",9.0],
    ["2027-02-01","Base 2",9.2],["2027-02-08","Base 2",9.4],["2027-02-15","Construcción · descarga",4.6],
    ["2027-02-22","Construcción",9.6],["2027-03-01","Construcción",9.8],["2027-03-08","Construcción",9.4],
    ["2027-03-15","Construcción · descarga",4.8],["2027-03-22","Construcción",10.0],
    ["2027-03-29","Específico",9.6],["2027-04-05","Específico · pico",11.0],["2027-04-12","Específico",8.6],
    ["2027-04-19","Específico",10.2],["2027-04-26","Específico",9.0],["2027-05-03","Afinar",7.4],
    ["2027-05-10","Afinar",5.4],["2027-05-17","Semana de carrera",3.0],
  ];
  var hoyStr = new Date().toISOString().slice(0, 10);
  var filas = plan.map(function(s, i){
    return { semana: i + 1, fecha: s[0], fase: s[1], horas: s[2],
      actual: hoyStr >= s[0] && (i === plan.length - 1 || hoyStr < plan[i + 1][0]) };
  });
  barChart($("chartPlan"), filas.map(function(f){
    return { label: "S" + f.semana, value: f.horas,
      color: f.actual ? "#f6b81e" : f.fase.indexOf("Base") === 0 ? "#4ea8de" : f.fase.indexOf("Construcción") === 0 ? "#8ed081" : f.fase.indexOf("Específico") === 0 ? "#f2994a" : "#eb5757" };
  }), "Horas por semana");
  $("planSemanas").innerHTML = filas.map(function(f){
    return fila((f.actual ? "▶ " : "") + "Semana " + f.semana + " · " + f.fecha, f.horas + " h") +
      '<div class="muted">' + f.fase + (f.actual ? " · semana actual" : "") + "</div>";
  }).join("");
}

// --- Entreno ---
async function cargarEntreno(){
  var res = await fetch("/api/entreno");
  if (!res.ok) return;
  var d = await res.json();
  var s = d.semana;
  $("entrenoKpis").innerHTML =
    '<div class="kpi"><b>' + s.realizado_h + ' h</b><span>Realizado</span></div>' +
    '<div class="kpi"><b>' + s.planificado_h + ' h</b><span>Plan semana</span></div>' +
    '<div class="kpi"><b>' + (s.cumplimiento_pct == null ? "–" : s.cumplimiento_pct + "%") + '</b><span>Cumplimiento</span></div>' +
    '<div class="kpi"><b>' + s.tss_semana + '</b><span>TSS semana</span></div>' +
    '<div class="kpi"><b>' + (d.intensidad ? d.intensidad.z1_z2_pct + "%" : "–") + '</b><span>Z1-Z2 7 días</span></div>' +
    '<div class="kpi"><b>' + (d.durabilidad && d.durabilidad.desacoplamiento_pct != null ? d.durabilidad.desacoplamiento_pct + "%" : "–") + '</b><span>Desacoplamiento</span></div>';
  var diasSemana = ["L", "M", "X", "J", "V", "S", "D"];
  barChart($("chartSemana"), s.dias.map(function(dia, i){
    var plan = dia.planificado.reduce(function(a, e){ return a + e.minutos; }, 0);
    var hecho = dia.realizado.reduce(function(a, e){ return a + e.minutos; }, 0);
    return { label: diasSemana[i], value: hecho, color: dia.futuro ? "#26313f" : (hecho >= plan && plan > 0 ? "#52d273" : "#ffb454") };
  }), "Minutos realizados por día");
  $("entrenoDias").innerHTML = s.dias.map(function(dia){
    var plan = dia.planificado.map(function(e){ return e.nombre + " " + e.minutos + " min"; }).join(", ") || "Descanso";
    var hecho = dia.realizado.map(function(e){ return e.nombre + " " + e.minutos + " min · TSS " + e.tss; }).join(", ");
    return fila(dia.fecha.slice(8) + "/" + dia.fecha.slice(5, 7) + (dia.futuro ? " · futuro" : ""), hecho || (dia.futuro ? plan : "—")) +
      '<div class="muted">Plan: ' + plan + "</div>";
  }).join("");
  $("semanaHoy").textContent = s.realizado_h + " de " + s.planificado_h + " h de bici";
  $("semanaHoyBarra").style.width = (s.planificado_h > 0 ? Math.min(100, s.realizado_h / s.planificado_h * 100) : 0) + "%";
  $("calendarioSemana").innerHTML = s.dias.map(function(dia, i){
    var hecho = dia.realizado.reduce(function(a, e){ return a + e.minutos; }, 0);
    var plan = dia.planificado.reduce(function(a, e){ return a + e.minutos; }, 0);
    var hoyStr = new Date().toISOString().slice(0, 10);
    return '<div class="dia' + (hecho > 0 ? " hecho" : "") + (dia.fecha === hoyStr ? " hoy" : "") + '">' +
      diasSemana[i] + "<b>" + dia.fecha.slice(8) + "</b>" +
      (hecho ? hecho + " min" : plan ? plan + " min plan" : "Descanso") + "</div>";
  }).join("");
  $("calendarioHoy").innerHTML = $("calendarioSemana").innerHTML;
  if (d.heatmap) {
    $("chartHeatmap").innerHTML = '<div class="heatmap">' + d.heatmap.map(function(h){
      var color = h.minutos === 0 ? "#1a1b1c" : h.minutos < 45 ? "#2e5e3a" : h.minutos < 90 ? "#4c9a5f" : h.minutos < 180 ? "#8ed081" : "#f6b81e";
      return '<i title="' + h.fecha + " · " + h.minutos + ' min" style="background:' + color + '"></i>';
    }).join("") + '</div><div class="legend"><span>Menos</span><span>Más minutos entrenados</span></div>';
  }
  $("otrasActividades").innerHTML = d.otras_actividades && d.otras_actividades.length
    ? d.otras_actividades.map(function(a){
        return fila(a.fecha.slice(8) + "/" + a.fecha.slice(5, 7) + " · " + a.nombre, a.minutos + " min · TSS " + a.tss) +
          '<div class="muted">' + a.tipo + "</div>";
      }).join("")
    : '<p class="muted">Sin otras actividades recientes en intervals.icu.</p>';
  if (d.mejor_potencia) {
    barChart($("chartPotencia"), d.mejor_potencia.map(function(m){
      return { label: m.duracion, value: m.vatios || 0, color: "#f6b81e" };
    }), "Curva de potencia");
    $("curvaPotencia").innerHTML = d.mejor_potencia.map(function(m){
      return fila(m.duracion, m.vatios ? m.vatios + " W" : "sin dato");
    }).join("") + (d.cadencia_media ? fila("Cadencia media 7 días", d.cadencia_media + " rpm") : "");
  }
  if (d.horas_4_semanas) {
    barChart($("chartHoras4"), d.horas_4_semanas.map(function(w){
      return { label: w.semana.slice(8) + "/" + w.semana.slice(5, 7), value: w.horas, color: "#8ed081" };
    }), "Horas por semana");
  }
  pintarDatosExtra(d);
  window.__actividades = d;
  pintarActividades("todas");
  if (!s.planificado_h) {
    var plantilla = [
      ["Descanso", 0], ["Cadencia + Fuerza A", 60], ["Descanso", 0],
      ["Rodaje Z2 + Casa Core", 75], ["Descanso", 0],
      ["Larga Z2 con desnivel", 210], ["Rodaje Z2", 120],
    ];
    var horasPlantilla = plantilla.reduce(function(suma, x){ return suma + x[1]; }, 0) / 60;
    $("semanaHoy").textContent = s.realizado_h + " de " + horasPlantilla.toFixed(1).replace(".", ",") + " h de bici (plan)";
    $("semanaHoyBarra").style.width = Math.min(100, s.realizado_h / horasPlantilla * 100) + "%";
    var hoyStr2 = new Date().toISOString().slice(0, 10);
    var calHtml = s.dias.map(function(dia, i){
      var hecho = dia.realizado.reduce(function(a, e){ return a + e.minutos; }, 0);
      return '<div class="dia' + (hecho > 0 ? " hecho" : "") + (dia.fecha === hoyStr2 ? " hoy" : "") + '">' +
        diasSemana[i] + "<b>" + dia.fecha.slice(8) + "</b>" +
        (hecho ? hecho + " min hecho" : plantilla[i][0]) + "</div>";
    }).join("");
    $("calendarioSemana").innerHTML = calHtml;
    $("calendarioHoy").innerHTML = calHtml;
    $("entrenoNota").innerHTML = '<span class="warn">Semana según tu plan de 25 semanas. intervals.icu aún no tiene estos entrenos como eventos: envíalos al Garmin desde esta pantalla y quedarán planificados de verdad.</span>';
  }
  if (s.planificado_h) {
    $("entrenoNota").textContent = s.nota + " Fuente: " + d.fuente.nombre + ", " + new Date(d.fuente.capturado_en).toLocaleString("es-ES") + ".";
  }

  if (d.intensidad) {
    donut($("chartIntensidad"), d.intensidad.zonas_pct.map(function(pct, i){
      return { name: "Z" + (i + 1), value: pct, color: ["#4cc2ff", "#52d273", "#ffd166", "#ffb454", "#ff6b6b", "#c77dff"][i] || "#93a5b5" };
    }), d.intensidad.z1_z2_pct + "%");
    $("zonasStacked").innerHTML = d.intensidad.zonas_pct.map(function(pct, i){
      return '<i style="width:' + pct + '%;background:' + ["#4ea8de", "#8ed081", "#ffd166", "#f6b81e", "#eb5757", "#b388ff"][i] + '"></i>';
    }).join("");
    $("intensidadTexto").innerHTML = fila("Z1-Z2", d.intensidad.z1_z2_pct + "% · objetivo " + d.intensidad.objetivo_z1_z2_pct + "%") +
      '<p class="muted">' + d.intensidad.nota + "</p>";
  } else {
    $("zonasStacked").innerHTML = "";
    $("chartIntensidad").innerHTML = "";
    $("intensidadTexto").innerHTML = '<p class="muted">Sin tiempos en zona en los últimos 7 días. En cuanto registres una salida con potencia, aquí verás la distribución Z1-Z6 y el porcentaje en Z1-Z2 frente al objetivo del 80%.</p>' +
      (d.horas_4_semanas ? d.horas_4_semanas.map(function(w){
        return fila("Semana " + w.semana.slice(8) + "/" + w.semana.slice(5, 7), w.horas + " h · TSS " + w.tss);
      }).join("") : "");
  }

  var du = d.durabilidad;
  $("durabilidad").innerHTML = du
    ? fila(du.nombre + " · " + du.fecha, du.minutos + " min") +
      fila("Potencia 1ª → 2ª mitad", du.potencia_primera_mitad + " → " + du.potencia_segunda_mitad + " W") +
      fila("Primera → última hora", du.potencia_primera_hora + " → " + du.potencia_ultima_hora + " W") +
      fila("Desacoplamiento", du.desacoplamiento_pct == null ? "–" : du.desacoplamiento_pct + "%") +
      '<p class="muted">' + du.nota + "</p>"
    : '<p class="muted">Sin salidas de 2 h o más en las últimas 6 semanas.</p>';

  barChart($("chartTss"), d.recientes.slice(0, 8).reverse().map(function(a){
    return { label: a.fecha.slice(8) + "/" + a.fecha.slice(5, 7), value: a.tss,
      color: a.tss >= 200 ? "#eb5757" : a.tss >= 120 ? "#f6b81e" : a.tss >= 60 ? "#8ed081" : "#4ea8de" };
  }), "TSS por salida");
  function chipEstado(texto, clase){ return '<span class="estado ' + clase + '">' + texto + "</span> "; }
  $("recientes").innerHTML = d.recientes.map(function(a){
    var chips = "";
    if (a.if != null) chips += chipEstado("IF " + a.if, a.if >= 0.9 ? "rojo" : a.if >= 0.75 ? "ambar" : "verde");
    if (a.desacoplamiento_pct != null) chips += chipEstado("Desac. " + a.desacoplamiento_pct + "%",
      a.desacoplamiento_pct <= 5 ? "verde" : a.desacoplamiento_pct <= 10 ? "ambar" : "rojo");
    if (a.variabilidad != null) chips += chipEstado("VI " + a.variabilidad, a.variabilidad <= 1.05 ? "verde" : a.variabilidad <= 1.15 ? "ambar" : "rojo");
    var zonas = a.zonas_pct ? '<div class="stacked">' + a.zonas_pct.map(function(pct, i){
      return '<i style="width:' + pct + '%;background:' + ["#4ea8de", "#8ed081", "#ffd166", "#f6b81e", "#eb5757", "#b388ff"][i] + '"></i>';
    }).join("") + '</div><div class="muted">' + a.zonas_pct.map(function(pct, i){ return "Z" + (i + 1) + " " + pct + "%"; }).join(" · ") + "</div>" : "";
    return '<details class="actividad"><summary>' +
      fila(a.fecha.slice(8) + "/" + a.fecha.slice(5, 7) + " · " + a.nombre, a.tss + " TSS") +
      '<div class="muted">' + Math.floor(a.minutos / 60) + " h " + (a.minutos % 60) + " min" +
      (a.km ? " · " + a.km + " km" : "") + (a.desnivel_m ? " · " + a.desnivel_m + " m+" : "") +
      (a.velocidad_kmh ? " · " + a.velocidad_kmh + " km/h" : "") + "</div>" +
      '<div style="margin:.35rem 0">' + chips + '</div></summary>' +
      fila("Potencia media", a.potencia_media ? a.potencia_media + " W" : "–") +
      fila("NP", a.np ? a.np + " W" : "–") +
      fila("Potencia máxima", a.potencia_max ? a.potencia_max + " W" : "–") +
      fila("FC media / máxima", (a.fc_media || "–") + " / " + (a.fc_max || "–") + " ppm") +
      fila("Cadencia", a.cadencia ? a.cadencia + " rpm" : "–") +
      fila("Trabajo", a.trabajo_kj ? a.trabajo_kj + " kJ" : "–") +
      fila("Calorías", a.calorias ? a.calorias + " kcal" : "–") +
      fila("Eficiencia", a.eficiencia != null ? a.eficiencia : "–") +
      fila("Temperatura", a.temperatura != null ? a.temperatura + " °C" : "–") +
      zonas +
      '<button class="secondary" data-detalle="' + a.id + '">Analizar salida: potencia, pulso y perfil</button>' +
      "</details>";
  }).join("");
}


// --- Pantallas dentro de cada módulo ---
function showSub(module, sub){
  var section = $("mod-" + module);
  if (!section) return;
  section.querySelectorAll(".panel").forEach(function(pn){ pn.classList.toggle("active", pn.id === "panel-" + module + "-" + sub); });
  section.querySelectorAll(".subnav button").forEach(function(b){ b.classList.toggle("active", b.getAttribute("data-sub") === module + ":" + sub); });
  window.scrollTo(0, 0);
}
document.querySelectorAll(".subnav button").forEach(function(b){
  b.onclick = function(){
    var parts = b.getAttribute("data-sub").split(":");
    showSub(parts[0], parts[1]);
  };
});

// --- Carrera ---
async function cargarCarrera(){
  var res = await fetch("/api/carrera");
  if (!res.ok) return;
  var d = await res.json();
  $("raceCountdown").textContent = d.dias_restantes + " días";
  (function(){
    var salida = (d.salida || "22:00").split(":");
    var base = Number(salida[0]) * 60 + Number(salida[1] || 0);
    var filas = [];
    for (var km = 25; km < d.distancia_km; km += 25) {
      var min = base + (d.objetivo_horas * 60) * (km / d.distancia_km);
      var hh = Math.floor(min / 60) % 24, mm = Math.round(min % 60);
      filas.push(fila("Km " + km, String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0")));
    }
    var fin = base + d.objetivo_horas * 60;
    filas.push(fila("Meta · " + d.distancia_km + " km",
      String(Math.floor(fin / 60) % 24).padStart(2, "0") + ":" + String(Math.round(fin % 60)).padStart(2, "0")));
    $("raceSplits").innerHTML = filas.join("");
  })();
  pintarPlan(d);
  window.__raceDist = d.distancia_km;
  $("queTeFalta").innerHTML =
    fila("Distancia objetivo", d.distancia_km + " km · " + d.desnivel_m + " m+") +
    fila("Tiempo objetivo", d.objetivo_horas + " h") +
    '<p class="muted">CTL, salida más larga y cadencia se comparan en Datos y en tus 4 focos. Cuando subas el GPX oficial, aquí verás puertos y tramos.</p>';
  $("headerDays").textContent = d.dias_restantes + " días";
  $("raceKpis").innerHTML =
    '<div class="kpi"><b>' + d.distancia_km + ' km</b><span>Distancia</span></div>' +
    '<div class="kpi"><b>' + d.desnivel_m + ' m+</b><span>Desnivel</span></div>' +
    '<div class="kpi"><b>' + d.velocidad_objetivo_kmh + ' km/h</b><span>Media objetivo</span></div>';
  $("raceResumen").innerHTML =
    fila("Fecha y salida", d.fecha + " · " + d.salida) +
    fila("Objetivo", d.objetivo_horas + " h") +
    fila("Potencia objetivo", d.potencia_objetivo_w[0] + "-" + d.potencia_objetivo_w[1] + " W") +
    '<div class="muted">60-72 % de tu FTP vigente (' + d.ftp_usado_w + ' W). Si el FTP cambia, esto se recalcula solo.</div>' +
    fila("Combustible", d.hidratos_g_h + " g/h · " + d.liquido_l_h + " l/h");
  $("raceNota").textContent = d.nota;
  $("raceDate").value = d.fecha;
  $("raceDist").value = d.distancia_km;
  $("raceElev").value = d.desnivel_m;
  $("raceHours").value = d.objetivo_horas;
  $("fuelCarbs").value = d.hidratos_g_h;
  $("fuelFluid").value = d.liquido_l_h;
  $("fuelSodium").value = d.sodio_mg_l;
  $("fuelCaffeine").value = d.cafeina_mg;

  if (d.ruta && d.ruta.puntos && d.ruta.puntos.length) {
    lineChart($("chartRuta"), [{ name: "Altitud m", color: "#ffb454",
      values: d.ruta.puntos.map(function(pt){ return pt[1]; }) }], "Perfil de la ruta");
    $("rutaTexto").innerHTML = fila("GPX guardado", d.ruta.distancia_km + " km · " + d.ruta.desnivel_m + " m+") +
      '<div class="muted">' + d.ruta.fuente + " · " + new Date(d.ruta.subido_en).toLocaleDateString("es-ES") + "</div>";
  } else {
    $("rutaTexto").innerHTML = '<p class="muted">Sin GPX guardado todavía. Sube el track y el perfil, la distancia y el desnivel se calculan de verdad, sin saltos imposibles.</p>';
  }

  $("raceEscenarios").innerHTML = d.escenarios.map(function(e){
    return fila(e.nombre, e.horas + " h · " + e.velocidad_kmh + " km/h") +
      '<div class="muted">' + e.hidratos_total_g + " g hidratos · " + e.liquido_total_l + " l · " +
      e.sodio_total_mg + " mg sodio · " + e.bidones_750 + " bidones de 750 ml en total</div>";
  }).join("");

  var obj = d.escenarios[0];
  $("raceFuel").innerHTML =
    fila("Hidratos", d.hidratos_g_h + " g/h · " + obj.hidratos_total_g + " g en total") +
    fila("Líquido", d.liquido_l_h + " l/h · " + obj.liquido_total_l + " l en total") +
    fila("Sodio", d.sodio_mg_l + " mg/l · " + obj.sodio_total_mg + " mg en total") +
    fila("Bidones de 750 ml", obj.bidones_750 + " en total, a rellenar en ruta") +
    fila("Cafeína", d.cafeina_mg + " mg en total") +
    '<p class="muted">El plan se practica en las largas y se ajusta con la tolerancia registrada abajo, no con valores precargados.</p>';

  $("toleranciaLista").innerHTML = d.tolerancia.length
    ? d.tolerancia.map(function(x){
        return fila(x.fecha + " · " + x.product, (x.score == null ? "sin nota" : x.score + "/5")) +
          '<div class="muted">' + [x.dose, x.symptoms].filter(Boolean).join(" · ") + "</div>";
      }).join("")
    : '<p class="muted">Nada practicado todavía.</p>';

  var cats = {};
  d.material.forEach(function(m){ (cats[m.category] = cats[m.category] || []).push(m); });
  $("materialLista").innerHTML = Object.keys(cats).map(function(cat){
    return '<p class="muted" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">' + cat + "</p>" +
      cats[cat].map(function(m){
        return '<label class="row" style="color:#f2f5f7"><span>' + m.item + '</span>' +
          '<input type="checkbox" style="width:auto" data-material="' + m.id + '"' + (m.done ? " checked" : "") + "></label>";
      }).join("");
  }).join("");
  document.querySelectorAll("[data-material]").forEach(function(cb){
    cb.onchange = async function(){
      await postJson("/api/carrera/material", { id: Number(cb.getAttribute("data-material")), done: cb.checked });
    };
  });
}

$("raceSave").onclick = async function(){
  await postJson("/api/carrera/ajustes", { race_date: $("raceDate").value,
    race_distance_km: Number($("raceDist").value), race_elevation_m: Number($("raceElev").value),
    race_target_hours: Number($("raceHours").value) });
  cargarCarrera();
};
$("fuelSave").onclick = async function(){
  await postJson("/api/carrera/ajustes", { race_carbs_g_h: Number($("fuelCarbs").value),
    race_fluid_l_h: Number($("fuelFluid").value), race_sodium_mg_l: Number($("fuelSodium").value),
    race_caffeine_mg: Number($("fuelCaffeine").value) });
  cargarCarrera();
};
$("tolAdd").onclick = async function(){
  var r = await postJson("/api/carrera/tolerancia", { product: $("tolProduct").value,
    dose: $("tolDose").value, score: $("tolScore").value, symptoms: $("tolSymptoms").value });
  if (r.ok) { $("tolProduct").value = ""; cargarCarrera(); }
};
$("matAdd").onclick = async function(){
  if (!$("matItem").value.trim()) return;
  await postJson("/api/carrera/material", { add: true, item: $("matItem").value.trim(), category: $("matCat").value.trim() || "Extra" });
  $("matItem").value = "";
  cargarCarrera();
};
$("gpxFile").onchange = async function(){
  var file = $("gpxFile").files[0];
  if (!file) return;
  $("gpxMsg").textContent = "Leyendo GPX…";
  var text = await file.text();
  var pts = [];
  var re = /<trkpt[^>]*lat="([\\d.-]+)"[^>]*lon="([\\d.-]+)"[^>]*>([\\s\\S]*?)<\\/trkpt>/g;
  var m;
  while ((m = re.exec(text)) !== null) {
    var ele = /<ele>([\\d.-]+)<\\/ele>/.exec(m[3]);
    pts.push([Number(m[1]), Number(m[2]), ele ? Number(ele[1]) : 0]);
  }
  if (pts.length < 10) { $("gpxMsg").textContent = "No se encontraron puntos en el GPX."; return; }
  var dist = 0, elev = 0;
  var rad = Math.PI / 180;
  for (var i = 1; i < pts.length; i++) {
    var dLat = (pts[i][0] - pts[i-1][0]) * rad, dLon = (pts[i][1] - pts[i-1][1]) * rad;
    var a = Math.sin(dLat/2) * Math.sin(dLat/2) +
      Math.cos(pts[i-1][0] * rad) * Math.cos(pts[i][0] * rad) * Math.sin(dLon/2) * Math.sin(dLon/2);
    dist += 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    var dEle = pts[i][2] - pts[i-1][2];
    if (dEle > 0) elev += dEle;
  }
  var step = Math.max(1, Math.floor(pts.length / 300));
  var sampled = [];
  var acc = 0;
  for (var j = 0; j < pts.length; j += step) sampled.push([Math.round(j / pts.length * dist * 10) / 10, Math.round(pts[j][2])]);
  var r = await postJson("/api/carrera/ruta", {
    distance_km: Math.round(dist * 10) / 10, elevation_m: Math.round(elev), points: sampled });
  $("gpxMsg").textContent = r.ok
    ? "Ruta guardada: " + (Math.round(dist * 10) / 10) + " km, " + Math.round(elev) + " m+."
    : "No se pudo guardar la ruta.";
  if (r.ok) cargarCarrera();
};



function pintarActividades(filtro){
  var d = window.__actividades;
  if (!d) return;
  var html = "";
  if (filtro !== "otras") {
    html += d.recientes.map(function(a){
      return fila(a.fecha.slice(8) + "/" + a.fecha.slice(5, 7) + " · " + a.nombre, a.tss + " TSS") +
        '<div class="muted">Bici · ' + a.minutos + " min" + (a.km ? " · " + a.km + " km" : "") +
        (a.np ? " · NP " + a.np + " W" : "") + (a.fc_media ? " · FC " + a.fc_media : "") + "</div>";
    }).join("");
  }
  if (filtro !== "bici" && d.otras_actividades) {
    html += d.otras_actividades.map(function(a){
      return fila(a.fecha.slice(8) + "/" + a.fecha.slice(5, 7) + " · " + a.nombre, a.tss + " TSS") +
        '<div class="muted">' + a.tipo + " · " + a.minutos + " min</div>";
    }).join("");
  }
  $("datosActividades").innerHTML = html || '<p class="muted">Sin actividades.</p>';
}
function pintarCic(nombre){
  document.querySelectorAll("#cicSeg button").forEach(function(b){
    b.classList.toggle("active", b.getAttribute("data-cic") === nombre);
  });
  document.querySelectorAll("[data-cic-card]").forEach(function(c){
    c.style.display = c.getAttribute("data-cic-card") === nombre ? "" : "none";
  });
}
document.querySelectorAll("#cicSeg button").forEach(function(b){
  b.onclick = function(){ pintarCic(b.getAttribute("data-cic")); };
});
pintarCic("hoy");
document.querySelectorAll("[data-biblio]").forEach(function(b){
  b.onclick = function(){
    var partes = b.getAttribute("data-biblio").split(":");
    $("garminPreset").value = partes[0];
    $("garminMinutes").value = partes[1];
    document.querySelector('[data-sub="entreno:semana"]').click();
    $("garminMsg").textContent = "Sesión preparada. Elige la fecha y pulsa Enviar al Garmin.";
  };
});
document.querySelectorAll("[data-filtro]").forEach(function(b){
  b.onclick = function(){ pintarActividades(b.getAttribute("data-filtro")); };
});


// --- Hoy completo ---
function anillos(el, items){
  var R = 58;
  var circulos = items.map(function(it, i){
    var r = R - i * 13, C = 2 * Math.PI * r;
    var pct = it.objetivo > 0 ? Math.min(1, it.valor / it.objetivo) : 0;
    return '<circle cx="70" cy="70" r="' + r + '" fill="none" stroke="#1a1b1c" stroke-width="9"/>' +
      '<circle cx="70" cy="70" r="' + r + '" fill="none" stroke="' + it.color + '" stroke-width="9" stroke-linecap="round" stroke-dasharray="' +
      (C * pct) + " " + C + '" transform="rotate(-90 70 70)"/>';
  }).join("");
  el.innerHTML = '<svg viewBox="0 0 140 140" style="width:128px;height:128px">' + circulos + "</svg>";
}
document.querySelectorAll("[data-sensacion]").forEach(function(b){
  b.onclick = async function(){
    var s = b.getAttribute("data-sensacion");
    var r = await postJson("/api/subjetivo", { nota: "Sensación: " + s, enfermedad: s === "Enfermo" ? "Sí" : "" });
    $("sensacionMsg").textContent = r.ok ? "Guardado: " + b.getAttribute("data-sensacion") + ". El coach lo tendrá en cuenta." : "No se pudo guardar.";
  };
});
$("diagnostico").innerHTML =
  fila("App", "The Wolf Race propia en Cloudflare") +
  fila("Datos", "D1 tuya, exportación JSON completa") +
  fila("Fuentes", "intervals.icu y Garmin vía intervals.icu") +
  fila("Coach", "Llama 3.3 70B con memoria en tu base de datos");
$("irCoach").onclick = function(){ document.querySelector('[data-sub="hoy:coach"]').click(); };
$("irComida").onclick = function(){ document.querySelector('[data-mod="comida"]').click(); };
(function(){
  var comps = [
    { nombre: "The Wolf Race", fecha: "2027-05-21", km: 300, desnivel: 4000 },
    { nombre: "Vuelta a León BTT", fecha: "2027-10-02", km: 140, desnivel: 2300 },
    { nombre: "Geobike", fecha: "2027-11-14", km: 90, desnivel: 1500 },
  ];
  $("competiciones").innerHTML = comps.map(function(c){
    var dias = Math.ceil((new Date(c.fecha + "T12:00:00") - new Date()) / 86400000);
    return fila(c.nombre + " · " + c.fecha, dias + " días") +
      '<div class="muted">' + c.km + " km · " + c.desnivel + " m+</div>";
  }).join("");
  var recs = [
    ["Dormir para asimilar", "7,5-9 h, cena 2-3 h antes de acostarte y cafeína solo por la mañana."],
    ["Proteína en cada comida", "2 huevos 12 g · leche 8 g · yogur griego 15 g · atún 25 g · pollo 30 g."],
    ["En los rodajes, suave de verdad", "Z2 en tu rango de vatios y pulso contenido; si te pasas, deja de ser base."],
    ["Cadencia alta", "Objetivo 80-85 rpm en los rodajes; bloques de cadencia el martes."],
    ["Larga del sábado", "Con desnivel e hidratos practicados como en carrera, 60-90 g/h."],
  ];
  $("recordatorios").innerHTML = recs.map(function(r){
    return '<details class="actividad"><summary>' + fila(r[0], "▾") + '</summary><p class="muted">' + r[1] + "</p></details>";
  }).join("");
})();


// --- Biblioteca completa ---
(function(){
  var sesiones = [
    ["Rodaje Z2 60","Base",60,"z2"],["Rodaje Z2 75","Base",75,"z2"],["Rodaje Z2 90","Base",90,"z2"],
    ["Rodaje Z2 120","Base",120,"z2"],["Z2 con cadencia","Cadencia",75,"cadencia"],
    ["Cadencia 95 rpm","Cadencia",60,"cadencia"],["Cadencia pirámide","Cadencia",70,"cadencia"],
    ["Tempo 2×15","Tempo",75,"sweetspot"],["Tempo 3×12","Tempo",80,"sweetspot"],
    ["Sweet spot 2×15","Sweet spot",75,"sweetspot"],["Sweet spot 3×12","Sweet spot",85,"sweetspot"],
    ["Sweet spot 2×20","Sweet spot",90,"sweetspot"],["Umbral 2×10","Umbral",70,"sweetspot"],
    ["Umbral 3×8","Umbral",75,"sweetspot"],["VO2 5×3","VO2",65,"sweetspot"],["VO2 6×2","VO2",60,"sweetspot"],
    ["Larga Z2 3 h","Larga",180,"larga"],["Larga Z2 4 h","Larga",240,"larga"],["Larga Z2 5 h","Larga",300,"larga"],
    ["Larga con desnivel","Larga",210,"larga"],["Larga nocturna","Larga",240,"larga"],
    ["Recuperación 45","Recuperación",45,"z2"],["Test FTP 20 min","Umbral",60,"sweetspot"],
    ["Fuerza en bici baja cadencia","Cadencia",70,"cadencia"],["Sprints 8×15 s","VO2",60,"cadencia"],
    ["Over-unders","Umbral",80,"sweetspot"],["Simulación carrera 6 h","Larga",360,"larga"],
    ["Rodaje Z2 con core","Base",90,"z2"],["Tempo progresivo","Tempo",90,"sweetspot"],
    ["Sweet spot + cadencia","Sweet spot",80,"sweetspot"],
  ];
  var cat = "Todas";
  function pintar(){
    var q = ($("biblioBuscar").value || "").toLowerCase();
    $("biblioLista").innerHTML = sesiones
      .filter(function(s){ return (cat === "Todas" || s[1] === cat) && s[0].toLowerCase().indexOf(q) >= 0; })
      .map(function(s){
        var tss = Math.round(s[2] * (s[1] === "Recuperación" ? 0.5 : s[1] === "Base" || s[1] === "Larga" ? 0.75 : 1.0));
        return '<details class="actividad"><summary>' + fila(s[0], s[2] + " min · TSS ~" + tss) +
          '<div class="muted">' + s[1] + '</div></summary>' +
          '<p class="muted">Bloques por %FTP al enviarla. En salidas de más de 90 min, hidratos 60-90 g/h y sodio; en rodajes suaves, agua y comida normal después.</p>' +
          '<button class="secondary" data-biblio="' + s[3] + ":" + s[2] + '">Preparar para Garmin</button></details>';
      }).join("") || '<p class="muted">Sin sesiones con ese filtro.</p>';
    document.querySelectorAll("#biblioLista [data-biblio]").forEach(function(b){
      b.onclick = function(){
        var partes = b.getAttribute("data-biblio").split(":");
        $("garminPreset").value = partes[0];
        $("garminMinutes").value = partes[1];
        document.querySelector('[data-sub="entreno:semana"]').click();
        $("garminMsg").textContent = "Sesión preparada. Elige la fecha y pulsa Enviar al Garmin.";
      };
    });
  }
  $("biblioBuscar").addEventListener("input", pintar);
  document.querySelectorAll("#biblioChips button").forEach(function(b){
    b.onclick = function(){ cat = b.getAttribute("data-cat"); pintar(); };
  });
  pintar();
})();


// --- Datos completo ---
function pintarDatosExtra(d){
  var ind = d.indicadores || {};
  function chip(v, ok, warn){ return v == null ? "–" : v + ' <span class="estado ' + (ok ? "verde" : warn ? "ambar" : "rojo") + '">' + (ok ? "bien" : warn ? "atención" : "alto") + "</span>"; }
  $("indicadores").innerHTML =
    fila("ACWR carga aguda/crónica", chip(ind.acwr, ind.acwr >= 0.8 && ind.acwr <= 1.3, ind.acwr < 0.8 || ind.acwr <= 1.5)) +
    fila("Monotonía", chip(ind.monotonia, ind.monotonia < 1.5, ind.monotonia < 2)) +
    fila("Strain", ind.strain == null ? "–" : ind.strain) +
    fila("TSS últimos 7 días", ind.tss_7d == null ? "–" : ind.tss_7d) +
    '<p class="muted">ACWR sano 0,8-1,3. Monotonía alta con carga alta es la combinación que lesiona.</p>';
  if (d.comparar) {
    var a = d.comparar.actual, b = d.comparar.anterior;
    var filas = [["Sesiones", a.sesiones, b.sesiones], ["Horas", a.horas, b.horas], ["Km", a.km, b.km],
      ["Desnivel m", a.desnivel, b.desnivel], ["TSS", a.tss, b.tss], ["NP medio W", a.np, b.np],
      ["Cadencia rpm", a.cadencia, b.cadencia], ["FC media", a.fc, b.fc]];
    $("comparar").innerHTML = filas.map(function(f){
      var cambio = (f[1] != null && f[2]) ? Math.round((f[1] - f[2]) / f[2] * 100) : null;
      var flecha = cambio == null ? "" : cambio > 2 ? "▲" : cambio < -2 ? "▼" : "=";
      var color = cambio == null ? "#8b8e89" : cambio > 2 ? "#8ed081" : cambio < -2 ? "#f6b81e" : "#8b8e89";
      return fila(f[0], (f[1] == null ? "–" : f[1]) + " vs " + (f[2] == null ? "–" : f[2]) +
        ' <span style="color:' + color + ';font-weight:800">' + flecha + (cambio == null ? "" : " " + cambio + "%") + "</span>");
    }).join("");
  }
  if (d.reparto && d.reparto.length) {
    var colores = ["#eb5757", "#d8c49a", "#8ed081", "#4ea8de", "#b388ff", "#f2994a"];
    donut($("chartReparto"), d.reparto.map(function(r, i){
      return { name: r.tipo, value: r.tss, color: colores[i % colores.length] };
    }), "TSS");
    $("reparto").innerHTML = d.reparto.map(function(r){
      return fila(r.tipo, r.sesiones + " ses · " + Math.floor(r.minutos / 60) + " h " + (r.minutos % 60) + " min · TSS " + r.tss);
    }).join("");
  }
  var horasSem = d.horas_4_semanas ? d.horas_4_semanas.reduce(function(s, w){ return s + w.horas; }, 0) / 4 : 0;
  function foco(nombre, texto, pct, color){
    return '<div style="border-left:3px solid ' + color + ';padding-left:.8rem;margin:.8rem 0">' +
      "<strong>" + nombre + '</strong><div class="muted">' + texto + '</div>' +
      '<div class="macrobar"><i style="width:' + Math.min(100, pct) + '%;background:' + color + '"></i></div></div>';
  }
  $("focos").innerHTML =
    foco("1 · Volumen", horasSem.toFixed(1) + " h/sem de bici, objetivo 8-10 h", horasSem / 9 * 100, horasSem >= 8 ? "#8ed081" : "#f6b81e") +
    foco("2 · Intensidad", d.intensidad ? d.intensidad.z1_z2_pct + "% en Z1-Z2, objetivo 80%" : "Sin datos de zonas esta semana",
      d.intensidad ? d.intensidad.z1_z2_pct : 0, d.intensidad && d.intensidad.z1_z2_pct >= 75 ? "#8ed081" : "#eb5757") +
    foco("3 · Cadencia", d.cadencia_media ? d.cadencia_media + " rpm de media, objetivo 80-85" : "Sin cadencia registrada",
      d.cadencia_media ? d.cadencia_media / 82 * 100 : 0, d.cadencia_media >= 80 ? "#8ed081" : "#eb5757") +
    foco("4 · Recuperación", "Mira el anillo de Hoy: VFC, pulso y sueño contra tu normal de 28 días", 70, "#4ea8de");
}


// --- Movilidad, discos, fases y simulador ---
(function(){
  $("fuelLarga").innerHTML =
    fila("Larga 3 h", "180-240 g · 2 sobres Maurten + 1 gel + 1 barrita") +
    fila("Larga 4 h", "240-320 g · 2 sobres Maurten + 2 geles + 1 barrita") +
    fila("Larga 5-6 h", "320-450 g · 3 sobres Maurten + 2 geles + 2 barritas") +
    fila("Cafeína", "solo en la segunda mitad y si la has practicado");
  var ejercicios = ["Cadera 90/90 · 2 min", "Gato-vaca · 1 min", "Rotación torácica · 2 min",
    "Tobillo contra pared · 2 min", "Isquios con banda · 2 min", "Respiración 4-6 · 3 min"];
  $("movilidadLista").innerHTML = ejercicios.map(function(e){
    return '<label class="row"><span>' + e + '</span><input type="checkbox" style="width:auto"></label>';
  }).join("");
  $("movilidadHecha").onclick = async function(){
    await fetch("/api/habito", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ habit: "Movilidad 10 minutos", done: true }) });
    $("movilidadMsg").textContent = "Movilidad registrada en tus hábitos de hoy.";
    cargarDiario();
  };
  function discos(){
    var objetivo = Number($("discosObjetivo").value) || 0;
    var barra = Number($("discosBarra").value) || 20;
    var porLado = (objetivo - barra) / 2;
    var discosDisp = [25, 20, 15, 10, 5, 2.5, 1.25];
    var resto = porLado, lista = [];
    discosDisp.forEach(function(d){ while (resto >= d - 0.001) { lista.push(d); resto -= d; } });
    $("discosResultado").innerHTML = porLado < 0
      ? '<p class="warn">El objetivo es menor que la barra.</p>'
      : fila("Por lado", lista.length ? lista.join(" + ") + " kg" : "solo barra") +
        (resto > 0.01 ? '<p class="muted">Faltan ' + resto.toFixed(2) + " kg por lado con discos estándar.</p>" : "");
  }
  $("discosObjetivo").addEventListener("input", discos);
  $("discosBarra").addEventListener("change", discos);
  discos();
  var fases = {
    "Base 1": "Base aeróbica y cadencia. Rodajes Z2, larga progresiva y fuerza A/B.",
    "Base 2": "Más volumen y primer sweet spot. La larga crece y se practica comer en bici.",
    "Construcción": "Tempo y umbral con cabeza. Sube el CTL sin romper la recuperación.",
    "Específico": "Largas de 7-9 h, salida nocturna y simulación de avituallamiento como en carrera.",
    "Afinar": "Baja el volumen, mantén la intensidad. Llegar fresco vale más que un entreno más.",
    "Carrera": "Semana de la prueba: dormir, hidratos, material revisado y salida tranquila.",
  };
  document.querySelectorAll("#fasesCarrera button").forEach(function(b){
    b.onclick = function(){ $("faseTexto").textContent = fases[b.getAttribute("data-fase")]; };
  });
  $("faseTexto").textContent = fases["Base 1"];
  function simulador(){
    var vel = Number($("simVel").value), paradas = Number($("simParadas").value);
    $("simVelVal").textContent = vel + " km/h";
    $("simParadasVal").textContent = paradas + " min";
    var distancia = window.__raceDist || 310.7;
    var salidaMin = 22 * 60;
    var totalMin = distancia / vel * 60 + paradas;
    var meta = salidaMin + totalMin;
    var amanecer = 7 * 60 + 30; // aproximado en mayo, editable con datos oficiales
    var kmAmanecer = Math.max(0, (amanecer + 24 * 60 - salidaMin - paradas / 2) / 60 * vel);
    function hora(min){ return String(Math.floor(min / 60) % 24).padStart(2, "0") + ":" + String(Math.round(min % 60)).padStart(2, "0"); }
    $("simNoche").innerHTML =
      fila("Tiempo total estimado", Math.floor(totalMin / 60) + " h " + Math.round(totalMin % 60) + " min") +
      fila("Hora de meta", hora(meta)) +
      fila("Km al amanecer aprox.", Math.min(Math.round(kmAmanecer), Math.round(distancia)) + " km") +
      fila("Horas de frontal", Math.min(9.5, totalMin / 60).toFixed(1) + " h con luz de sobra en la mochila");
  }
  $("simVel").addEventListener("input", simulador);
  $("simParadas").addEventListener("input", simulador);
  simulador();
})();


// --- Alimentación W300 (PDF de compra y uso) ---
(function(){
  var plan = [
    ["22:00-23:00","250 ml Maurten + 1 barrita",75],["23:00-00:00","250 ml Maurten + 1 gel limón",90],
    ["00:00-01:00","1 gel limón + 375 ml Hydrazero",50],["01:00-02:00","250 ml Maurten + 1 barrita",75],
    ["02:00-03:00","250 ml Maurten + media barrita",58],["03:00-04:00","1 gel limón + 375 ml Hydrazero",50],
    ["04:00-05:00","1 gel cafeína + 375 ml Hydrazero",50],["05:00-06:00","250 ml Maurten + 1 barrita",75],
    ["06:00-07:00","250 ml Maurten + 1 gel limón",90],["07:00-08:00","1 gel limón + 375 ml Hydrazero",50],
    ["08:00-09:00","250 ml Maurten + 1 barrita",75],["09:00-10:00","250 ml Maurten + media barrita",58],
    ["10:00-11:00","1 gel cafeína + 375 ml Hydrazero",50],["11:00-12:00","1 gel limón + 375 ml Hydrazero",50],
    ["12:00-13:00","250 ml Maurten + 1 barrita",75],["13:00-14:00","250 ml Maurten + 1 gel limón",90],
    ["14:00-15:00","1 gel limón + 375 ml Hydrazero",50],["15:00-16:00","250 ml Maurten + 1 barrita",75],
    ["16:00-17:00","250 ml Maurten + 1 gel cafeína",90],["17:00-18:00","1 gel limón + 375 ml Hydrazero",50],
  ];
  $("planAlimentacion").innerHTML = plan.map(function(h){
    var cafeina = h[1].indexOf("cafeína") >= 0;
    return fila(h[0] + " · " + h[1], h[2] + " g" + (cafeina ? ' <span class="estado ambar">160 mg cafeína</span>' : ""));
  }).join("");
  var compra = [
    ["Maurten Drink Mix 320", "14 sobres", "6 + 1 reserva", "7-8 para entrenos"],
    ["Barritas 226ERS Endurance Fuel", "24", "7", "17 para entrenos"],
    ["Geles 226ERS limón", "12", "9 + 1 reserva", "2-3 para entrenos"],
    ["Geles 226ERS lima cafeína", "6", "3", "3"],
    ["Hydrazero limón", "20 sobres", "8", "12 para entrenos"],
    ["Cápsulas de sales", "100", "según necesidad", "casi todo el bote"],
  ];
  $("compraAlimentacion").innerHTML = compra.map(function(c){
    return fila(c[0], c[1]) + '<div class="muted">En carrera: ' + c[2] + " · Sobra: " + c[3] + "</div>";
  }).join("");
})();


// --- Detalle de actividad ---
document.addEventListener("click", async function(e){
  var b = e.target.closest("[data-detalle]");
  if (!b) return;
  var caja = $("actividadDetalle");
  caja.innerHTML = '<p class="muted">Cargando el recorrido y todos los datos…</p>';
  caja.scrollIntoView({ behavior: "smooth" });
  var res = await fetch("/api/entreno/actividad/" + encodeURIComponent(b.getAttribute("data-detalle")));
  var d = await res.json().catch(function(){ return {}; });
  if (!res.ok) { caja.innerHTML = '<p class="warn">' + (d.error || "No se pudo cargar el detalle.") + "</p>"; return; }
  var du = d.durabilidad || {};
  var lectura = "";
  if (du.pct != null) {
    lectura = '<p><strong>Para la W300:</strong> en la última hora mantuviste el ' + du.pct +
      "% de la potencia de la primera (" + du.primera_hora_w + " W → " + du.ultima_hora_w + " W, pulso " +
      (du.fc_delta >= 0 ? "+" : "") + du.fc_delta + " ppm). " +
      (du.pct >= 95 ? "Muy buena durabilidad: es lo que necesitas para 300 km." :
       du.pct >= 85 ? "Durabilidad aceptable; la larga semanal la seguirá subiendo." :
       "La potencia cayó al final: más Z2 larga y comer antes en ruta.") + "</p>";
  }
  if (d.desacoplamiento_pct != null) {
    lectura += '<p><strong>Desacople:</strong> ' + d.desacoplamiento_pct + "%. " +
      (d.desacoplamiento_pct <= 5 ? "Aeróbicamente sólido." :
       "El pulso sube con la misma potencia; más Z2 larga y come antes.") + "</p>";
  }
  var zonasW = d.zonas_potencia.map(function(z){
    var seg = z.segundos;
    var tiempo = Math.floor(seg / 3600) + ":" + String(Math.floor(seg % 3600 / 60)).padStart(2, "0") + ":" + String(seg % 60).padStart(2, "0");
    return fila(z.zona + " · " + z.desde_w + (z.hasta_w ? "–" + z.hasta_w : "+") + " W", tiempo + " · " + z.pct + "%") +
      '<div class="macrobar"><i style="width:' + z.pct + '%;background:' +
      ["#4ea8de", "#8ed081", "#ffd166", "#f6b81e", "#f2994a", "#eb5757", "#b388ff"][Number(z.zona.slice(1)) - 1] + '"></i></div>';
  }).join("");
  var z12 = d.zonas_potencia.slice(0, 2).reduce(function(s, z){ return s + z.pct; }, 0);
  caja.innerHTML =
    '<div class="muted" style="margin-top:1rem">Lectura de la actividad</div>' + lectura +
    '<div class="muted">Elevación · toca el perfil</div><div class="chart" id="detPerfil"></div>' +
    '<p class="muted" id="detPunto">Ascenso ' + d.ascenso_m + " m · Descenso " + d.descenso_m +
    " m · Punto más alto " + d.alt_max + " m · más bajo " + d.alt_min + " m</p>" +
    '<div class="muted">Pulso · km en cada tramo</div>' +
    d.zonas_pulso_km.map(function(z){
      return fila(z.zona, z.km + " km · " + z.pct + "%") +
        '<div class="macrobar"><i style="width:' + z.pct + '%;background:#eb5757"></i></div>';
    }).join("") +
    '<div class="muted" style="margin-top:1rem">Potencia (W) · FTP ' + d.ftp_w + ' W</div><div class="chart" id="detPotencia"></div>' +
    '<div class="muted">Pulso (ppm) · umbral 168</div><div class="chart" id="detPulso"></div>' +
    '<div class="muted">Cadencia (rpm) · objetivo 80-85</div><div class="chart" id="detCadencia"></div>' +
    '<div class="muted" style="margin-top:1rem">Tiempo en zonas de potencia · FTP ' + d.ftp_w + " W</div>" + zonasW +
    '<p class="muted">' + z12 + "% en Z1-Z2. " +
    (z12 >= 80 ? "Polarizado como toca en base." : "Mucho tiempo por encima de Z2: en rodajes y larga, rueda más suave. Objetivo semanal 80% en Z1-Z2.") + "</p>" +
    '<div class="muted" style="margin-top:1rem">Mejores potencias</div>' +
    d.mejores.map(function(m){
      var etiqueta = m.segundos < 60 ? m.segundos + " s" : (m.segundos / 60) + " min";
      return fila(etiqueta, m.vatios ? m.vatios + " W" : "–");
    }).join("") +
    '<div class="muted" style="margin-top:1rem">Cadencia</div>' +
    d.cadencia_distribucion.map(function(c){
      return fila(c.banda + " rpm", c.pct + "%") +
        '<div class="macrobar"><i style="width:' + c.pct + '%;background:#35c4b5"></i></div>';
    }).join("") +
    '<p class="muted">Cadencia baja en 300 km cansa mucho las piernas. Usa piñones más grandes y busca 80-85 rpm, sobre todo subiendo.</p>' +
    '<div class="muted" style="margin-top:1rem">Resistencia y combustible</div>' +
    fila("Desacople pulso/potencia", d.desacoplamiento_pct != null ? d.desacoplamiento_pct + "%" : "–") +
    fila("Eficiencia (EF)", d.eficiencia != null ? d.eficiencia : "–") +
    fila("Trabajo", d.trabajo_kj + " kJ") +
    fila("Hidratos gastados aprox.", d.hidratos_g + " g") +
    '<p class="muted">Para no vaciarte, come 75-90 g/h en salidas así con tus productos W300; 90 g/h hay que entrenarlo.</p>' +
    '<div class="muted" style="margin-top:1rem">Tramos de 10 km</div><div id="detParciales"></div>' +
    '<p class="muted">En rojo, tramos por encima del 85% del FTP: en carrera, evítalos.</p>';
  lineChart($("detPerfil"), [{ name: "Altitud m", color: "#d8c49a", values: d.altitud }], "Perfil");
  lineChart($("detPotencia"), [{ name: "Potencia W", color: "#f6b81e", values: d.potencia }], "Potencia");
  lineChart($("detPulso"), [{ name: "Pulso ppm", color: "#eb5757", values: d.pulso }], "Pulso");
  lineChart($("detCadencia"), [{ name: "Cadencia rpm", color: "#35c4b5", values: d.cadencia }], "Cadencia");
  $("detParciales").innerHTML = d.parciales && d.parciales.length
    ? d.parciales.map(function(p){
        var duro = p.potencia && p.potencia > d.ftp_w * 0.85;
        return '<div class="row"><span>' + p.km + " km" + (p.desnivel_m ? " · " + p.desnivel_m + " m+" : "") +
          (p.pendiente_pct != null ? " · " + p.pendiente_pct + "%" : "") + "</span>" +
          '<strong style="color:' + (duro ? "#eb5757" : "inherit") + '">' +
          (p.potencia ? p.potencia + " W" : "–") + (p.fc ? " · FC " + p.fc : "") + "</strong></div>";
      }).join("")
    : '<p class="muted">Sin parciales: la salida no llega a 10 km o falta distancia en la fuente.</p>';
});

// --- Alimentación W300 (PDF de compra y uso) ---
(function(){
  var plan = [
    ["22:00-23:00","250 ml Maurten + 1 barrita",75],["23:00-00:00","250 ml Maurten + 1 gel limón",90],
    ["00:00-01:00","1 gel limón + 375 ml Hydrazero",50],["01:00-02:00","250 ml Maurten + 1 barrita",75],
    ["02:00-03:00","250 ml Maurten + media barrita",58],["03:00-04:00","1 gel limón + 375 ml Hydrazero",50],
    ["04:00-05:00","1 gel cafeína + 375 ml Hydrazero",50],["05:00-06:00","250 ml Maurten + 1 barrita",75],
    ["06:00-07:00","250 ml Maurten + 1 gel limón",90],["07:00-08:00","1 gel limón + 375 ml Hydrazero",50],
    ["08:00-09:00","250 ml Maurten + 1 barrita",75],["09:00-10:00","250 ml Maurten + media barrita",58],
    ["10:00-11:00","1 gel cafeína + 375 ml Hydrazero",50],["11:00-12:00","1 gel limón + 375 ml Hydrazero",50],
    ["12:00-13:00","250 ml Maurten + 1 barrita",75],["13:00-14:00","250 ml Maurten + 1 gel limón",90],
    ["14:00-15:00","1 gel limón + 375 ml Hydrazero",50],["15:00-16:00","250 ml Maurten + 1 barrita",75],
    ["16:00-17:00","250 ml Maurten + 1 gel cafeína",90],["17:00-18:00","1 gel limón + 375 ml Hydrazero",50],
  ];
  $("planAlimentacion").innerHTML = plan.map(function(h){
    var cafeina = h[1].indexOf("cafeína") >= 0;
    return fila(h[0] + " · " + h[1], h[2] + " g" + (cafeina ? ' <span class="estado ambar">160 mg cafeína</span>' : ""));
  }).join("");
  var compra = [
    ["Maurten Drink Mix 320", "14 sobres", "6 + 1 reserva", "7-8 para entrenos"],
    ["Barritas 226ERS Endurance Fuel", "24", "7", "17 para entrenos"],
    ["Geles 226ERS limón", "12", "9 + 1 reserva", "2-3 para entrenos"],
    ["Geles 226ERS lima cafeína", "6", "3", "3"],
    ["Hydrazero limón", "20 sobres", "8", "12 para entrenos"],
    ["Cápsulas de sales", "100", "según necesidad", "casi todo el bote"],
  ];
  $("compraAlimentacion").innerHTML = compra.map(function(c){
    return fila(c[0], c[1]) + '<div class="muted">En carrera: ' + c[2] + " · Sobra: " + c[3] + "</div>";
  }).join("");
})();


// --- Detalle de actividad ---
document.addEventListener("click", async function(e){
  var b = e.target.closest("[data-detalle]");
  if (!b) return;
  var caja = $("actividadDetalle");
  caja.innerHTML = '<p class="muted">Cargando potencia, pulso, cadencia y perfil…</p>';
  caja.scrollIntoView({ behavior: "smooth" });
  var res = await fetch("/api/entreno/actividad/" + encodeURIComponent(b.getAttribute("data-detalle")));
  var d = await res.json().catch(function(){ return {}; });
  if (!res.ok) { caja.innerHTML = '<p class="warn">' + (d.error || "No se pudo cargar el detalle.") + "</p>"; return; }
  caja.innerHTML =
    '<div class="muted" style="margin-top:1rem">Potencia</div><div class="chart" id="detPotencia"></div>' +
    '<div class="muted">Pulso y cadencia</div><div class="chart" id="detPulso"></div>' +
    '<div class="muted">Perfil de altitud</div><div class="chart" id="detPerfil"></div>' +
    '<div class="muted">Parciales cada 10 km</div><div id="detParciales"></div>';
  lineChart($("detPotencia"), [{ name: "Potencia W", color: "#f6b81e", values: d.potencia }], "Potencia");
  lineChart($("detPulso"), [
    { name: "Pulso ppm", color: "#eb5757", values: d.pulso },
    { name: "Cadencia rpm", color: "#35c4b5", values: d.cadencia },
  ], "Pulso y cadencia");
  lineChart($("detPerfil"), [{ name: "Altitud m", color: "#d8c49a", values: d.altitud }], "Perfil");
  $("detParciales").innerHTML = d.parciales && d.parciales.length
    ? d.parciales.map(function(p){
        return fila("Km " + p.km, (p.minutos != null ? p.minutos + " min" : "–") +
          (p.potencia ? " · " + p.potencia + " W" : "") + (p.fc ? " · FC " + p.fc : ""));
      }).join("")
    : '<p class="muted">Sin parciales: la salida no llega a 10 km o falta distancia en la fuente.</p>';
});

// --- Coach ---
async function preguntarCoach(texto){
  if (!texto.trim()) return;
  var chat = $("coachChat");
  chat.innerHTML += '<div class="msg me"></div>';
  chat.lastElementChild.textContent = texto;
  chat.innerHTML += '<div class="msg coach">Pensando con tus datos…</div>';
  var thinking = chat.lastElementChild;
  var r = await postJson("/api/coach", { message: texto });
  thinking.textContent = r.ok ? r.data.respuesta : (r.data.error || "No pude responder.");
  $("coachSource").textContent = r.ok ? r.data.fuente : "";
  thinking.scrollIntoView({ behavior: "smooth", block: "end" });
}
fetch("/api/coach/historial").then(function(r){ return r.json(); }).then(function(d){
  $("coachMemoria").innerHTML = d.mensajes && d.mensajes.length
    ? fila("Mensajes guardados", d.mensajes.length) + fila("Último tema", d.mensajes[d.mensajes.length - 1].content.slice(0, 90) + "…")
    : '<p class="muted">Todavía sin conversación guardada.</p>';
}).catch(function(){});
fetch("/api/coach/historial").then(function(r){ return r.json(); }).then(function(d){
  if (d.mensajes && d.mensajes.length) {
    $("coachChat").innerHTML = d.mensajes.map(function(m){
      return '<div class="msg ' + (m.role === "user" ? "me" : "coach") + '">' + m.content.replace(/</g, "&lt;") + "</div>";
    }).join("");
  }
}).catch(function(){});
$("coachSend").onclick = function(){
  var v = $("coachInput").value;
  $("coachInput").value = "";
  preguntarCoach(v);
};
$("coachInput").addEventListener("keydown", function(e){ if (e.key === "Enter") $("coachSend").click(); });
document.querySelectorAll("[data-coach]").forEach(function(b){
  b.onclick = function(){ preguntarCoach(b.getAttribute("data-coach")); };
});

// --- Comida por foto ---
var photoBase64 = null;
$("foodPhoto").onchange = function(){
  var file = $("foodPhoto").files[0];
  if (!file) return;
  var img = new Image();
  img.onload = function(){
    var canvas = document.createElement("canvas");
    var scale = Math.min(1, 900 / Math.max(img.width, img.height));
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    var dataUrl = canvas.toDataURL("image/jpeg", 0.82);
    photoBase64 = dataUrl.split(",")[1];
    var preview = $("foodPhotoPreview");
    preview.src = dataUrl;
    preview.style.display = "block";
    $("photoResult").innerHTML = '<p class="muted">Foto lista. Pulsa Analizar.</p>';
  };
  img.src = URL.createObjectURL(file);
};
$("photoAnalyze").onclick = async function(){
  if (!photoBase64) { $("photoResult").innerHTML = '<p class="warn">Elige o haz una foto primero.</p>'; return; }
  $("photoResult").innerHTML = '<p class="muted">Analizando la foto…</p>';
  var r = await postJson("/api/comida/foto", { image: photoBase64 });
  if (!r.ok) { $("photoResult").innerHTML = '<p class="warn">' + (r.data.error || "No se pudo analizar.") + "</p>"; return; }
  var d = r.data;
  $("manualName").value = d.name;
  $("manualKcal").value = d.kcal;
  $("manualProtein").value = d.protein_g || "";
  $("manualCarbs").value = d.carbs_g || "";
  $("manualFat").value = d.fat_g || "";
  $("photoResult").innerHTML =
    fila(d.name, d.kcal + " kcal") +
    '<div class="muted">' + (d.grams ? d.grams + " g estimados · " : "") +
    "hidratos " + (d.carbs_g || 0) + " g · proteína " + (d.protein_g || 0) + " g · grasa " + (d.fat_g || 0) + " g</div>" +
    '<p class="warn">' + d.aviso + '</p>' +
    '<p class="muted">Los valores están en el formulario manual de abajo: ajústalos y pulsa Registrar esta comida.</p>';
};

// --- Enviar al Garmin ---
$("garminSend").onclick = async function(){
  var minutos = Math.max(20, Number($("garminMinutes").value) || 90);
  var preset = $("garminPreset").value;
  var nombre, descripcion;
  if (preset === "z2") {
    nombre = "Rodaje Z2";
    descripcion = "- 10m 55-65%\\n- " + Math.max(10, minutos - 20) + "m 65-75%\\n- 10m 50-60%";
  } else if (preset === "cadencia") {
    nombre = "Cadencia y técnica";
    descripcion = "- 10m 55-65%\\n- 6x 3m 65-75% 100rpm, 2m 55%\\n- " + Math.max(10, minutos - 40) + "m 65-75%\\n- 5m 50-60%";
  } else if (preset === "sweetspot") {
    nombre = "Sweet spot";
    descripcion = "- 12m 55-70%\\n- 3x 12m 88-94%, 5m 55%\\n- 10m 50-60%";
  } else {
    nombre = "Larga Z2 con desnivel";
    descripcion = "- 15m 55-65%\\n- " + Math.max(30, minutos - 30) + "m 65-75%\\n- 15m 55-65%";
  }
  var fecha = $("garminDate").value || undefined;
  var r = await postJson("/api/entreno/enviar", { date: fecha, name: nombre, description: descripcion, type: "Ride" });
  $("garminMsg").textContent = r.ok
    ? "Enviado: " + r.data.name + " el " + r.data.date + ". " + r.data.nota
    : (r.data.error || "No se pudo enviar.");
};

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
