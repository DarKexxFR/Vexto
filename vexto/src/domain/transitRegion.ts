import type { LngLat } from "@/domain/navigation";

/**
 * Data source behind a transit result. Mirrors the "transit" Edge Function:
 * IDFM PRIM in Île-de-France; elsewhere the local network's open data
 * ("gtfs": Divia, Tisséo, TCL… ids "gtfs|<network>|<id>") or SNCF. "divia" is
 * the older Divia-only region, kept so saved favourites still work.
 */
export type TransitRegion = "idfm" | "sncf" | "gtfs" | "divia";

export const isRegion = (r: unknown): r is TransitRegion =>
  r === "idfm" || r === "sncf" || r === "gtfs" || r === "divia";

/** Best guess before the server answers: PRIM in Île-de-France, else the local network. */
export function regionAt([lon, lat]: LngLat): TransitRegion {
  if (lon >= 1.4 && lon <= 3.6 && lat >= 48.1 && lat <= 49.25) return "idfm";
  return "gtfs";
}

/**
 * Stop / line ids carry their source so later calls go to the right API.
 * IDFM ids stay unchanged (saved favourites keep working); others become
 * "sncf|stop_area:SNCF:87713040".
 */
export function tagId(region: TransitRegion, id: string): string {
  const bar = id.indexOf("|");
  const alreadyTagged = bar > 0 && isRegion(id.slice(0, bar));
  return region === "idfm" || alreadyTagged ? id : `${region}|${id}`;
}

export function untagId(tagged: string): { region: TransitRegion; id: string } {
  const bar = tagged.indexOf("|");
  if (bar > 0) {
    const region = tagged.slice(0, bar);
    if (isRegion(region)) return { region, id: tagged.slice(bar + 1) };
  }
  return { region: "idfm", id: tagged };
}
