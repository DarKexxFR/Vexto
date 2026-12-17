#!/usr/bin/env node
/**
 * Import a local transit network's official GTFS (open data from
 * transport.data.gouv.fr) into Supabase: stops, lines with their shapes, and
 * the stops each line serves (migration 0008). Real-time departures are then
 * read live from the network's GTFS-RT feed by the "transit" Edge Function.
 * Tram lines are also added to the transit anti-cheat (transit_operators).
 *
 * Usage (Node 20+, no dependencies):
 *   node scripts/import-gtfs.mjs --network=divia
 *       → downloads the current GTFS, writes supabase/seed/gtfs_divia.sql
 *         (paste it in Supabase › SQL editor, or `psql -f`).
 *   node scripts/import-gtfs.mjs --network=divia --file gtfs.zip
 *       → uses a GTFS zip you downloaded yourself.
 *   node scripts/import-gtfs.mjs --network=divia --anticheat=tram,bus
 *       → route types added to the anti-cheat. Default: tram (buses share the
 *         road with cars, so importing them lets car trips pass the check).
 *   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node scripts/import-gtfs.mjs --network=divia --upload
 *       → writes directly through the REST API (service role key, keep it secret).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

export const NETWORKS = {
  divia: { name: "Divia", dataset: "gtfs-diviamobilites" },
};

// --- ZIP & CSV (no dependencies) ------------------------------------------------------------

/** Files of a ZIP archive as { name: Buffer } (stored or deflated entries). */
export function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Fichier zip invalide.");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Répertoire zip invalide.");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(dataStart, dataStart + size);
    if (!name.endsWith("/")) {
      const base = name.split("/").pop();
      files[base] = method === 0 ? data : inflateRawSync(data);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

/** RFC 4180 CSV → array of objects keyed by the header row. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const header = (rows.shift() ?? []).map((h) => h.trim());
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

// --- GTFS → rows -------------------------------------------------------------------------------

const hex = (c) => (/^[0-9a-fA-F]{6}$/.test(c ?? "") ? c.toUpperCase() : null);
const ROUTE_KINDS = { tram: [0], metro: [1], rail: [2], bus: [3, 700, 702, 704, 715], ferry: [4], cable: [5, 6, 7] };

/** Build the rows to import from GTFS files. Pure, so it is unit-tested. */
export function buildNetwork(files, { anticheat = ["tram"] } = {}) {
  const text = (name) => (files[name] ? files[name].toString("utf8") : "");
  const stops = parseCsv(text("stops.txt"))
    .filter((s) => s.stop_id && s.stop_lat && s.stop_lon && Number(s.location_type || 0) <= 1)
    .map((s) => ({
      stop_id: s.stop_id,
      name: s.stop_name || s.stop_id,
      parent_id: s.parent_station || null,
      location_type: Number(s.location_type || 0),
      lon: Number(s.stop_lon),
      lat: Number(s.stop_lat),
    }))
    .filter((s) => Number.isFinite(s.lon) && Number.isFinite(s.lat));

  const routesCsv = parseCsv(text("routes.txt"));
  const trips = parseCsv(text("trips.txt"));

  // Shapes: shape_id → ordered [lon, lat] points.
  const shapePts = new Map();
  for (const p of parseCsv(text("shapes.txt"))) {
    const list = shapePts.get(p.shape_id) ?? [];
    list.push([Number(p.shape_pt_sequence), Number(p.shape_pt_lon), Number(p.shape_pt_lat)]);
    shapePts.set(p.shape_id, list);
  }
  const shapes = new Map(
    [...shapePts].map(([id, pts]) => [id, pts.sort((a, b) => a[0] - b[0]).map(([, lon, lat]) => [lon, lat])]),
  );

  // Longest trip per route (most stop_times) → ordered stops of the line.
  const tripRoute = new Map(trips.map((t) => [t.trip_id, t.route_id]));
  const tripStops = new Map();
  for (const st of parseCsv(text("stop_times.txt"))) {
    if (!tripRoute.has(st.trip_id)) continue;
    const list = tripStops.get(st.trip_id) ?? [];
    list.push([Number(st.stop_sequence), st.stop_id]);
    tripStops.set(st.trip_id, list);
  }
  const best = new Map();
  for (const [tripId, list] of tripStops) {
    const routeId = tripRoute.get(tripId);
    if (!best.has(routeId) || best.get(routeId).length < list.length) best.set(routeId, list);
  }

  const anticheatTypes = new Set(anticheat.flatMap((k) => ROUTE_KINDS[k] ?? []));
  const routes = routesCsv.map((r) => {
    const shapeIds = [...new Set(trips.filter((t) => t.route_id === r.route_id && t.shape_id).map((t) => t.shape_id))];
    const lines = shapeIds.map((id) => shapes.get(id)).filter((l) => l && l.length > 1);
    const type = Number(r.route_type || 3);
    return {
      route_id: r.route_id,
      short_name: r.route_short_name || null,
      long_name: r.route_long_name || null,
      route_type: Number.isFinite(type) ? type : 3,
      color: hex(r.route_color),
      text_color: hex(r.route_text_color),
      shape: lines,
      anticheat: anticheatTypes.has(type) && lines.length > 0,
    };
  });

  const routeStops = [];
  for (const [routeId, list] of best) {
    list
      .sort((a, b) => a[0] - b[0])
      .forEach(([, stopId], i) => routeStops.push({ route_id: routeId, seq: i + 1, stop_id: stopId }));
  }
  return { stops, routes, routeStops };
}

// --- Output ------------------------------------------------------------------------------------

const q = (v) => (v === null || v === undefined ? "null" : `'${String(v).replace(/'/g, "''")}'`);
const wktMulti = (lines) =>
  `MULTILINESTRING(${lines.map((l) => `(${l.map(([x, y]) => `${x} ${y}`).join(",")})`).join(",")})`;

export function toSql(networkKey, data) {
  const net = NETWORKS[networkKey] ?? { name: networkKey };
  const out = [
    `-- GTFS import for "${networkKey}" (${net.name}) — generated by scripts/import-gtfs.mjs`,
    "begin;",
    `delete from public.gtfs_route_stops where network = ${q(networkKey)};`,
    `delete from public.gtfs_routes where network = ${q(networkKey)};`,
    `delete from public.gtfs_stops where network = ${q(networkKey)};`,
  ];
  const chunk = (rows, n = 500) => Array.from({ length: Math.ceil(rows.length / n) }, (_, i) => rows.slice(i * n, i * n + n));
  for (const part of chunk(data.stops)) {
    out.push(
      "insert into public.gtfs_stops (network, stop_id, name, parent_id, location_type, geom) values\n" +
        part
          .map((s) => `(${q(networkKey)},${q(s.stop_id)},${q(s.name)},${q(s.parent_id)},${s.location_type},'SRID=4326;POINT(${s.lon} ${s.lat})')`)
          .join(",\n") +
        ";",
    );
  }
  for (const r of data.routes) {
    out.push(
      `insert into public.gtfs_routes (network, route_id, short_name, long_name, route_type, color, text_color, shape) values (${q(networkKey)},${q(r.route_id)},${q(r.short_name)},${q(r.long_name)},${r.route_type},${q(r.color)},${q(r.text_color)},${r.shape.length ? `ST_GeomFromText(${q(wktMulti(r.shape))}, 4326)` : "null"});`,
    );
  }
  for (const part of chunk(data.routeStops)) {
    out.push(
      "insert into public.gtfs_route_stops (network, route_id, seq, stop_id) values\n" +
        part.map((s) => `(${q(networkKey)},${q(s.route_id)},${s.seq},${q(s.stop_id)})`).join(",\n") +
        ";",
    );
  }
  // Anti-cheat: official line shapes (see migrations 0006/0007).
  for (const r of data.routes.filter((x) => x.anticheat)) {
    const name = `${net.name} ${r.short_name ?? r.route_id}`;
    out.push(
      `insert into public.transit_operators (name, mode, gtfs_ref, route, idfm_line_id, line_code, line_color, network) values (${q(name)}, 'publicTransit', ${q(r.route_id)}, ST_GeomFromText(${q(wktMulti(r.shape))}, 4326), ${q(`${networkKey}:${r.route_id}`)}, ${q(r.short_name)}, ${q(r.color)}, ${q(net.name)})\n` +
        "on conflict (idfm_line_id) do update set name = excluded.name, route = excluded.route, line_code = excluded.line_code, line_color = excluded.line_color, network = excluded.network;",
    );
  }
  out.push("commit;");
  return out.join("\n") + "\n";
}

async function rest(base, key, path, init = {}) {
  const res = await fetch(`${base}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${await res.text()}`);
}

async function upload(networkKey, data) {
  const base = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!base || !key) throw new Error("SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont requis pour --upload.");
  const net = NETWORKS[networkKey] ?? { name: networkKey };
  const nk = encodeURIComponent(networkKey);
  for (const t of ["gtfs_route_stops", "gtfs_routes", "gtfs_stops"]) await rest(base, key, `${t}?network=eq.${nk}`, { method: "DELETE" });
  const send = async (table, rows, extra = "") => {
    for (let i = 0; i < rows.length; i += 500) {
      await rest(base, key, `${table}${extra}`, { method: "POST", body: JSON.stringify(rows.slice(i, i + 500)), headers: { Prefer: "resolution=merge-duplicates" } });
    }
  };
  await send(
    "gtfs_stops",
    data.stops.map((s) => ({ network: networkKey, stop_id: s.stop_id, name: s.name, parent_id: s.parent_id, location_type: s.location_type, geom: `SRID=4326;POINT(${s.lon} ${s.lat})` })),
  );
  await send(
    "gtfs_routes",
    data.routes.map((r) => ({
      network: networkKey, route_id: r.route_id, short_name: r.short_name, long_name: r.long_name, route_type: r.route_type,
      color: r.color, text_color: r.text_color, shape: r.shape.length ? `SRID=4326;${wktMulti(r.shape)}` : null,
    })),
  );
  await send("gtfs_route_stops", data.routeStops.map((s) => ({ network: networkKey, ...s })));
  await send(
    "transit_operators",
    data.routes.filter((r) => r.anticheat).map((r) => ({
      name: `${net.name} ${r.short_name ?? r.route_id}`, mode: "publicTransit", gtfs_ref: r.route_id,
      route: `SRID=4326;${wktMulti(r.shape)}`, idfm_line_id: `${networkKey}:${r.route_id}`,
      line_code: r.short_name, line_color: r.color, network: net.name,
    })),
    "?on_conflict=idfm_line_id",
  );
}

/** Current GTFS zip URL of a transport.data.gouv.fr dataset. */
async function datasetZipUrl(slug) {
  const res = await fetch(`https://transport.data.gouv.fr/api/datasets/${slug}`);
  if (!res.ok) throw new Error(`transport.data.gouv.fr → ${res.status}`);
  const ds = await res.json();
  const gtfs = (ds.resources ?? []).filter((r) => String(r.format).toUpperCase() === "GTFS");
  const pick = gtfs.find((r) => /current|courant/i.test(`${r.title} ${r.url}`)) ?? gtfs[0];
  if (!pick) throw new Error("Aucune ressource GTFS trouvée dans le jeu de données.");
  return pick.url ?? pick.original_url;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const f = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!f) return null;
    return f.includes("=") ? f.split("=").slice(1).join("=") : (args[args.indexOf(f) + 1] ?? "");
  };
  const networkKey = opt("network") ?? "divia";
  const net = NETWORKS[networkKey];
  if (!net) throw new Error(`Réseau inconnu « ${networkKey} ». Réseaux : ${Object.keys(NETWORKS).join(", ")}`);
  const file = opt("file");
  let zip;
  if (file) zip = readFileSync(resolve(file));
  else {
    const url = await datasetZipUrl(net.dataset);
    console.log(`Téléchargement ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Téléchargement GTFS → ${res.status}`);
    zip = Buffer.from(await res.arrayBuffer());
  }
  const anticheat = (opt("anticheat") ?? "tram").split(",").map((s) => s.trim()).filter(Boolean);
  const data = buildNetwork(unzip(zip), { anticheat });
  console.log(
    `${net.name} : ${data.stops.length} arrêts, ${data.routes.length} lignes, ${data.routeStops.length} arrêts desservis, ` +
      `${data.routes.filter((r) => r.anticheat).length} lignes pour l'anti-triche.`,
  );
  if (args.includes("--upload")) {
    await upload(networkKey, data);
    console.log("Import terminé dans Supabase ✔");
    return;
  }
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const out = resolve(ROOT, opt("out") ?? `supabase/seed/gtfs_${networkKey}.sql`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, toSql(networkKey, data));
  console.log(`SQL écrit : ${out} → exécutez-le dans Supabase › SQL editor.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`Erreur : ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
