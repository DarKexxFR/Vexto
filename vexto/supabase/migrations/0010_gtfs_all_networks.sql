-- Vexto 0010 — every French local network with open real-time data.
--
-- scripts/import-gtfs.mjs --all reads the national catalogue
-- (transport.data.gouv.fr), imports each network publishing GTFS-RT into the
-- gtfs_* tables of migration 0008 (one `network` key per network) and lists
-- it here with its live feeds. The "transit" Edge Function then finds the
-- network around the user and reads its GTFS-RT directly.

create table if not exists public.gtfs_networks (
  network      text primary key,
  name         text not null,
  dataset      text,
  -- GTFS-RT feeds (trip updates and/or service alerts) of the network.
  rt_urls      text[] not null default '{}',
  stops_count  integer not null default 0,
  -- Convex hull of the stops: quick "which networks are around here".
  hull         geometry(Geometry, 4326),
  imported_at  timestamptz not null default now()
);
create index if not exists idx_gtfs_networks_hull on public.gtfs_networks using gist (hull);

alter table public.gtfs_networks enable row level security;
drop policy if exists "gtfs_networks_read" on public.gtfs_networks;
create policy "gtfs_networks_read" on public.gtfs_networks for select to authenticated using (true);
revoke all on public.gtfs_networks from anon, authenticated;
grant select on public.gtfs_networks to authenticated;

-- Divia, imported with 0008, keeps working under the new model.
insert into public.gtfs_networks (network, name, dataset, rt_urls)
values ('divia', 'Divia', 'gtfs-diviamobilites',
        array['https://proxy.transport.data.gouv.fr/resource/divia-dijon-gtfs-rt-trip-update'])
on conflict (network) do nothing;

-- Recompute the hull / count after an import (service role only).
create or replace function public.gtfs_refresh_network(p_network text)
returns void
language sql
security definer
set search_path = public, extensions
as $$
  update public.gtfs_networks n
     set stops_count = s.c,
         hull = s.h,
         imported_at = now()
    from (
      select count(*)::int as c, ST_ConvexHull(ST_Collect(geom::geometry)) as h
      from public.gtfs_stops where network = p_network
    ) s
   where n.network = p_network;
$$;
revoke all on function public.gtfs_refresh_network(text) from public, anon, authenticated;

-- Networks around a point (within p_km of their stops' hull), nearest first.
create or replace function public.gtfs_networks_near(p_lon double precision, p_lat double precision, p_km double precision default 15)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  with here as (select ST_SetSRID(ST_MakePoint(p_lon, p_lat), 4326) as g)
  select coalesce(json_agg(x order by x.distance), '[]'::json)
  from (
    select n.network, n.name, ST_Distance(n.hull::geography, here.g::geography) as distance
    from public.gtfs_networks n, here
    where n.hull is not null
      and n.hull && ST_Expand(here.g, p_km / 80.0)
      and ST_DWithin(n.hull::geography, here.g::geography, p_km * 1000)
    order by 3
    limit 4
  ) x;
$$;

-- Stop areas of every network around a point, nearest first:
-- [{network, id, name, lon, lat, distance}].
create or replace function public.gtfs_nearby_any(
  p_lon double precision,
  p_lat double precision,
  p_radius integer default 600
)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  with here as (select ST_SetSRID(ST_MakePoint(p_lon, p_lat), 4326)::geography as g),
  s as (
    select st.network,
           public.gtfs_area_id(st.parent_id, st.name) as id,
           coalesce(p.name, st.name) as name,
           ST_X(st.geom::geometry) as lon,
           ST_Y(st.geom::geometry) as lat,
           ST_Distance(st.geom, here.g) as d
    from public.gtfs_stops st
    cross join here
    left join public.gtfs_stops p on p.network = st.network and p.stop_id = st.parent_id
    where st.location_type = 0
      and ST_DWithin(st.geom, here.g, least(greatest(p_radius, 50), 3000))
  ),
  a as (
    select network, id, min(name) as name, avg(lon) as lon, avg(lat) as lat, min(d) as distance
    from s group by network, id order by min(d) limit 15
  )
  select coalesce(json_agg(a order by a.distance), '[]'::json) from a;
$$;

-- Search lines and stops in the networks around a point:
-- [{network, name, lines: [...], areas: [...]}].
create or replace function public.gtfs_search_near(p_lon double precision, p_lat double precision, p_q text)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(json_agg(json_build_object(
           'network', n->>'network', 'name', n->>'name',
           'lines', public.gtfs_search(n->>'network', p_q)->'lines',
           'areas', public.gtfs_search(n->>'network', p_q)->'areas')), '[]'::json)
  from json_array_elements(public.gtfs_networks_near(p_lon, p_lat, 20)) n;
$$;

-- Name and live feeds of a network.
create or replace function public.gtfs_network(p_network text)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select json_build_object('network', network, 'name', name, 'rt_urls', rt_urls)
  from public.gtfs_networks where network = p_network;
$$;

revoke all on function public.gtfs_networks_near(double precision, double precision, double precision) from public, anon;
revoke all on function public.gtfs_nearby_any(double precision, double precision, integer) from public, anon;
revoke all on function public.gtfs_search_near(double precision, double precision, text) from public, anon;
revoke all on function public.gtfs_network(text) from public, anon;
grant execute on function public.gtfs_networks_near(double precision, double precision, double precision) to authenticated;
grant execute on function public.gtfs_nearby_any(double precision, double precision, integer) to authenticated;
grant execute on function public.gtfs_search_near(double precision, double precision, text) to authenticated;
grant execute on function public.gtfs_network(text) to authenticated;

select public.gtfs_refresh_network('divia');
