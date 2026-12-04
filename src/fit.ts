// Lector mínimo de archivos .FIT: solo lo necesario para sacar los cambios de marcha (SRAM AXS, Shimano Di2, Campagnolo EPS)
// que el ciclocomputador guarda como eventos. Mensajes que usa: event (21) y record (20, para la distancia).
// Evento 42 = cambio delantero, 43 = cambio trasero. El dato del evento lleva:
//   byte 0 número de piñón trasero (1 = el más grande), byte 1 dientes del piñón trasero según la configuración del Garmin,
//   byte 2 número de plato, byte 3 dientes del plato según la configuración del Garmin.
// Los dientes dependen de lo que tenga configurado el Garmin y pueden estar mal; el número de piñón es fiable.

export type GearSummary = {
  ok: boolean;
  motivo?: string;
  km: number | null;
  segundos_pedaleando: number;
  cambios: { trasero: number; delantero: number; por_km: number | null };
  // tiempo en cada piñón trasero, por número de piñón (1 = el más grande)
  trasero: { num: number; segundos: number; veces: number; dientes_garmin: number | null }[];
  delantero: { num: number; segundos: number; dientes_garmin: number | null }[];
};

async function maybeGunzip(buf: Uint8Array): Promise<Uint8Array> {
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) return buf;
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

type Field = { num: number; size: number };
type Def = { g: number; f: Field[]; size: number; le: boolean };
type Ev = { ts: number; e: number; t: number; d: number };

export async function gearsFromFit(raw: ArrayBuffer): Promise<GearSummary> {
  const b = await maybeGunzip(new Uint8Array(raw));
  const empty = (motivo: string): GearSummary => ({
    ok: false, motivo, km: null, segundos_pedaleando: 0,
    cambios: { trasero: 0, delantero: 0, por_km: null }, trasero: [], delantero: [],
  });
  if (b.length < 14 || String.fromCharCode(b[8], b[9], b[10], b[11]) !== ".FIT") return empty("El archivo no es un .FIT");

  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const hs = b[0];
  const end = Math.min(b.length, hs + dv.getUint32(4, true));
  const defs: Record<number, Def> = {};
  const ev: Ev[] = [];
  let p = hs, lastTs = 0, maxTs = 0, dist: number | null = null;
  const NONE32 = 0xffffffff;

  const read = (d: Def, q: number) => {
    const o: Record<number, number> = {};
    for (const x of d.f) {
      if (x.num >= 0 && (x.size === 1 || x.size === 2 || x.size === 4)) {
        o[x.num] = x.size === 1 ? b[q] : x.size === 2 ? dv.getUint16(q, d.le) : dv.getUint32(q, d.le);
      }
      q += x.size;
    }
    return o;
  };
  const emit = (g: number, o: Record<number, number>) => {
    const ts = o[253];
    if (ts != null && ts !== NONE32 && ts > maxTs) maxTs = ts;
    if (g === 21 && ts != null) ev.push({ ts, e: o[0], t: o[1], d: o[3] ?? 0 });
    if (g === 20 && o[5] != null && o[5] !== NONE32) dist = o[5];
  };

  try {
    while (p < end) {
      const h = b[p++];
      if (h & 0x80) {
        // cabecera de hora comprimida
        const d = defs[(h >> 5) & 3];
        if (!d) throw new Error("definición que falta");
        const off = h & 0x1f;
        let ts = (lastTs & ~0x1f) + off;
        if (off < (lastTs & 0x1f)) ts += 32;
        lastTs = ts;
        const o = read(d, p);
        p += d.size;
        o[253] = ts;
        emit(d.g, o);
      } else if (h & 0x40) {
        // definición
        const local = h & 0x0f, dev = h & 0x20, le = b[p + 1] === 0;
        const g = dv.getUint16(p + 2, le), n = b[p + 4];
        p += 5;
        const f: Field[] = [];
        let size = 0;
        for (let i = 0; i < n; i++) { f.push({ num: b[p], size: b[p + 1] }); size += b[p + 1]; p += 3; }
        if (dev) {
          const nd = b[p++];
          for (let i = 0; i < nd; i++) { f.push({ num: -1, size: b[p + 1] }); size += b[p + 1]; p += 3; }
        }
        defs[local] = { g, f, size, le };
      } else {
        const d = defs[h & 0x0f];
        if (!d) throw new Error("definición que falta");
        const o = read(d, p);
        p += d.size;
        if (o[253] != null && o[253] !== NONE32) lastTs = o[253];
        emit(d.g, o);
      }
    }
  } catch (e) {
    if (!ev.length) return empty("No se pudo leer el .FIT: " + String((e as Error)?.message ?? e));
  }

  const gearEv = ev.filter((x) => x.e === 42 || x.e === 43);
  if (!gearEv.length) return empty("Esta salida no tiene datos de cambios (sin cambio electrónico o el ciclocomputador no los guardó)");

  // tiempo en cada piñón y plato: solo con el cronómetro en marcha (evento 0: tipo 0 = empieza, 1 o 4 = para)
  const rear = new Map<number, { s: number; n: number; t: number | null }>();
  const front = new Map<number, { s: number; t: number | null }>();
  let run = false, last: number | null = null, rCur: number | null = null, fCur: number | null = null, rN = 0, fN = 0, moving = 0;
  const add = (to: number) => {
    if (last != null && run) {
      const dt = Math.max(0, to - last);
      moving += dt;
      if (rCur != null) rear.get(rCur)!.s += dt;
      if (fCur != null) front.get(fCur)!.s += dt;
    }
    last = to;
  };
  for (const x of ev.filter((x) => x.e === 0 || x.e === 42 || x.e === 43).sort((a, c) => a.ts - c.ts)) {
    add(x.ts);
    if (x.e === 0) { run = x.t === 0; continue; }
    const rn = x.d & 0xff, rt = (x.d >>> 8) & 0xff, fn = (x.d >>> 16) & 0xff, ft = (x.d >>> 24) & 0xff;
    if (x.e === 43 && rn && rn !== 0xff) {
      if (rCur !== null && rCur !== rn) rN++;
      rCur = rn;
      if (!rear.has(rn)) rear.set(rn, { s: 0, n: 0, t: rt && rt !== 0xff ? rt : null });
      rear.get(rn)!.n++;
    }
    if (fn && fn !== 0xff) {
      if (x.e === 42 && fCur !== null && fCur !== fn) fN++;
      fCur = fn;
      if (!front.has(fn)) front.set(fn, { s: 0, t: ft && ft !== 0xff ? ft : null });
    }
  }
  add(maxTs);

  const km = dist != null ? Math.round(dist / 100) / 1000 : null;
  return {
    ok: true,
    km,
    segundos_pedaleando: moving,
    cambios: { trasero: rN, delantero: fN, por_km: km ? Math.round((rN / km) * 100) / 100 : null },
    trasero: [...rear.entries()].sort((a, c) => a[0] - c[0]).map(([num, v]) => ({ num, segundos: v.s, veces: v.n, dientes_garmin: v.t })),
    delantero: [...front.entries()].sort((a, c) => a[0] - c[0]).map(([num, v]) => ({ num, segundos: v.s, dientes_garmin: v.t })),
  };
}
