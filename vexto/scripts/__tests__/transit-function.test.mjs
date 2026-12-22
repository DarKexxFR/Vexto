// Tests of the "transit" Edge Function (Deno) under Node: fake Deno globals,
// mocked fetch (PRIM, SNCF, database RPCs, GTFS-RT feeds). Run: npm run test:scripts
import assert from "node:assert/strict";
import { test } from "node:test";

// --- tiny protobuf encoder for GTFS-RT fixtures ---
const varint = (n) => { n = BigInt.asUintN(64, BigInt(n)); const out = []; do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const fv = (no, v) => [...varint((no << 3) | 0), ...varint(v)];
const fb = (no, bytes) => [...varint((no << 3) | 2), ...varint(bytes.length), ...bytes];
const fs = (no, s) => fb(no, [...new TextEncoder().encode(s)]);
const now = Math.floor(Date.now() / 1000);
const stu = (stopId, t, delay) => fb(2, [...fb(3, [...fv(1, delay), ...fv(2, t)]), ...fs(4, stopId)]);
const trip = (id, routeId, stus) => fb(2, [...fs(1, id), ...fb(3, [...fb(1, [...fs(1, id), ...(routeId ? fs(5, routeId) : [])]), ...stus.flat()])]);
const alert = (id, route, title) => fb(2, [...fs(1, id), ...fb(5, [
  ...fb(1, [...fv(1, now - 600), ...fv(2, now + 3600)]),
  ...fb(5, fs(2, route)),
  ...fv(7, 3),
  ...fb(10, fb(1, [...fs(1, title), ...fs(2, "fr")])),
  ...fb(11, fb(1, [...fs(1, "Détails de l'incident."), ...fs(2, "fr")])),
])]);
const header = fb(1, [...fs(1, "2.0"), ...fv(3, now)]);
const DIVIA_FEED = new Uint8Array([
  ...header,
  ...trip("T1-a", "T1", [stu("FOCH-A", now + 60, 0), stu("DARCY-1", now + 240, 120), stu("REPU-1", now + 420, 120), stu("QUET-1", now + 1200, 60)]),
  ...trip("T1-b", "T1", [stu("DARCY-1", now + 900, 0), stu("QUET-1", now + 1800, 0)]),
  ...trip("L3-a", "L3", [stu("DARCY-2", now + 480, -60), stu("UNIV-1", now + 1300, 0)]),
  ...trip("L3-old", "L3", [stu("DARCY-2", now - 600, 0), stu("UNIV-1", now + 100, 0)]),
  ...trip("X-noroute", "", [stu("DARCY-1", now + 300, 0)]),
  ...alert("A1", "T1", "T1 : trafic ralenti"),
]);
const TISSEO_TU = new Uint8Array([...header, ...trip("A-1", "A", [stu("CAP-1", now + 120, 30), stu("MAT-1", now + 400, 30)])]);
const TISSEO_ALERTS = new Uint8Array([...header, ...alert("X", "A", "Métro A : travaux ce soir")]);

const calls = [];
let handler;
globalThis.Deno = {
  env: { get: (k) => ({ SUPABASE_URL: "https://db.test", SUPABASE_ANON_KEY: "anon", PRIM_API_KEY: "prim-k", SNCF_API_KEY: "sncf-k" })[k] },
  serve: (h) => { handler = h; },
};
let dbDown = false;
const NETS = {
  divia: { network: "divia", name: "Divia", rt_urls: ["https://rt/divia"] },
  tisseo: { network: "tisseo", name: "Tisséo", rt_urls: ["https://rt/tisseo-tu", "https://rt/tisseo-alerts", "https://rt/broken"] },
};
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const body = init?.body ? JSON.parse(init.body) : null;
  calls.push({ url: u, auth: init?.headers?.Authorization, apikey: init?.headers?.apikey, body });
  if (u === "https://rt/divia") return new Response(DIVIA_FEED);
  if (u === "https://rt/tisseo-tu") return new Response(TISSEO_TU);
  if (u === "https://rt/tisseo-alerts") return new Response(TISSEO_ALERTS);
  if (u === "https://rt/broken") return new Response("down", { status: 503 });
  if (u.startsWith("https://db.test/rest/v1/rpc/")) {
    if (dbDown) return new Response("{}", { status: 404 });
    const fn = u.split("/").pop();
    const net = body?.p_network;
    if (fn === "gtfs_network") return Response.json(NETS[net] ?? null);
    if (fn === "gtfs_nearby_any") {
      if (body.p_lon > 4.8 && body.p_lon < 5.3 && body.p_lat > 47) return Response.json([{ network: "divia", id: "SA:DARCY", name: "Darcy", lon: 5.0346, lat: 47.3226, distance: 6.7 }, { network: "divia", id: "n:foch gare", name: "Foch Gare", lon: 5.0286, lat: 47.3238, distance: 468.8 }]);
      if (body.p_lon > 1.3 && body.p_lon < 1.6) return Response.json([{ network: "tisseo", id: "n:capitole", name: "Capitole", lon: 1.444, lat: 43.6045, distance: 12 }]);
      return Response.json([]);
    }
    if (fn === "gtfs_area_stops") return Response.json(net === "divia" ? (body.p_area_id === "SA:DARCY" ? ["DARCY-1", "DARCY-2"] : ["FOCH-A"]) : ["CAP-1", "CAP-2"]);
    if (fn === "gtfs_routes_info") return Response.json(net === "divia"
      ? { T1: { short_name: "T1", route_type: 0, color: "C2007F", text_color: "FFFFFF" }, L3: { short_name: "L3", route_type: 3, color: "F0A500", text_color: "000000" } }
      : { A: { short_name: "A", route_type: 1, color: "E3001B", text_color: "FFFFFF" } });
    if (fn === "gtfs_stop_names") return Response.json({ "QUET-1": "Quetigny Centre", "UNIV-1": "Université", "MAT-1": "Matabiau" });
    if (fn === "gtfs_search_near") return Response.json([{ network: "tisseo", name: "Tisséo", lines: [{ id: "A", short_name: "A", long_name: "Basso Cambo - Balma", route_type: 1, color: "E3001B", text_color: "FFFFFF" }], areas: [{ id: "n:capitole", name: "Capitole", lon: 1.444, lat: 43.6 }] }]);
    if (fn === "gtfs_line") return Response.json({ route: { id: "A", short_name: "A", route_type: 1, color: "E3001B", shape: { type: "MultiLineString", coordinates: [[[1.44, 43.6], [1.45, 43.61]]] } }, stops: [{ id: "n:capitole", name: "Capitole", lon: 1.444, lat: 43.6 }, { id: "n:capitole", name: "Capitole", lon: 1.444, lat: 43.6 }, { id: "n:matabiau", name: "Matabiau", lon: 1.45, lat: 43.61 }] });
    return new Response("{}", { status: 404 });
  }
  if (u.includes("prim.iledefrance-mobilites.fr") || u.includes("api.sncf.com")) {
    if (u.includes("pt_objects")) return Response.json({ pt_objects: [{ embedded_type: "stop_area", stop_area: { id: u.includes("sncf") ? "stop_area:SNCF:1" : "stop_area:IDFM:1", name: "Gare" } }] });
    return Response.json({ ok: true });
  }
  return new Response("{}", { status: 404 });
};
await import("../../supabase/functions/transit/index.ts");
const post = async (body) => {
  const r = await handler(new Request("https://x/functions/v1/transit", { method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer user-jwt", apikey: "sb_publishable_x" } }));
  return { status: r.status, json: await r.json() };
};
const lastCall = (pred) => [...calls].reverse().find(pred);

test("Île-de-France stays on PRIM, journeys elsewhere on SNCF", async () => {
  let r = await post({ action: "journeys", from: [2.3522, 48.8566], to: [2.3735, 48.8448] });
  assert.equal(r.json.vexto_region, "idfm");
  assert.match(calls.at(-1).url, /^https:\/\/prim\.iledefrance-mobilites\.fr\/marketplace\/v2\/navitia\/journeys\?/);
  r = await post({ action: "journeys", from: [5.0346, 47.3226], to: [1.444, 43.6045] });
  assert.equal(r.json.vexto_region, "sncf");
  r = await post({ action: "nearby", at: [2.35, 48.85] });
  assert.equal(r.json.vexto_region, "idfm");
});

test("nearby outside Île-de-France: the local network found in the database", async () => {
  let r = await post({ action: "nearby", at: [1.4441, 43.6045] });
  assert.equal(r.json.vexto_region, "gtfs");
  assert.equal(r.json.vexto_network, "Tisséo");
  assert.equal(r.json.places_nearby[0].stop_area.id, "tisseo|n:capitole");
  const rpc = lastCall((c) => c.url.endsWith("/rpc/gtfs_nearby_any"));
  assert.equal(rpc.auth, "Bearer user-jwt");
  assert.equal(rpc.apikey, "sb_publishable_x");
  r = await post({ action: "nearby", at: [5.0346, 47.3226] });
  assert.equal(r.json.places_nearby[0].id, "divia|SA:DARCY");
  r = await post({ action: "nearby", at: [4.8357, 45.764] }); // no imported network → SNCF stations
  assert.equal(r.json.vexto_region, "sncf");
  assert.match(calls.at(-1).url, /api\.sncf\.com.*places_nearby.*distance=3000/);
});

test("departures from the network's GTFS-RT feeds (several feeds, one down)", async () => {
  const r = await post({ action: "departures", stopAreaId: "tisseo|n:capitole", region: "gtfs" });
  assert.equal(r.status, 200);
  assert.equal(r.json.vexto_realtime, true);
  assert.equal(r.json.departures.length, 1);
  const d = r.json.departures[0].display_informations;
  assert.deepEqual([d.code, d.commercial_mode, d.direction, d.network, d.links[0].id], ["A", "Métro", "Matabiau", "Tisséo", "tisseo|A"]);
  assert.equal(r.json.disruptions.length, 1);
  assert.equal(r.json.disruptions[0].impacted_objects[0].pt_object.id, "tisseo|A");
});

test("Divia: legacy region and new ids give the same departures", async () => {
  const a = await post({ action: "departures", stopAreaId: "SA:DARCY", region: "divia" });
  const b = await post({ action: "departures", stopAreaId: "divia|SA:DARCY", region: "gtfs" });
  for (const r of [a, b]) {
    assert.equal(r.json.departures.length, 3); // past, terminus and route-less entries skipped
    assert.deepEqual(r.json.departures.map((x) => x.display_informations.code), ["T1", "L3", "T1"]);
    assert.equal(r.json.departures[0].display_informations.direction, "Quetigny Centre");
    const t = r.json.departures[0].stop_date_time;
    assert.notEqual(t.departure_date_time, t.base_departure_date_time); // +2 min delay
    assert.match(t.departure_date_time, /^\d{8}T\d{6}$/);
    assert.equal(r.json.disruptions[0].severity.effect, "SIGNIFICANT_DELAYS");
  }
  const feeds = calls.filter((c) => c.url === "https://rt/divia").length;
  assert.equal(feeds, 1, "GTFS-RT feed cached a few seconds");
});

test("search near the user: local network first, plus SNCF", async () => {
  const r = await post({ action: "search", q: "capi", near: [1.445, 43.605] });
  assert.equal(r.json.results[0].region, "gtfs");
  const objs = r.json.results[0].data.pt_objects;
  assert.equal(objs[0].line.id, "tisseo|A");
  assert.equal(objs[0].line.network.name, "Tisséo");
  assert.equal(objs[1].stop_area.id, "tisseo|n:capitole");
  assert.ok(r.json.results.some((x) => x.region === "sncf"));
  const paris = await post({ action: "search", q: "gare", near: [2.35, 48.85] });
  assert.deepEqual(paris.json.results.map((x) => x.region), ["idfm", "sncf"]);
});

test("line detail from the database, stop areas deduplicated", async () => {
  const r = await post({ action: "line", lineId: "tisseo|A", region: "gtfs" });
  assert.equal(r.json.line.lines[0].geojson.type, "MultiLineString");
  assert.deepEqual(r.json.stops.stop_areas.map((s) => s.id), ["tisseo|n:capitole", "tisseo|n:matabiau"]);
});

test("bad ids refused, missing import reported", async () => {
  assert.equal((await post({ action: "departures", stopAreaId: "no-bar", region: "gtfs" })).status, 400);
  assert.equal((await post({ action: "departures", stopAreaId: "tisseo|", region: "gtfs" })).status, 400);
  dbDown = true;
  const r = await post({ action: "departures", stopAreaId: "nouveau|x", region: "gtfs" });
  assert.equal(r.status, 503);
  assert.equal(r.json.error, "network_not_imported");
  dbDown = false;
});
