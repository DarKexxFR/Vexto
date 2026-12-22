// Supabase Edge Function "transit": secure proxy to Navitia transit APIs for
// journeys, next departures, nearby stops, search and line details. API keys
// never leave the server. Sources, picked from the coordinates:
//
//   idfm   Île-de-France (RATP, SNCF Transilien/RER, Optile…) — IDFM PRIM
//          secret PRIM_API_KEY
//   gtfs   Every other French network publishing open real-time data (Divia,
//          Tisséo, TCL, TBM…): stops and lines imported in the database
//          (scripts/import-gtfs.mjs --all, migrations 0008/0010), departures
//          and alerts read live from each network's GTFS-RT feeds. No key.
//          Journeys outside Île-de-France still go through SNCF.
//   sncf   Everywhere else in France: TER, Intercités, TGV… — api.sncf.com
//          secret SNCF_API_KEY
//
// Deploy:   npx supabase functions deploy transit   (or paste in the dashboard)
// Optional: PRIM_NAVITIA_BASE, SNCF_NAVITIA_BASE
//
// Only signed-in users can call it (Supabase verifies the JWT by default).
// Responses are cached in memory to spare the providers' quotas.

type NavRegion = "idfm" | "sncf";
type Region = NavRegion | "gtfs" | "divia";

interface Provider {
  base: string;
  key: string;
  /** PRIM wants an "apikey" header; api.sncf.com (Navitia) Basic auth. */
  auth: "apikey" | "basic";
}

const env = (name: string) => Deno.env.get(name) ?? "";
const trim = (url: string) => url.replace(/\/+$/, "");

const PROVIDERS: Record<NavRegion, Provider> = {
  idfm: {
    base: trim(env("PRIM_NAVITIA_BASE") || "https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia"),
    key: env("PRIM_API_KEY"),
    auth: "apikey",
  },
  sncf: {
    base: trim(env("SNCF_NAVITIA_BASE") || "https://api.sncf.com/v1/coverage/sncf"),
    key: env("SNCF_API_KEY"),
    auth: "basic",
  },
};
const REGIONS: NavRegion[] = ["idfm", "sncf"];
const isRegion = (r: unknown): r is Region => r === "idfm" || r === "sncf" || r === "gtfs" || r === "divia";

/** Journey planner for a point: Île-de-France network, else national rail. */
function regionAt(lon: number, lat: number): NavRegion {
  if (lon >= 1.4 && lon <= 3.6 && lat >= 48.1 && lat <= 49.25) return "idfm";
  return "sncf";
}



const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type LngLat = [number, number];

type Body =
  | { action: "journeys"; from: LngLat; to: LngLat; datetime?: string; count?: number }
  | { action: "nearby"; at: LngLat; distance?: number }
  | { action: "departures"; stopAreaId: string; count?: number; region?: Region }
  | { action: "search"; q: string; near?: LngLat }
  | { action: "line"; lineId: string; region?: Region };

const ID_RE = /^[A-Za-z0-9_:.\-]{3,120}$/;
const DATETIME_RE = /^\d{8}T\d{4}(\d{2})?$/;

interface CacheEntry {
  at: number;
  ttl: number;
  status: number;
  body: string;
}
const cache = new Map<string, CacheEntry>();
const MAX_CACHE = 400;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function lngLat(value: unknown): LngLat | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const lon = Number(value[0]);
  const lat = Number(value[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;
  return [lon, lat];
}

function coord(p: LngLat): string {
  return `${p[0].toFixed(6)};${p[1].toFixed(6)}`;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

async function call(region: NavRegion, path: string, ttlSeconds: number): Promise<CacheEntry> {
  const provider = PROVIDERS[region];
  const url = `${provider.base}/${path}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < hit.ttl) return hit;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider.auth === "apikey") headers.apikey = provider.key;
  else headers.Authorization = `Basic ${btoa(`${provider.key}:`)}`;

  const res = await fetch(url, { headers });
  const entry: CacheEntry = { at: Date.now(), ttl: ttlSeconds * 1000, status: res.status, body: await res.text() };
  if (res.ok) {
    cache.set(url, entry);
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
  }
  return entry;
}

function keyMissing(region: NavRegion): Response {
  return json({ error: "prim_key_missing", region }, 503);
}

/** Map provider statuses to app-friendly responses, tagged with the region. */
function relay(entry: CacheEntry, region: NavRegion): Response {
  if (entry.status === 401 || entry.status === 403) return json({ error: "prim_unauthorized", region }, 502);
  if (entry.status === 429) return json({ error: "prim_quota", region }, 429);
  // Navitia answers 404 with { error: { id: "no_solution" | "unknown_object" … } }:
  // that is a valid "nothing found", not a failure.
  const ok = entry.status < 400 || (entry.status === 404 && entry.body.includes('"error"'));
  if (!ok) return json({ error: "prim_error", status: entry.status, region }, 502);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(entry.body);
  } catch {
    return json({ error: "prim_error", region }, 502);
  }
  return json({ ...data, vexto_region: region });
}

// --- GTFS-RT (protobuf) decoder: just what TripUpdates and Alerts need ----------------------

type PbField = { n: number; w: number; v: bigint | Uint8Array };

function* pbFields(buf: Uint8Array): Generator<PbField> {
  let i = 0;
  const varint = (): bigint => {
    let r = 0n;
    let s = 0n;
    for (;;) {
      if (i >= buf.length) throw new Error("protobuf tronqué");
      const b = buf[i++];
      r |= BigInt(b & 0x7f) << s;
      if ((b & 0x80) === 0) return r;
      s += 7n;
    }
  };
  while (i < buf.length) {
    const key = Number(varint());
    const n = key >>> 3;
    const w = key & 7;
    if (w === 0) yield { n, w, v: varint() };
    else if (w === 2) {
      const len = Number(varint());
      yield { n, w, v: buf.subarray(i, i + len) };
      i += len;
    } else if (w === 1) i += 8;
    else if (w === 5) i += 4;
    else throw new Error(`protobuf: type ${w} non géré`);
  }
}

const utf8 = new TextDecoder();
const str = (v: bigint | Uint8Array) => (v instanceof Uint8Array ? utf8.decode(v) : "");
const int = (v: bigint | Uint8Array) => (typeof v === "bigint" ? Number(BigInt.asIntN(64, v)) : 0);
const bytes = (v: bigint | Uint8Array) => (v instanceof Uint8Array ? v : new Uint8Array());

export interface RtStopTime {
  stopId: string | null;
  /** Unix seconds (departure, else arrival). */
  time: number | null;
  delay: number | null;
  skipped: boolean;
}
export interface RtTripUpdate {
  tripId: string | null;
  routeId: string | null;
  stops: RtStopTime[];
}
export interface RtAlert {
  id: string;
  start: number | null;
  end: number | null;
  routeIds: string[];
  stopIds: string[];
  effect: number;
  header: string;
  description: string;
}

function decodeEvent(b: Uint8Array): { time: number | null; delay: number | null } {
  let time: number | null = null;
  let delay: number | null = null;
  for (const f of pbFields(b)) {
    if (f.n === 1 && f.w === 0) delay = int(f.v);
    if (f.n === 2 && f.w === 0) time = int(f.v);
  }
  return { time, delay };
}

function decodeTripUpdate(b: Uint8Array): RtTripUpdate {
  const tu: RtTripUpdate = { tripId: null, routeId: null, stops: [] };
  let tripDelay: number | null = null;
  for (const f of pbFields(b)) {
    if (f.n === 1 && f.w === 2) {
      for (const t of pbFields(bytes(f.v))) {
        if (t.n === 1 && t.w === 2) tu.tripId = str(t.v);
        if (t.n === 5 && t.w === 2) tu.routeId = str(t.v);
      }
    } else if (f.n === 2 && f.w === 2) {
      const st: RtStopTime = { stopId: null, time: null, delay: null, skipped: false };
      let arr: { time: number | null; delay: number | null } | null = null;
      let dep: { time: number | null; delay: number | null } | null = null;
      for (const s of pbFields(bytes(f.v))) {
        if (s.n === 2 && s.w === 2) arr = decodeEvent(bytes(s.v));
        if (s.n === 3 && s.w === 2) dep = decodeEvent(bytes(s.v));
        if (s.n === 4 && s.w === 2) st.stopId = str(s.v);
        if (s.n === 5 && s.w === 0) st.skipped = int(s.v) === 1;
      }
      st.time = dep?.time ?? arr?.time ?? null;
      st.delay = dep?.delay ?? arr?.delay ?? null;
      tu.stops.push(st);
    } else if (f.n === 5 && f.w === 0) tripDelay = int(f.v);
  }
  if (tripDelay !== null) for (const s of tu.stops) if (s.delay === null) s.delay = tripDelay;
  return tu;
}

function translated(b: Uint8Array): string {
  const texts: { text: string; lang: string }[] = [];
  for (const f of pbFields(b)) {
    if (f.n !== 1 || f.w !== 2) continue;
    let text = "";
    let lang = "";
    for (const t of pbFields(bytes(f.v))) {
      if (t.n === 1 && t.w === 2) text = str(t.v);
      if (t.n === 2 && t.w === 2) lang = str(t.v);
    }
    texts.push({ text, lang });
  }
  return (texts.find((t) => /^fr/i.test(t.lang)) ?? texts[0])?.text ?? "";
}

function decodeAlert(id: string, b: Uint8Array): RtAlert {
  const a: RtAlert = { id, start: null, end: null, routeIds: [], stopIds: [], effect: 8, header: "", description: "" };
  for (const f of pbFields(b)) {
    if (f.n === 1 && f.w === 2) {
      for (const p of pbFields(bytes(f.v))) {
        if (p.n === 1 && p.w === 0) a.start = a.start === null ? int(p.v) : Math.min(a.start, int(p.v));
        if (p.n === 2 && p.w === 0) a.end = a.end === null ? int(p.v) : Math.max(a.end, int(p.v));
      }
    } else if (f.n === 5 && f.w === 2) {
      for (const e of pbFields(bytes(f.v))) {
        if (e.n === 2 && e.w === 2) a.routeIds.push(str(e.v));
        if (e.n === 5 && e.w === 2) a.stopIds.push(str(e.v));
      }
    } else if (f.n === 7 && f.w === 0) a.effect = int(f.v);
    else if (f.n === 10 && f.w === 2) a.header = translated(bytes(f.v));
    else if (f.n === 11 && f.w === 2) a.description = translated(bytes(f.v));
  }
  return a;
}

/** GTFS-RT FeedMessage → trip updates and alerts. */
export function decodeFeed(buf: Uint8Array): { tripUpdates: RtTripUpdate[]; alerts: RtAlert[] } {
  const tripUpdates: RtTripUpdate[] = [];
  const alerts: RtAlert[] = [];
  for (const f of pbFields(buf)) {
    if (f.n !== 2 || f.w !== 2) continue;
    let id = "";
    let deleted = false;
    let tu: Uint8Array | null = null;
    let al: Uint8Array | null = null;
    for (const e of pbFields(bytes(f.v))) {
      if (e.n === 1 && e.w === 2) id = str(e.v);
      if (e.n === 2 && e.w === 0) deleted = int(e.v) === 1;
      if (e.n === 3 && e.w === 2) tu = bytes(e.v);
      if (e.n === 5 && e.w === 2) al = bytes(e.v);
    }
    if (deleted) continue;
    if (tu) tripUpdates.push(decodeTripUpdate(tu));
    if (al) alerts.push(decodeAlert(id, al));
  }
  return { tripUpdates, alerts };
}

// --- Local networks (open data): database + GTFS-RT → Navitia-shaped answers ----------------------
//
// Every French network imported by scripts/import-gtfs.mjs (migrations 0008 and
// 0010). Ids sent to the app are "<network>|<id>" (region "gtfs"); the older
// region "divia" means network "divia" with a bare id.

const LOCAL_ID_RE = /^[^\u0000-\u001f]{1,160}$/;

/** "<network>|<id>" (region gtfs) or a bare Divia id (legacy region divia). */
function splitLocal(region: Region, raw: string): { network: string; id: string } | null {
  if (!LOCAL_ID_RE.test(raw ?? "")) return null;
  if (region === "divia") return { network: "divia", id: raw };
  const bar = raw.indexOf("|");
  if (bar <= 0 || bar === raw.length - 1) return null;
  return { network: raw.slice(0, bar), id: raw.slice(bar + 1) };
}

/** Unix seconds → Navitia local datetime "YYYYMMDDTHHMMSS" (Europe/Paris). */
export function navitiaParis(unix: number): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).formatToParts(new Date(unix * 1000)).map((p) => [p.type, p.value]),
  );
  return `${parts.year}${parts.month}${parts.day}T${parts.hour === "24" ? "00" : parts.hour}${parts.minute}${parts.second}`;
}

// Basic GTFS route types plus the extended ones (100 rail, 400 metro, 700 bus, 900 tram…).
function routeTypeLabel(t: number | undefined): string {
  const v = t ?? 3;
  if (v === 0 || (v >= 900 && v < 1000)) return "Tramway";
  if (v === 1 || (v >= 400 && v < 500)) return "Métro";
  if (v === 2 || (v >= 100 && v < 200)) return "Train";
  if (v === 4 || (v >= 1000 && v < 1100) || v === 1200) return "Ferry";
  if (v === 5 || v === 7 || v === 1400) return "Funiculaire";
  if (v === 6 || v === 1300) return "Téléphérique";
  if (v === 11 || v === 800) return "Trolleybus";
  if (v >= 200 && v < 300) return "Car";
  return "Bus";
}
const EFFECT: Record<number, string> = {
  1: "NO_SERVICE", 2: "REDUCED_SERVICE", 3: "SIGNIFICANT_DELAYS", 4: "DETOUR", 5: "ADDITIONAL_SERVICE",
  6: "MODIFIED_SERVICE", 7: "OTHER_EFFECT", 8: "UNKNOWN_EFFECT", 9: "STOP_MOVED",
};

interface RouteInfo { short_name: string | null; long_name: string | null; route_type: number; color: string | null; text_color: string | null }
interface NetworkInfo { network: string; name: string; rt_urls: string[] }

const outId = (network: string, id: string) => `${network}|${id}`;

function navLine(network: string, networkName: string, id: string, r: RouteInfo | undefined) {
  return {
    id: outId(network, id),
    name: r?.long_name ?? r?.short_name ?? id,
    code: r?.short_name ?? id,
    color: r?.color ?? undefined,
    text_color: r?.text_color ?? undefined,
    commercial_mode: { name: routeTypeLabel(r?.route_type) },
    network: { name: networkName },
  };
}

class DbError extends Error {}

/** Call a database function as the signed-in user (RLS applies). */
async function rpc<T>(req: Request, fn: string, args: Record<string, unknown>): Promise<T> {
  const url = trim(env("SUPABASE_URL"));
  const key = req.headers.get("apikey") || env("SUPABASE_ANON_KEY");
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: req.headers.get("authorization") ?? `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new DbError(`${fn} → ${res.status}`);
  return (await res.json()) as T;
}

const memo = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await load();
  memo.set(key, { at: Date.now(), value });
  if (memo.size > 2000) memo.delete(memo.keys().next().value as string);
  return value;
}

async function feed(url: string): Promise<{ tripUpdates: RtTripUpdate[]; alerts: RtAlert[] }> {
  return await cached(`rt:${url}`, 15_000, async () => {
    const res = await fetch(url, { headers: { Accept: "application/x-protobuf, application/octet-stream" } });
    if (!res.ok) throw new Error(`GTFS-RT → ${res.status}`);
    return decodeFeed(new Uint8Array(await res.arrayBuffer()));
  });
}

async function networkInfo(req: Request, network: string): Promise<NetworkInfo> {
  return await cached(`net:${network}`, 3_600_000, async () => {
    const n = await rpc<NetworkInfo | null>(req, "gtfs_network", { p_network: network });
    return n ?? { network, name: network, rt_urls: [] };
  });
}

function alertsToDisruptions(network: string, alerts: RtAlert[], now: number) {
  return alerts
    .filter((a) => (a.start === null || a.start <= now) && (a.end === null || a.end >= now) && (a.header || a.description))
    .map((a) => ({
      id: `${network}-${a.id}`,
      status: "active",
      severity: { effect: EFFECT[a.effect] ?? "UNKNOWN_EFFECT" },
      messages: [
        ...(a.header ? [{ text: a.header, channel: { types: ["title"] } }] : []),
        ...(a.description ? [{ text: a.description, channel: { types: ["web"] } }] : []),
      ],
      impacted_objects: a.routeIds.map((id) => ({ pt_object: { id: outId(network, id), embedded_type: "line" } })),
      application_periods: [{
        begin: a.start ? navitiaParis(a.start) : undefined,
        end: a.end ? navitiaParis(a.end) : undefined,
      }],
    }));
}

/** Next departures of a stop area from the network's live GTFS-RT feeds, Navitia-shaped. */
export async function gtfsDepartures(req: Request, network: string, areaId: string, count: number) {
  const [stopList, routes, net] = await Promise.all([
    cached(`area:${network}:${areaId}`, 3_600_000, () => rpc<string[]>(req, "gtfs_area_stops", { p_network: network, p_area_id: areaId })),
    cached(`routes:${network}`, 3_600_000, () => rpc<Record<string, RouteInfo>>(req, "gtfs_routes_info", { p_network: network })),
    networkInfo(req, network),
  ]);
  const stopIds = new Set(stopList);
  const feeds = await Promise.allSettled(net.rt_urls.map((u) => feed(u)));
  const ok = feeds.flatMap((f) => (f.status === "fulfilled" ? [f.value] : []));
  const now = Math.floor(Date.now() / 1000);

  const hits: { routeId: string; time: number; delay: number | null; terminus: string | null }[] = [];
  const seen = new Set<string>();
  for (const rt of ok) {
    for (const tu of rt.tripUpdates) {
      if (!tu.routeId) continue;
      const last = [...tu.stops].reverse().find((s) => s.stopId && !s.skipped)?.stopId ?? null;
      for (const s of tu.stops) {
        if (!s.stopId || !stopIds.has(s.stopId) || s.skipped || s.time === null) continue;
        if (s.stopId === last) continue; // terminus: nothing departs from here on this trip
        if (s.time < now - 60 || s.time > now + 3 * 3600) continue;
        const key = `${tu.tripId ?? ""}|${s.stopId}|${s.time}`;
        if (seen.has(key)) continue; // same trip in two feeds
        seen.add(key);
        hits.push({ routeId: tu.routeId, time: s.time, delay: s.delay, terminus: last });
      }
    }
  }
  hits.sort((a, b) => a.time - b.time);
  const kept = hits.slice(0, count);
  const termini = [...new Set(kept.map((h) => h.terminus).filter((t): t is string => Boolean(t)))];
  const names = termini.length
    ? await rpc<Record<string, string>>(req, "gtfs_stop_names", { p_network: network, p_ids: termini })
    : {};

  return {
    vexto_region: "gtfs",
    vexto_network: net.name,
    vexto_realtime: ok.length > 0,
    departures: kept.map((h) => {
      const r = routes[h.routeId];
      return {
        display_informations: {
          commercial_mode: routeTypeLabel(r?.route_type),
          network: net.name,
          code: r?.short_name ?? h.routeId,
          color: r?.color ?? undefined,
          text_color: r?.text_color ?? undefined,
          direction: (h.terminus && names[h.terminus]) || "",
          links: [{ type: "line", id: outId(network, h.routeId) }],
        },
        stop_date_time: {
          departure_date_time: navitiaParis(h.time),
          base_departure_date_time: navitiaParis(h.time - (h.delay ?? 0)),
          data_freshness: "realtime",
        },
      };
    }),
    disruptions: ok.flatMap((rt) => alertsToDisruptions(network, rt.alerts, now)),
  };
}

/** Stop areas of every imported network around a point (null when none). */
async function gtfsNearby(req: Request, at: LngLat, radius: number) {
  const areas = await rpc<{ network: string; id: string; name: string; lon: number; lat: number; distance: number }[]>(
    req, "gtfs_nearby_any", { p_lon: at[0], p_lat: at[1], p_radius: radius },
  );
  if (!areas.length) return null;
  const net = await networkInfo(req, areas[0].network).catch(() => null);
  return {
    vexto_region: "gtfs",
    vexto_network: net?.name ?? areas[0].network,
    places_nearby: areas.map((a) => ({
      embedded_type: "stop_area",
      id: outId(a.network, a.id),
      distance: String(Math.round(a.distance)),
      stop_area: { id: outId(a.network, a.id), name: a.name, coord: { lon: String(a.lon), lat: String(a.lat) } },
    })),
  };
}

/** Lines and stops of the networks around a point, as Navitia pt_objects. */
async function gtfsSearch(req: Request, near: LngLat, q: string) {
  const res = await rpc<{
    network: string;
    name: string;
    lines: (RouteInfo & { id: string })[];
    areas: { id: string; name: string; lon: number; lat: number }[];
  }[]>(req, "gtfs_search_near", { p_lon: near[0], p_lat: near[1], p_q: q });
  const objects = res.flatMap((n) => [
    ...n.lines.map((l) => ({ embedded_type: "line", id: outId(n.network, l.id), name: l.long_name ?? l.short_name, line: navLine(n.network, n.name, l.id, l) })),
    ...n.areas.map((a) => ({
      embedded_type: "stop_area",
      id: outId(n.network, a.id),
      name: a.name,
      stop_area: { id: outId(n.network, a.id), name: a.name, coord: { lon: String(a.lon), lat: String(a.lat) } },
    })),
  ]);
  return objects.length ? { pt_objects: objects } : null;
}

async function gtfsLine(req: Request, network: string, routeId: string) {
  const [res, net] = await Promise.all([
    rpc<{ route: RouteInfo & { id: string; shape: unknown }; stops: { id: string; name: string; lon: number; lat: number }[] } | null>(
      req, "gtfs_line", { p_network: network, p_route_id: routeId },
    ),
    networkInfo(req, network).catch(() => ({ network, name: network, rt_urls: [] })),
  ]);
  if (!res) return { line: { lines: [] }, stops: { stop_areas: [] }, vexto_region: "gtfs" };
  const seen = new Set<string>();
  return {
    vexto_region: "gtfs",
    line: { lines: [{ ...navLine(network, net.name, res.route.id, res.route), geojson: res.route.shape ?? undefined }] },
    stops: {
      stop_areas: res.stops
        .filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)))
        .map((s) => ({ id: outId(network, s.id), name: s.name, coord: { lon: String(s.lon), lat: String(s.lat) } })),
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  let body: Body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }

  try {
    switch (body.action) {
      case "journeys": {
        const from = lngLat(body.from);
        const to = lngLat(body.to);
        if (!from || !to) return json({ error: "bad_request" }, 400);
        // Same local network at both ends → that network; otherwise national rail.
        const a = regionAt(from[0], from[1]);
        const b = regionAt(to[0], to[1]);
        const region: NavRegion = a === b ? a : "sncf";
        if (!PROVIDERS[region].key) return keyMissing(region);
        const count = clampInt(body.count, 1, 6, 4);
        const datetime = body.datetime && DATETIME_RE.test(body.datetime) ? `&datetime=${body.datetime}` : "";
        return relay(
          await call(
            region,
            `journeys?from=${coord(from)}&to=${coord(to)}&count=${count}&min_nb_journeys=${count}&data_freshness=realtime${datetime}`,
            30,
          ),
          region,
        );
      }
      case "nearby": {
        const at = lngLat(body.at);
        if (!at) return json({ error: "bad_request" }, 400);
        const region = regionAt(at[0], at[1]);
        if (region === "sncf") {
          // Outside Île-de-France: the local network around the user first, if imported.
          const local = await gtfsNearby(req, at, clampInt(body.distance, 100, 1500, 600)).catch((e) => {
            if (!PROVIDERS.sncf.key) throw e;
            return null;
          });
          if (local) return json(local);
          if (!PROVIDERS.sncf.key) return json({ vexto_region: "gtfs", places_nearby: [] });
        }
        if (!PROVIDERS[region].key) return keyMissing(region);
        // Train stations are sparser than metro / bus stops: look further.
        const distance = clampInt(body.distance, 100, region === "sncf" ? 5000 : 1500, region === "sncf" ? 3000 : 600);
        return relay(
          await call(region, `coord/${coord(at)}/places_nearby?type%5B%5D=stop_area&distance=${distance}&count=15`, 600),
          region,
        );
      }
      case "departures": {
        const region: Region = isRegion(body.region) ? body.region : "idfm";
        const count = clampInt(body.count, 5, 60, 40);
        if (region === "gtfs" || region === "divia") {
          const local = splitLocal(region, body.stopAreaId);
          if (!local) return json({ error: "bad_request" }, 400);
          return json(await gtfsDepartures(req, local.network, local.id, count));
        }
        if (!ID_RE.test(body.stopAreaId ?? "")) return json({ error: "bad_request" }, 400);
        if (!PROVIDERS[region].key) return keyMissing(region);
        return relay(
          await call(
            region,
            `stop_areas/${encodeURIComponent(body.stopAreaId)}/departures?count=${count}&data_freshness=realtime&depth=2`,
            20,
          ),
          region,
        );
      }
      case "search": {
        const q = (body.q ?? "").trim().slice(0, 60);
        if (q.length < 2) return json({ results: [] });
        // The local network around the user (if any) plus national rail.
        const near = lngLat(body.near);
        const local = near ? regionAt(near[0], near[1]) : "idfm";
        const regions = [...new Set<NavRegion>([local, "sncf"])].filter((r) => PROVIDERS[r].key);
        const path = `pt_objects?q=${encodeURIComponent(q)}&type%5B%5D=line&type%5B%5D=stop_area&count=15`;
        const [entries, nearby] = await Promise.all([
          Promise.all(regions.map((r) => call(r, path, 3600))),
          near && local === "sncf" ? gtfsSearch(req, near, q).catch(() => null) : Promise.resolve(null),
        ]);
        const results: { region: Region; data: unknown }[] = nearby ? [{ region: "gtfs", data: nearby }] : [];
        entries.forEach((e, i) => {
          if (e.status >= 400) return;
          try {
            results.push({ region: regions[i], data: JSON.parse(e.body) });
          } catch {
            /* skip malformed answer */
          }
        });
        if (results.length === 0 && entries[0]) return relay(entries[0], regions[0]);
        if (results.length === 0 && regions.length === 0) return near && local === "sncf" ? json({ results: [] }) : keyMissing("idfm");
        return json({ results });
      }
      case "line": {
        const region: Region = isRegion(body.region) ? body.region : "idfm";
        if (region === "gtfs" || region === "divia") {
          const local = splitLocal(region, body.lineId);
          if (!local) return json({ error: "bad_request" }, 400);
          return json(await gtfsLine(req, local.network, local.id));
        }
        if (!ID_RE.test(body.lineId ?? "")) return json({ error: "bad_request" }, 400);
        if (!PROVIDERS[region].key) return keyMissing(region);
        const id = encodeURIComponent(body.lineId);
        const [line, stops] = await Promise.all([
          call(region, `lines/${id}?depth=1`, 86_400),
          call(region, `lines/${id}/stop_areas?count=400&depth=1`, 86_400),
        ]);
        if (line.status >= 400) return relay(line, region);
        return json({
          line: JSON.parse(line.body),
          stops: stops.status < 400 ? JSON.parse(stops.body) : { stop_areas: [] },
          vexto_region: region,
        });
      }
      default:
        return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    // Local network tables / functions missing: migrations 0008/0010 or the import not done.
    if (e instanceof DbError) return json({ error: "network_not_imported", region: "gtfs", message: e.message }, 503);
    return json({ error: "proxy_failure", message: e instanceof Error ? e.message : String(e) }, 502);
  }
});
