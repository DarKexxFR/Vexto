// Run with: npm run test:scripts  (node --test)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildNetwork, eachCsvRow, networkKey, parseCsv, selectDatasets, simplify, toSql, unzip } from "../import-gtfs.mjs";

test("CSV: BOM, quotes, escaped quotes, CRLF, commas inside fields", () => {
  const rows = parseCsv('\uFEFFid,name,desc\r\n1,"Gare, Nord","dit ""la Gare"""\r\n2,Darcy,\n');
  assert.deepEqual(rows, [
    { id: "1", name: "Gare, Nord", desc: 'dit "la Gare"' },
    { id: "2", name: "Darcy", desc: "" },
  ]);
});

test("CSV streaming works across chunk boundaries", () => {
  const lines = ["trip_id,stop_id"];
  for (let i = 0; i < 300_000; i += 1) lines.push(`T${i % 7},S${i}`);
  let n = 0;
  let last = "";
  eachCsvRow(Buffer.from(lines.join("\n")), (get) => {
    n += 1;
    last = get("stop_id");
  });
  assert.equal(n, 300_000);
  assert.equal(last, "S299999");
});

test("Douglas-Peucker keeps the shape, drops collinear points", () => {
  const line = [[0, 0], [0.5, 0.0000001], [1, 0], [1, 1]];
  assert.deepEqual(simplify(line, 0.00005), [[0, 0], [1, 0], [1, 1]]);
  assert.equal(simplify([[0, 0], [1, 1]]).length, 2);
});

test("Divia fixture: stops, lines, longest trip, simplified shapes, anti-cheat trams", () => {
  const zip = readFileSync(new URL("../../supabase/tests/fixtures/divia_gtfs.zip", import.meta.url));
  const data = buildNetwork(unzip(zip));
  assert.equal(data.stops.length, 8);
  assert.deepEqual(data.routes.map((r) => [r.route_id, r.anticheat]), [["T1", true], ["L3", false]]);
  assert.deepEqual(
    data.routeStops.filter((s) => s.route_id === "T1").map((s) => s.stop_id),
    ["FOCH-A", "DARCY-1", "REPU-1", "QUET-1"],
  );
  const sql = toSql({ network: "divia", name: "Divia", dataset: "gtfs-diviamobilites", rtUrls: ["https://rt"] }, data);
  assert.match(sql, /insert into public\.gtfs_networks .*array\['https:\/\/rt'\]/);
  assert.match(sql, /select public\.gtfs_refresh_network\('divia'\);/);
});

test("catalogue: networks with real time, Île-de-France excluded, aliases kept", () => {
  const catalogue = [
    { slug: "gtfs-diviamobilites", title: "Réseau urbain DiviaMobilités", type: "public-transit",
      resources: [
        { format: "GTFS", url: "https://x/divia.zip" },
        { format: "gtfs-rt", url: "https://proxy/divia-dijon-gtfs-rt-trip-update" },
        { format: "gtfs-rt", url: "https://proxy/divia-dijon-gtfs-rt-vehicle-position" },
      ] },
    { slug: "tisseo-offre-de-transport-gtfs", title: "Tisséo", type: "public-transit",
      resources: [{ format: "GTFS", url: "https://x/tisseo.zip" }, { format: "gtfs-rt", url: "https://x/tisseo-rt", features: ["trip_updates", "service_alerts"] }] },
    { slug: "petit-reseau-sans-temps-reel", title: "Bus de Village", type: "public-transit", resources: [{ format: "GTFS", url: "https://x/v.zip" }] },
    { slug: "ile-de-france-mobilites-gtfs", title: "IDFM", type: "public-transit",
      resources: [{ format: "GTFS", url: "https://x/idfm.zip" }, { format: "gtfs-rt", url: "https://x/idfm-rt" }] },
    { slug: "velos-libre-service", title: "Vélos", type: "bike-scooter-sharing", resources: [{ format: "gbfs", url: "https://x" }] },
    { slug: "reseau-a-deux-gtfs", title: "Deux GTFS", type: "public-transit",
      resources: [{ format: "GTFS", url: "https://x/a.zip" }, { format: "GTFS", url: "https://x/b.zip", is_available: true }, { format: "gtfs-rt", url: "https://x/rt" }] },
    { slug: "rt-indisponible", title: "Panne", type: "public-transit",
      resources: [{ format: "GTFS", url: "https://x/p.zip" }, { format: "gtfs-rt", url: "https://x/prt", is_available: false }] },
  ];
  const sel = selectDatasets(catalogue);
  assert.deepEqual(sel.map((s) => s.network), ["divia", "tisseo-offre-de-transport-gtfs", "reseau-a-deux-gtfs", "reseau-a-deux-gtfs-2"]);
  assert.deepEqual(sel[0].rtUrls, ["https://proxy/divia-dijon-gtfs-rt-trip-update"]);
  assert.equal(sel[0].name, "Divia");
  assert.equal(selectDatasets(catalogue, { includeStatic: true }).some((s) => s.dataset === "petit-reseau-sans-temps-reel"), true);
  assert.deepEqual(selectDatasets(catalogue, { only: ["tisseo-offre-de-transport-gtfs"] }).map((s) => s.network), ["tisseo-offre-de-transport-gtfs"]);
  assert.equal(networkKey("Réseau TCL (Lyon)"), "r-seau-tcl-lyon");
});
