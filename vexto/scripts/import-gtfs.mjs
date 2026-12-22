#!/usr/bin/env node
/**
 * Import French local transit networks from their official open data
 * (transport.data.gouv.fr) into Supabase: stops, lines with simplified
 * shapes, the stops each line serves (migration 0008) and the network's live
 * GTFS-RT feeds (migration 0010). The "transit" Edge Function then reads the
 * real-time departures and alerts straight from each network's feed.
 * Tram lines are also added to the transit anti-cheat (transit_operators).
 *
 * Usage (Node 20+, no dependencies):
 *   node scripts/import-gtfs.mjs --network=divia
 *       → one network (a dataset slug or a short alias), writes
 *         supabase/seed/gtfs/<network>.sql to paste in Supabase › SQL editor.
 *   node scripts/import-gtfs.mjs --all --upload
 *       → every network of the national catalogue that publishes real-time
 *         data (Île-de-France excluded: served by PRIM), uploaded through the
 *         REST API. Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (keep that
 *         key secret). Runs weekly in .github/workflows/import-gtfs.yml.
 *   Options: --file gtfs.zip (with --network), --only=slug,slug
 *            --exclude=slug,slug, --limit=N, --include-static (networks
 *            without real time too), --anticheat=tram,bus (default: tram).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const CATALOGUE = "https://transport.data.gouv.fr/api/datasets";

/** Short, stable keys for networks imported before the national import. */
export const ALIASES = {
  divia: {
    slug: "gtfs-diviamobilites",
    name: "Divia",
    rt: ["https://proxy.transport.data.gouv.fr/resource/divia-dijon-gtfs-rt-trip-update"],
  },
};

// --- ZIP (no dependencies, zip64 aware) --------------------------------------------------------

/** Files of a ZIP archive as { name: () => Buffer } (inflated on demand). */
export function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Fichier zip invalide.");
  let count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  // zip64 end of central directory
  if (p === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (loc >= 0 && buf.readUInt32LE(loc) === 0x07064b50) {
      const z64 = Number(buf.readBigUInt64LE(loc + 8));
      count = Number(buf.readBigUInt64LE(z64 + 32));
      p = Number(buf.readBigUInt64LE(z64 + 48));
    }
  }
  const files = {};
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Répertoire zip invalide.");
    const method = buf.readUInt16LE(p + 10);
    let size = buf.readUInt32LE(p + 20);
    let local = buf.readUInt32LE(p + 42);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    // zip64 extra field: uncompressed, compressed, local offset (only the 0xFFFFFFFF ones)
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = buf.readUInt16LE(e);
      const len = buf.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (buf.readUInt32LE(p + 24) === 0xffffffff) q += 8;
        if (size === 0xffffffff) {
          size = Number(buf.readBigUInt64LE(q));
          q += 8;
        }
        if (local === 0xffffffff) local = Number(buf.readBigUInt64LE(q));
      }
      e += 4 + len;
    }
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (!name.endsWith("/")) {
      const base = name.split("/").pop();
      const data = buf.subarray(dataStart, dataStart + size);
      files[base] = () => (method === 0 ? data : inflateRawSync(data));
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// --- CSV --------------------------------------------------------------------------------------------

/**
 * Stream the rows of a CSV Buffer (RFC 4180, BOM ok) without building one
 * huge string: onRow(get) where get("column") returns the trimmed value.
 * Works on stop_times.txt files of several hundred MB.
 */
export function eachCsvRow(buf, onRow) {
  const decoder = new TextDecoder("utf-8");
  let header = null;
  let index = new Map();
  let row = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  const get = (name) => {
    const i = index.get(name);
    return i === undefined ? "" : (row[i] ?? "").trim();
  };
  const endRow = () => {
    row.push(field);
    field = "";
    if (row.length > 1 || row[0] !== "") {
      if (!header) {
        header = row.map((h, i) => (i === 0 ? h.replace(/^\uFEFF/, "") : h).trim());
        index = new Map(header.map((h, i) => [h, i]));
      } else onRow(get, header);
    }
    row = [];
  };
  const CHUNK = 8 * 1024 * 1024;
  for (let off = 0; off < buf.length; off += CHUNK) {
    const text = decoder.decode(buf.subarray(off, Math.min(buf.length, off + CHUNK)), { stream: off + CHUNK < buf.length });
    for (let i = 0; i < text.length; i += 1) {
      const c = text[i];
      if (quoted) {
        if (c === '"') {
          quoted = false;
          afterQuote = true;
        } else field += c;
        continue;
      }
      if (c === '"') {
        if (afterQuote) field += '"'; // escaped quote ""
        quoted = true;
        afterQuote = false;
        continue;
      }
      afterQuote = false;
      if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\n") endRow();
      else if (c !== "\r") field += c;
    }
  }
  if (field !== "" || row.length > 0) endRow();
}

/** Small CSV → array of objects keyed by the header row. */
export function parseCsv(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  const out = [];
  eachCsvRow(buf, (get, header) => out.push(Object.fromEntries(header.map((h) => [h, get(h)]))));
  return out;
}

const rowsOf = (buf, columns) => {
  const out = [];
  if (!buf) return out;
  eachCsvRow(buf, (get) => {
    const o = {};
    for (const c of columns) o[c] = get(c);
    out.push(o);
  });
  return out;
};

// --- Geometry ---------------------------------------------------------------------------------------

/** Douglas-Peucker simplification (tolerance in degrees, ~0.00005 ≈ 5 m). */
export function simplify(points, tol = 0.00005) {
  if (points.length <= 2) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = points[a];
    const [bx, by] = points[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1;
    let bestD = tol * tol;
    for (let i = a + 1; i < b; i += 1) {
      const [px, py] = points[i];
      let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px;
      const ey = ay + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

// --- GTFS → rows ---------------------------------------------------------------------------------

const hex = (c) => (/^[0-9a-fA-F]{6}$/.test(c ?? "") ? c.toUpperCase() : null);
const ROUTE_KINDS = { tram: [0, 900], metro: [1, 401], rail: [2, 100], bus: [3, 700, 702, 704, 715], ferry: [4], cable: [5, 6, 7] };

/** Build the rows to import from GTFS files (getters or Buffers). Pure, unit-tested. */
export function buildNetwork(files, { anticheat = ["tram"], tolerance = 0.00005 } = {}) {
  const read = (name) => {
    const f = files[name];
    return typeof f === "function" ? f() : f ?? null;
  };
  const stops = rowsOf(read("stops.txt"), ["stop_id", "stop_name", "stop_lat", "stop_lon", "location_type", "parent_station"])
    .filter((s) => s.stop_id && s.stop_lat && s.stop_lon && Number(s.location_type || 0) <= 1)
    .map((s) => ({
      stop_id: s.stop_id,
      name: s.stop_name || s.stop_id,
      parent_id: s.parent_station || null,
      location_type: Number(s.location_type || 0),
      lon: Number(s.stop_lon),
      lat: Number(s.stop_lat),
    }))
    .filter((s) => Number.isFinite(s.lon) && Number.isFinite(s.lat) && (s.lon !== 0 || s.lat !== 0));

  const routesCsv = rowsOf(read("routes.txt"), ["route_id", "route_short_name", "route_long_name", "route_type", "route_color", "route_text_color"]);
  const trips = rowsOf(read("trips.txt"), ["trip_id", "route_id", "shape_id"]);
  const tripRoute = new Map(trips.map((t) => [t.trip_id, t.route_id]));
  const routeShapes = new Map();
  for (const t of trips) {
    if (!t.shape_id) continue;
    const set = routeShapes.get(t.route_id) ?? new Set();
    set.add(t.shape_id);
    routeShapes.set(t.route_id, set);
  }
  const wantedShapes = new Set([...routeShapes.values()].flatMap((s) => [...s]));

  // Shapes: only those used by a trip, simplified.
  const shapePts = new Map();
  const shapesBuf = read("shapes.txt");
  if (shapesBuf) {
    eachCsvRow(shapesBuf, (get) => {
      const id = get("shape_id");
      if (!wantedShapes.has(id)) return;
      const list = shapePts.get(id) ?? [];
      list.push([Number(get("shape_pt_sequence")), Number(get("shape_pt_lon")), Number(get("shape_pt_lat"))]);
      shapePts.set(id, list);
    });
  }
  const shapes = new Map();
  for (const [id, pts] of shapePts) {
    const line = pts
      .filter(([, x, y]) => Number.isFinite(x) && Number.isFinite(y))
      .sort((a, b) => a[0] - b[0])
      .map(([, x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]);
    if (line.length > 1) shapes.set(id, simplify(line, tolerance));
  }
  shapePts.clear();

  // Two passes on stop_times: count stops per trip, then keep the longest trip of each route.
  const stopTimes = read("stop_times.txt");
  const perTrip = new Map();
  if (stopTimes) {
    eachCsvRow(stopTimes, (get) => {
      const t = get("trip_id");
      if (tripRoute.has(t)) perTrip.set(t, (perTrip.get(t) ?? 0) + 1);
    });
  }
  const bestTrip = new Map();
  for (const [t, n] of perTrip) {
    const r = tripRoute.get(t);
    const cur = bestTrip.get(r);
    if (!cur || cur.n < n) bestTrip.set(r, { t, n });
  }
  const chosen = new Map([...bestTrip].map(([r, { t }]) => [t, r]));
  const seqs = new Map();
  if (stopTimes) {
    eachCsvRow(stopTimes, (get) => {
      const t = get("trip_id");
      if (!chosen.has(t)) return;
      const list = seqs.get(t) ?? [];
      list.push([Number(get("stop_sequence")), get("stop_id")]);
      seqs.set(t, list);
    });
  }
  const stopIds = new Set(stops.map((s) => s.stop_id));
  const routeStops = [];
  for (const [t, list] of seqs) {
    const routeId = chosen.get(t);
    list
      .sort((a, b) => a[0] - b[0])
      .filter(([, id]) => stopIds.has(id))
      .forEach(([, stopId], i) => routeStops.push({ route_id: routeId, seq: i + 1, stop_id: stopId }));
  }

  const anticheatTypes = new Set(anticheat.flatMap((k) => ROUTE_KINDS[k] ?? []));
  const seenRoutes = new Set();
  const routes = [];
  for (const r of routesCsv) {
    if (!r.route_id || seenRoutes.has(r.route_id)) continue;
    seenRoutes.add(r.route_id);
    const lines = [...(routeShapes.get(r.route_id) ?? [])].map((id) => shapes.get(id)).filter(Boolean);
    const type = Number(r.route_type || 3);
    routes.push({
      route_id: r.route_id,
      short_name: r.route_short_name || null,
      long_name: r.route_long_name || null,
      route_type: Number.isFinite(type) ? type : 3,
      color: hex(r.route_color),
      text_color: hex(r.route_text_color),
      shape: lines,
      anticheat: anticheatTypes.has(type) && lines.length > 0,
    });
  }
  return { stops, routes, routeStops };
}

// --- Catalogue ----------------------------------------------------------------------------------

const IDF = /ile-de-france-mobilit|île-de-france mobilit|\bidfm\b/i;

export function networkKey(slug, index = 0) {
  const alias = Object.entries(ALIASES).find(([, a]) => a.slug === slug)?.[0];
  const base = alias ?? slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return index > 0 ? `${base}-${index + 1}` : base;
}

/**
 * Networks to import from the national catalogue: public-transit datasets
 * with a GTFS file and (unless includeStatic) at least one GTFS-RT feed.
 * Vehicle-position feeds are left out (only trip updates and alerts are used).
 */
export function selectDatasets(catalogue, { includeStatic = false, only = [], exclude = [] } = {}) {
  const out = [];
  for (const ds of catalogue ?? []) {
    if (ds.type && ds.type !== "public-transit") continue;
    const slug = ds.slug ?? ds.id;
    if (!slug) continue;
    if (only.length && !only.includes(slug)) continue;
    if (exclude.includes(slug)) continue;
    if (IDF.test(`${slug} ${ds.title ?? ""} ${ds.aom?.name ?? ""}`)) continue;
    const res = ds.resources ?? [];
    const available = (r) => r.is_available !== false && (r.url || r.original_url);
    const gtfs = res.filter((r) => String(r.format).toLowerCase() === "gtfs" && available(r));
    const rt = res
      .filter((r) => String(r.format).toLowerCase() === "gtfs-rt" && available(r))
      .filter((r) => !/vehicle|position/i.test(`${r.title ?? ""} ${r.url ?? ""} ${(r.features ?? []).join(" ")}`) ||
        (r.features ?? []).some((f) => /trip|alert/i.test(f)))
      .map((r) => r.url ?? r.original_url);
    if (gtfs.length === 0 || (!includeStatic && rt.length === 0)) continue;
    const alias = Object.values(ALIASES).find((a) => a.slug === slug);
    gtfs.slice(0, 3).forEach((g, i) => {
      out.push({
        network: networkKey(slug, i),
        name: alias?.name ?? (ds.title ?? slug).trim(),
        dataset: slug,
        gtfsUrl: g.url ?? g.original_url,
        rtUrls: [...new Set(rt)],
      });
    });
  }
  return out;
}

// --- Output -------------------------------------------------------------------------------------

const q = (v) => (v === null || v === undefined ? "null" : `'${String(v).replace(/'/g, "''")}'`);
const arr = (list) => `array[${list.map(q).join(",")}]::text[]`;
const wktMulti = (lines) =>
  `MULTILINESTRING(${lines.map((l) => `(${l.map(([x, y]) => `${x} ${y}`).join(",")})`).join(",")})`;
const chunk = (rows, n = 500) => Array.from({ length: Math.ceil(rows.length / n) }, (_, i) => rows.slice(i * n, i * n + n));

export function toSql(net, data) {
  const k = q(net.network);
  const out = [
    `-- GTFS import for "${net.network}" (${net.name}) — generated by scripts/import-gtfs.mjs`,
    "begin;",
    `insert into public.gtfs_networks (network, name, dataset, rt_urls) values (${k}, ${q(net.name)}, ${q(net.dataset ?? null)}, ${arr(net.rtUrls ?? [])})`,
    "on conflict (network) do update set name = excluded.name, dataset = excluded.dataset, rt_urls = excluded.rt_urls;",
    `delete from public.gtfs_route_stops where network = ${k};`,
    `delete from public.gtfs_routes where network = ${k};`,
    `delete from public.gtfs_stops where network = ${k};`,
  ];
  for (const part of chunk(data.stops)) {
    out.push(
      "insert into public.gtfs_stops (network, stop_id, name, parent_id, location_type, geom) values\n" +
        part.map((s) => `(${k},${q(s.stop_id)},${q(s.name)},${q(s.parent_id)},${s.location_type},'SRID=4326;POINT(${s.lon} ${s.lat})')`).join(",\n") +
        "\non conflict do nothing;",
    );
  }
  for (const r of data.routes) {
    out.push(
      `insert into public.gtfs_routes (network, route_id, short_name, long_name, route_type, color, text_color, shape) values (${k},${q(r.route_id)},${q(r.short_name)},${q(r.long_name)},${r.route_type},${q(r.color)},${q(r.text_color)},${r.shape.length ? `ST_GeomFromText(${q(wktMulti(r.shape))}, 4326)` : "null"}) on conflict do nothing;`,
    );
  }
  for (const part of chunk(data.routeStops)) {
    out.push(
      "insert into public.gtfs_route_stops (network, route_id, seq, stop_id) values\n" +
        part.map((s) => `(${k},${q(s.route_id)},${s.seq},${q(s.stop_id)})`).join(",\n") +
        "\non conflict do nothing;",
    );
  }
  for (const r of data.routes.filter((x) => x.anticheat)) {
    out.push(
      `insert into public.transit_operators (name, mode, gtfs_ref, route, idfm_line_id, line_code, line_color, network) values (${q(`${net.name} ${r.short_name ?? r.route_id}`)}, 'publicTransit', ${q(r.route_id)}, ST_GeomFromText(${q(wktMulti(r.shape))}, 4326), ${q(`${net.network}:${r.route_id}`)}, ${q(r.short_name)}, ${q(r.color)}, ${q(net.name)})\n` +
        "on conflict (idfm_line_id) do update set name = excluded.name, route = excluded.route, line_code = excluded.line_code, line_color = excluded.line_color, network = excluded.network;",
    );
  }
  out.push(`select public.gtfs_refresh_network(${k});`);
  out.push("commit;");
  return out.join("\n") + "\n";
}

async function rest(base, key, path, init = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(`${base}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
    if (res.ok) return;
    const body = await res.text();
    if (attempt >= 3 || res.status < 500) throw new Error(`${init.method ?? "GET"} ${path.split("?")[0]} → ${res.status} ${body.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

export async function upload(net, data, env = process.env) {
  const base = (env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!base || !key) throw new Error("SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont requis pour --upload.");
  const nk = encodeURIComponent(net.network);
  const post = async (table, rows, extra = "") => {
    for (const part of chunk(rows)) {
      await rest(base, key, `${table}${extra}`, {
        method: "POST",
        body: JSON.stringify(part),
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      });
    }
  };
  await post("gtfs_networks", [{ network: net.network, name: net.name, dataset: net.dataset ?? null, rt_urls: net.rtUrls ?? [] }], "?on_conflict=network");
  for (const t of ["gtfs_route_stops", "gtfs_routes", "gtfs_stops"]) await rest(base, key, `${t}?network=eq.${nk}`, { method: "DELETE" });
  const unique = (rows, keyOf) => [...new Map(rows.map((r) => [keyOf(r), r])).values()];
  await post(
    "gtfs_stops",
    unique(data.stops, (s) => s.stop_id).map((s) => ({
      network: net.network, stop_id: s.stop_id, name: s.name, parent_id: s.parent_id,
      location_type: s.location_type, geom: `SRID=4326;POINT(${s.lon} ${s.lat})`,
    })),
  );
  await post(
    "gtfs_routes",
    data.routes.map((r) => ({
      network: net.network, route_id: r.route_id, short_name: r.short_name, long_name: r.long_name, route_type: r.route_type,
      color: r.color, text_color: r.text_color, shape: r.shape.length ? `SRID=4326;${wktMulti(r.shape)}` : null,
    })),
  );
  await post("gtfs_route_stops", data.routeStops.map((s) => ({ network: net.network, ...s })));
  await post(
    "transit_operators",
    data.routes.filter((r) => r.anticheat).map((r) => ({
      name: `${net.name} ${r.short_name ?? r.route_id}`, mode: "publicTransit", gtfs_ref: r.route_id,
      route: `SRID=4326;${wktMulti(r.shape)}`, idfm_line_id: `${net.network}:${r.route_id}`,
      line_code: r.short_name, line_color: r.color, network: net.name,
    })),
    "?on_conflict=idfm_line_id",
  );
  await rest(base, key, "rpc/gtfs_refresh_network", { method: "POST", body: JSON.stringify({ p_network: net.network }) });
}

// --- CLI ------------------------------------------------------------------------------------------

async function download(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`téléchargement → ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const f = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!f) return null;
    return f.includes("=") ? f.split("=").slice(1).join("=") : (args[args.indexOf(f) + 1] ?? "");
  };
  const list = (name) => (opt(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const anticheat = (opt("anticheat") ?? "tram").split(",").map((s) => s.trim()).filter(Boolean);
  const doUpload = args.includes("--upload");
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = resolve(ROOT, opt("out-dir") ?? "supabase/seed/gtfs");

  let targets;
  const file = opt("file");
  const one = opt("network");
  if (file) {
    const key = one || "local";
    const alias = ALIASES[key];
    const rt = list("rt");
    targets = [{ network: key, name: alias?.name ?? key, dataset: alias?.slug ?? null, gtfsUrl: null, rtUrls: rt.length ? rt : (alias?.rt ?? []), file }];
  } else {
    const all = args.includes("--all");
    if (!all && !one) throw new Error("Indiquez --network=<réseau> ou --all.");
    console.log("Lecture du catalogue transport.data.gouv.fr…");
    const res = await fetch(CATALOGUE);
    if (!res.ok) throw new Error(`catalogue → ${res.status}`);
    const catalogue = await res.json();
    const slug = one ? (ALIASES[one]?.slug ?? one) : null;
    targets = selectDatasets(catalogue, {
      includeStatic: args.includes("--include-static") || Boolean(slug),
      only: slug ? [slug] : list("only"),
      exclude: list("exclude"),
    });
    const limit = Number(opt("limit") ?? 0);
    if (limit > 0) targets = targets.slice(0, limit);
    if (targets.length === 0) throw new Error("Aucun réseau correspondant dans le catalogue.");
    console.log(`${targets.length} réseau(x) à importer.`);
  }

  const done = [];
  const failed = [];
  for (const net of targets) {
    const t0 = Date.now();
    try {
      const zip = net.file ? readFileSync(resolve(net.file)) : await download(net.gtfsUrl);
      const data = buildNetwork(unzip(zip), { anticheat });
      if (data.stops.length === 0) throw new Error("aucun arrêt");
      if (doUpload) await upload(net, data);
      else {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(resolve(outDir, `${net.network}.sql`), toSql(net, data));
      }
      done.push(net.network);
      console.log(
        `✔ ${net.name} [${net.network}] : ${data.stops.length} arrêts, ${data.routes.length} lignes, ` +
          `${net.rtUrls.length} flux temps réel (${((Date.now() - t0) / 1000).toFixed(1)} s)`,
      );
    } catch (e) {
      failed.push(net.network);
      console.warn(`✘ ${net.name} [${net.network}] : ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`\n${done.length} réseau(x) importé(s), ${failed.length} en échec.`);
  if (!doUpload && done.length) console.log(`SQL écrit dans ${outDir} → exécutez chaque fichier dans Supabase › SQL editor.`);
  if (done.length === 0) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`Erreur : ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
