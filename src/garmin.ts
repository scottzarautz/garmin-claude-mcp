// Garmin Connect access for the daily metrics intervals.icu does not receive
// (Body Battery, stress, training status, load focus...).
// Login follows the same flow as the Garmin Connect mobile app (SSO ticket ->
// OAuth1 -> OAuth2). Tokens are cached in KV so the password is only used
// again when the OAuth1 token expires (about a year).

const SSO = "https://sso.garmin.com/sso";
const SSO_EMBED = `${SSO}/embed`;
const API = "https://connectapi.garmin.com";
const UA_APP = "com.garmin.android.apps.connectmobile";
const UA_WEB =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const CONSUMER_URL = "https://thegarth.s3.amazonaws.com/oauth_consumer.json";
const KV_O1 = "garmin:oauth1";
const KV_O2 = "garmin:oauth2";
const KV_PROFILE = "garmin:displayName";

type O1 = { token: string; secret: string; mfa?: string };
type O2 = { access: string; expiresAt: number };

export interface GarminEnv {
  GARMIN_EMAIL?: string;
  GARMIN_PASSWORD?: string;
  OAUTH_KV: KVNamespace;
}

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function hmacSha1(key: string, data: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-1" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function oauth1Header(
  method: string,
  url: string,
  consumer: { key: string; secret: string },
  token?: { token: string; secret: string },
  bodyParams: Record<string, string> = {},
) {
  const u = new URL(url);
  const oauth: Record<string, string> = {
    oauth_consumer_key: consumer.key,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: "1.0",
  };
  if (token) oauth.oauth_token = token.token;
  const all: [string, string][] = [];
  u.searchParams.forEach((v, k) => all.push([k, v]));
  for (const [k, v] of Object.entries(bodyParams)) all.push([k, v]);
  for (const [k, v] of Object.entries(oauth)) all.push([k, v]);
  all.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const paramStr = all.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const base = [method.toUpperCase(), enc(`${u.origin}${u.pathname}`), enc(paramStr)].join("&");
  oauth.oauth_signature = await hmacSha1(`${enc(consumer.secret)}&${enc(token?.secret ?? "")}`, base);
  return "OAuth " + Object.entries(oauth).map(([k, v]) => `${enc(k)}="${enc(v)}"`).join(", ");
}

async function consumer() {
  const r = await fetch(CONSUMER_URL);
  if (!r.ok) throw new Error(`No se pudo obtener la clave de la app de Garmin (${r.status})`);
  const j = (await r.json()) as { consumer_key: string; consumer_secret: string };
  return { key: j.consumer_key, secret: j.consumer_secret };
}

// Minimal cookie jar for the SSO pages
class Jar {
  c = new Map<string, string>();
  take(res: Response) {
    const list = (res.headers as any).getSetCookie?.() ?? [];
    for (const line of list) {
      const [pair] = String(line).split(";");
      const i = pair.indexOf("=");
      if (i > 0) this.c.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
  header() {
    return [...this.c].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function ssoTicket(email: string, password: string) {
  const jar = new Jar();
  const embedParams = new URLSearchParams({ id: "gauth-widget", embedWidget: "true", gauthHost: SSO });
  const signinParams = new URLSearchParams({
    id: "gauth-widget",
    embedWidget: "true",
    gauthHost: SSO_EMBED,
    service: SSO_EMBED,
    source: SSO_EMBED,
    redirectAfterAccountLoginUrl: SSO_EMBED,
    redirectAfterAccountCreationUrl: SSO_EMBED,
  });
  const get = async (url: string, referer?: string) => {
    const r = await fetch(url, {
      headers: { "User-Agent": UA_WEB, Cookie: jar.header(), ...(referer ? { Referer: referer } : {}) },
      redirect: "manual",
    });
    jar.take(r);
    return r;
  };
  await get(`${SSO_EMBED}?${embedParams}`);
  const signinUrl = `${SSO}/signin?${signinParams}`;
  const page = await (await get(signinUrl, `${SSO_EMBED}?${embedParams}`)).text();
  const csrf = page.match(/name="_csrf"\s+value="(.+?)"/)?.[1];
  if (!csrf) throw new Error("Garmin no devolvió la página de inicio de sesión (puede estar bloqueando el servidor).");
  const post = await fetch(signinUrl, {
    method: "POST",
    headers: {
      "User-Agent": UA_WEB,
      Cookie: jar.header(),
      Referer: signinUrl,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ username: email, password, embed: "true", _csrf: csrf }),
    redirect: "manual",
  });
  jar.take(post);
  const html = await post.text();
  const title = html.match(/<title>(.+?)<\/title>/)?.[1] ?? "";
  if (/MFA/i.test(title) || /verifyMFA/i.test(html))
    throw new Error("Tu cuenta de Garmin pide verificación en dos pasos (MFA); este servidor no puede completarla.");
  const ticket = html.match(/embed\?ticket=([^"]+)"/)?.[1];
  if (!ticket) throw new Error(`Garmin no aceptó el inicio de sesión (${title || post.status}). Revisa GARMIN_EMAIL y GARMIN_PASSWORD.`);
  return ticket;
}

async function loginOAuth1(env: GarminEnv): Promise<O1> {
  if (!env.GARMIN_EMAIL || !env.GARMIN_PASSWORD)
    throw new Error("Faltan los secretos GARMIN_EMAIL y GARMIN_PASSWORD en Cloudflare.");
  const ticket = await ssoTicket(env.GARMIN_EMAIL, env.GARMIN_PASSWORD);
  const c = await consumer();
  const url = `${API}/oauth-service/oauth/preauthorized?${new URLSearchParams({
    ticket,
    "login-url": SSO_EMBED,
    "accepts-mfa-tokens": "true",
  })}`;
  const r = await fetch(url, { headers: { Authorization: await oauth1Header("GET", url, c), "User-Agent": UA_APP } });
  if (!r.ok) throw new Error(`Garmin OAuth1 ${r.status}`);
  const q = new URLSearchParams(await r.text());
  const o1: O1 = { token: q.get("oauth_token") ?? "", secret: q.get("oauth_token_secret") ?? "", mfa: q.get("mfa_token") ?? undefined };
  if (!o1.token) throw new Error("Garmin no devolvió el token OAuth1.");
  await env.OAUTH_KV.put(KV_O1, JSON.stringify(o1), { expirationTtl: 360 * 86400 });
  return o1;
}

async function exchangeOAuth2(env: GarminEnv, o1: O1): Promise<O2> {
  const c = await consumer();
  const url = `${API}/oauth-service/oauth/exchange/user/2.0`;
  const body: Record<string, string> = o1.mfa ? { mfa_token: o1.mfa } : {};
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: await oauth1Header("POST", url, c, o1, body),
      "User-Agent": UA_APP,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
  });
  if (!r.ok) throw Object.assign(new Error(`Garmin OAuth2 ${r.status}`), { status: r.status });
  const j = (await r.json()) as { access_token: string; expires_in: number };
  const o2 = { access: j.access_token, expiresAt: Date.now() + (j.expires_in - 120) * 1000 };
  await env.OAUTH_KV.put(KV_O2, JSON.stringify(o2), { expirationTtl: Math.max(60, j.expires_in - 120) });
  return o2;
}

async function accessToken(env: GarminEnv): Promise<string> {
  const cached = await env.OAUTH_KV.get<O2>(KV_O2, "json");
  if (cached && cached.expiresAt > Date.now()) return cached.access;
  let o1 = await env.OAUTH_KV.get<O1>(KV_O1, "json");
  if (!o1) o1 = await loginOAuth1(env);
  try {
    return (await exchangeOAuth2(env, o1)).access;
  } catch (e: any) {
    if (e?.status === 401 || e?.status === 403) {
      await env.OAUTH_KV.delete(KV_O1);
      return (await exchangeOAuth2(env, await loginOAuth1(env))).access;
    }
    throw e;
  }
}

async function api(env: GarminEnv, path: string) {
  const call = async (tok: string) =>
    fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}`, "User-Agent": UA_APP, "DI-Backend": "connectapi.garmin.com" } });
  let r = await call(await accessToken(env));
  if (r.status === 401) {
    await env.OAUTH_KV.delete(KV_O2);
    r = await call(await accessToken(env));
  }
  if (r.status === 204) return null;
  if (!r.ok) throw new Error(`Garmin ${r.status} en ${path.split("?")[0]}`);
  return r.json() as Promise<any>;
}

async function displayName(env: GarminEnv) {
  const c = await env.OAUTH_KV.get(KV_PROFILE);
  if (c) return c;
  const p = await api(env, "/userprofile-service/socialProfile");
  const n = p?.displayName;
  if (!n) throw new Error("No se encontró el perfil de Garmin.");
  await env.OAUTH_KV.put(KV_PROFILE, n, { expirationTtl: 30 * 86400 });
  return n as string;
}

const first = (o: any) => (o && typeof o === "object" ? Object.values(o)[0] : undefined) as any;

export async function garminDaily(env: GarminEnv, date: string) {
  const name = await displayName(env);
  const [sum, ts] = await Promise.all([
    api(env, `/usersummary-service/usersummary/daily/${name}?calendarDate=${date}`),
    api(env, `/metrics-service/metrics/trainingstatus/aggregated/${date}`).catch(() => null),
  ]);
  const st = first(ts?.mostRecentTrainingStatus?.latestTrainingStatusData);
  const lb = first(ts?.mostRecentTrainingLoadBalance?.metricsTrainingLoadBalanceDTOMap);
  const ac = st?.acuteTrainingLoadDTO;
  return {
    date,
    bbNow: sum?.bodyBatteryMostRecentValue ?? null,
    bbHigh: sum?.bodyBatteryHighestValue ?? null,
    bbLow: sum?.bodyBatteryLowestValue ?? null,
    bbWake: sum?.bodyBatteryAtWakeTime ?? null,
    bbCharged: sum?.bodyBatteryChargedValue ?? null,
    stressAvg: sum?.averageStressLevel ?? null,
    stressMax: sum?.maxStressLevel ?? null,
    steps: sum?.totalSteps ?? null,
    kcal: sum?.totalKilocalories ?? null,
    restingHR: sum?.restingHeartRate ?? null,
    trainingStatus: st?.trainingStatusFeedbackPhrase ?? null,
    loadBalance: lb?.trainingBalanceFeedbackPhrase ?? null,
    acute: ac?.dailyTrainingLoadAcute ?? null,
    chronic: ac?.dailyTrainingLoadChronic ?? null,
    acwrStatus: ac?.acwrStatus ?? null,
    vo2: ts?.mostRecentVO2Max?.cycling?.vo2MaxValue ?? ts?.mostRecentVO2Max?.generic?.vo2MaxValue ?? null,
    updated: Date.now(),
  };
}

export async function garminSleep(env: GarminEnv, date: string) {
  const name = await displayName(env);
  const r = await api(env, `/wellness-service/wellness/dailySleepData/${name}?date=${date}&nonSleepBufferMinutes=60`);
  const d = r?.dailySleepDTO ?? {};
  const t0 = d.sleepStartTimestampGMT ?? (r?.sleepLevels?.[0] ? Date.parse(r.sleepLevels[0].startGMT + "Z") : null);
  const levels = (r?.sleepLevels ?? []).map((l: any) => {
    const s = Date.parse(l.startGMT + "Z"), e = Date.parse(l.endGMT + "Z");
    return [t0 ? Math.round((s - t0) / 60000) : 0, Math.round((e - s) / 60000), l.activityLevel];
  });
  return {
    date,
    total: d.sleepTimeSeconds ?? null,
    deep: d.deepSleepSeconds ?? null,
    light: d.lightSleepSeconds ?? null,
    rem: d.remSleepSeconds ?? null,
    awake: d.awakeSleepSeconds ?? null,
    start: d.sleepStartTimestampLocal ?? null,
    end: d.sleepEndTimestampLocal ?? null,
    score: d.sleepScores?.overall?.value ?? null,
    quality: d.sleepScores?.overall?.qualifierKey ?? null,
    avgStress: d.avgSleepStress ?? null,
    resp: d.averageRespirationValue ?? null,
    hrv: r?.avgOvernightHrv ?? null,
    hrvStatus: r?.hrvStatus ?? null,
    bbChange: r?.bodyBatteryChange ?? null,
    rhr: r?.restingHeartRate ?? null,
    levels,
  };
}

async function apiSend(env: GarminEnv, method: string, path: string, body?: unknown) {
  const call = async (tok: string) =>
    fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${tok}`,
        "User-Agent": UA_APP,
        "DI-Backend": "connectapi.garmin.com",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let r = await call(await accessToken(env));
  if (r.status === 401) {
    await env.OAUTH_KV.delete(KV_O2);
    r = await call(await accessToken(env));
  }
  const text = await r.text();
  if (!r.ok) throw new Error(`Garmin ${r.status} en ${path.split("?")[0]}: ${text.slice(0, 200)}`);
  try {
    return text ? JSON.parse(text) : { ok: true };
  } catch {
    return { ok: true };
  }
}

export type WorkoutStep = {
  kind: "warmup" | "work" | "rest" | "cooldown";
  minutes?: number;
  seconds?: number;
  reps?: number;
  sets?: number;
  restSeconds?: number;
  category?: string;
  exercise?: string;
  note?: string;
};

const STEP_TYPE: Record<string, [number, string]> = {
  warmup: [1, "warmup"],
  cooldown: [2, "cooldown"],
  work: [3, "interval"],
  rest: [5, "rest"],
};

export async function garminCreateWorkout(
  env: GarminEnv,
  name: string,
  steps: WorkoutStep[],
  opts: { sport?: "strength" | "cardio"; description?: string; date?: string } = {},
) {
  const sport = opts.sport === "cardio" ? { sportTypeId: 6, sportTypeKey: "cardio_training" } : { sportTypeId: 5, sportTypeKey: "strength_training" };
  let order = 0;
  let child = 0;
  const exec = (s: WorkoutStep, kind: string, childId: number | null) => {
    const secs = Math.round((s.minutes ?? 0) * 60 + (s.seconds ?? 0));
    const byReps = kind === "work" && s.reps && !secs;
    const [id, key] = STEP_TYPE[kind] ?? STEP_TYPE.work;
    return {
      type: "ExecutableStepDTO",
      stepOrder: ++order,
      stepType: { stepTypeId: id, stepTypeKey: key },
      childStepId: childId,
      description: s.note ?? null,
      endCondition: byReps
        ? { conditionTypeId: 10, conditionTypeKey: "reps" }
        : secs
          ? { conditionTypeId: 2, conditionTypeKey: "time" }
          : { conditionTypeId: 1, conditionTypeKey: "lap.button" },
      endConditionValue: byReps ? s.reps : secs || null,
      targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
      category: kind === "rest" ? null : (s.category ?? null),
      exerciseName: kind === "rest" ? null : (s.exercise ?? null),
    };
  };
  const workoutSteps: any[] = [];
  for (const s of steps) {
    if (s.kind === "work" && (s.sets ?? 1) > 1) {
      child++;
      const g: any = {
        type: "RepeatGroupDTO",
        stepOrder: ++order,
        stepType: { stepTypeId: 6, stepTypeKey: "repeat" },
        childStepId: child,
        numberOfIterations: s.sets,
        smartRepeat: false,
        endCondition: { conditionTypeId: 7, conditionTypeKey: "iterations" },
        endConditionValue: s.sets,
        workoutSteps: [] as any[],
      };
      g.workoutSteps.push(exec(s, "work", child));
      if (s.restSeconds) g.workoutSteps.push(exec({ kind: "rest", seconds: s.restSeconds }, "rest", child));
      workoutSteps.push(g);
    } else {
      workoutSteps.push(exec(s, s.kind, null));
      if (s.kind === "work" && s.restSeconds) workoutSteps.push(exec({ kind: "rest", seconds: s.restSeconds }, "rest", null));
    }
  }
  const w = await apiSend(env, "POST", "/workout-service/workout", {
    workoutName: name.slice(0, 80),
    description: opts.description ?? null,
    sportType: sport,
    workoutSegments: [{ segmentOrder: 1, sportType: sport, workoutSteps }],
  });
  let scheduled = null;
  if (opts.date && w?.workoutId) scheduled = await apiSend(env, "POST", `/workout-service/schedule/${w.workoutId}`, { date: opts.date });
  return { workoutId: w?.workoutId ?? null, name: w?.workoutName ?? name, scheduledFor: opts.date ?? null, scheduleId: scheduled?.workoutScheduleId ?? null };
}

export async function garminSetWeight(env: GarminEnv, date: string, kg: number) {
  const local = `${date}T08:00:00.00`;
  const gmt = new Date(`${date}T07:00:00Z`).toISOString().replace("Z", "").slice(0, 22);
  await apiSend(env, "POST", "/weight-service/user-weight", { dateTimestamp: local, gmtTimestamp: gmt, unitKey: "kg", sourceType: "MANUAL", value: kg });
  return { ok: true, date, kg };
}

export async function garminAddHydration(env: GarminEnv, date: string, ml: number) {
  let pid = await env.OAUTH_KV.get("garmin:profileId");
  if (!pid) {
    const p = await api(env, "/userprofile-service/socialProfile");
    pid = p?.profileId ? String(p.profileId) : "";
    if (pid) await env.OAUTH_KV.put("garmin:profileId", pid, { expirationTtl: 30 * 86400 });
  }
  const now = new Date(Date.now() + 3600000).toISOString().slice(11, 19);
  const body: Record<string, unknown> = { calendarDate: date, timestampLocal: `${date}T${now}.0`, valueInML: ml };
  if (pid) body.userProfileId = Number(pid);
  const r = await apiSend(env, "PUT", "/usersummary-service/usersummary/hydration/log", body);
  return { ok: true, date, ml, totalMl: r?.valueInML ?? null, goalMl: r?.goalInML ?? null };
}

export async function garminActivity(env: GarminEnv, id: string) {
  const [a, d, xs] = await Promise.all([
    api(env, `/activity-service/activity/${encodeURIComponent(id)}`),
    api(env, `/activity-service/activity/${encodeURIComponent(id)}/details?maxChartSize=300&maxPolylineSize=0`).catch(() => null),
    api(env, `/activity-service/activity/${encodeURIComponent(id)}/exerciseSets`).catch(() => null),
  ]);
  const s = a?.summaryDTO ?? {};
  let pc: number[] = [];
  if (d?.metricDescriptors && d?.activityDetailMetrics) {
    const ix = d.metricDescriptors.find((m: any) => m.key === "directPerformanceCondition")?.metricsIndex;
    if (ix != null) pc = d.activityDetailMetrics.map((m: any) => m.metrics?.[ix]).filter((v: any) => v != null);
  }
  return {
    garminId: id,
    name: a?.activityName ?? null,
    aerobicTE: s.trainingEffect ?? null,
    anaerobicTE: s.anaerobicTrainingEffect ?? null,
    teLabel: s.trainingEffectLabel ?? null,
    aerobicMsg: s.aerobicTrainingEffectMessage ?? null,
    anaerobicMsg: s.anaerobicTrainingEffectMessage ?? null,
    np: s.normalizedPower ?? null,
    maxPower20: s.maxPowerTwentyMinutes ?? null,
    maxPower: s.maxPower ?? null,
    avgCadence: s.averageBikeCadence ?? null,
    maxCadence: s.maxBikeCadence ?? null,
    grit: s.grit ?? null,
    flow: s.avgFlow ?? null,
    kcal: s.calories ?? null,
    // Series de fuerza/movilidad grabadas por el reloj (ejercicio, repeticiones, tiempo, peso)
    exerciseSets: Array.isArray(xs?.exerciseSets)
      ? xs.exerciseSets.map((x: any) => ({
          setType: x.setType ?? null,
          exercises: (x.exercises ?? []).slice(0, 1).map((e: any) => ({ category: e.category ?? null, name: e.name ?? null })),
          repetitionCount: x.repetitionCount ?? null,
          duration: x.duration != null ? Math.round(x.duration) : null,
          weight: x.weight ?? null,
        }))
      : null,
    performanceCondition: pc.length ? { first: pc[0], last: pc[pc.length - 1], min: Math.min(...pc), max: Math.max(...pc) } : null,
  };
}
