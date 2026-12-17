-- Vexto 0008 — local transit networks read straight from their official open
-- data (GTFS + GTFS-RT), starting with Divia (Dijon Métropole).
--
-- Static reference data (stops, lines, line shapes, stops served by each line)
-- is imported once with `node scripts/import-gtfs.mjs --network=divia`
-- (see README). Real-time departures are read live from the network's
-- GTFS-RT feed by the "transit" Edge Function, which calls the functions
-- below to resolve stop areas, line names and terminus names.

create table if not exists public.gtfs_stops (
  network        text not null,
  stop_id        text not null,
  name           text not null,
  parent_id      text,
  -- GTFS location_type: 0 = stop / platform, 1 = station
  location_type  smallint not null default 0,
  geom           geography(Point, 4326) not null,
  primary key (network, stop_id)
);
create index if not exists idx_gtfs_stops_geom on public.gtfs_stops using gist (geom);
create index if not exists idx_gtfs_stops_parent on public.gtfs_stops (network, parent_id);
create index if not exists idx_gtfs_stops_name on public.gtfs_stops (network, lower(name));

create table if not exists public.gtfs_routes (
  network     text not null,
  route_id    text not null,
  short_name  text,
  long_name   text,
  -- GTFS route_type: 0 tram, 1 metro, 2 rail, 3 bus, 4 ferry, 5-7 cable…
  route_type  smallint not null default 3,
  color       text,
  text_color  text,
  -- All shapes of the line (both directions, branches).
  shape       geometry(MultiLineString, 4326),
  primary key (network, route_id)
);

-- Stops served by each line, in order along its longest trip.
create table if not exists public.gtfs_route_stops (
  network   text not null,
  route_id  text not null,
  seq       integer not null,
  stop_id   text not null,
  primary key (network, route_id, seq)
);

alter table public.gtfs_stops enable row level security;
alter table public.gtfs_routes enable row level security;
alter table public.gtfs_route_stops enable row level security;

drop policy if exists "gtfs_stops_read" on public.gtfs_stops;
create policy "gtfs_stops_read" on public.gtfs_stops for select to authenticated using (true);
drop policy if exists "gtfs_routes_read" on public.gtfs_routes;
create policy "gtfs_routes_read" on public.gtfs_routes for select to authenticated using (true);
drop policy if exists "gtfs_route_stops_read" on public.gtfs_route_stops;
create policy "gtfs_route_stops_read" on public.gtfs_route_stops for select to authenticated using (true);

revoke all on public.gtfs_stops, public.gtfs_routes, public.gtfs_route_stops from anon, authenticated;
grant select on public.gtfs_stops, public.gtfs_routes, public.gtfs_route_stops to authenticated;

-- A "stop area" groups the platforms of one stop: their parent station when
-- the network publishes stations, otherwise every platform with the same name
-- (id "n:<lower name>").
create or replace function public.gtfs_area_id(p_parent text, p_name text)
returns text
language sql
immutable
as $$
  select coalesce(nullif(p_parent, ''), 'n:' || lower(p_name));
$$;

-- Stop areas around a point, nearest first: [{id, name, lon, lat, distance}].
create or replace function public.gtfs_nearby(
  p_network text,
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
    select public.gtfs_area_id(st.parent_id, st.name) as id,
           coalesce(p.name, st.name) as name,
           ST_X(st.geom::geometry) as lon,
           ST_Y(st.geom::geometry) as lat,
           ST_Distance(st.geom, here.g) as d
    from public.gtfs_stops st
    cross join here
    left join public.gtfs_stops p on p.network = st.network and p.stop_id = st.parent_id
    where st.network = p_network
      and st.location_type = 0
      and ST_DWithin(st.geom, here.g, least(greatest(p_radius, 50), 3000))
  ),
  a as (
    select id, min(name) as name, avg(lon) as lon, avg(lat) as lat, min(d) as distance
    from s group by id order by min(d) limit 15
  )
  select coalesce(json_agg(a order by a.distance), '[]'::json) from a;
$$;

-- Platforms (stop_ids) of a stop area.
create or replace function public.gtfs_area_stops(p_network text, p_area_id text)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(json_agg(stop_id), '[]'::json)
  from public.gtfs_stops
  where network = p_network
    and location_type = 0
    and public.gtfs_area_id(parent_id, name) = p_area_id;
$$;

-- {stop_id: name} for a list of stops (terminus names of real-time trips).
create or replace function public.gtfs_stop_names(p_network text, p_ids text[])
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(json_object_agg(st.stop_id, coalesce(p.name, st.name)), '{}'::json)
  from public.gtfs_stops st
  left join public.gtfs_stops p on p.network = st.network and p.stop_id = st.parent_id
  where st.network = p_network and st.stop_id = any (p_ids);
$$;

-- {route_id: {short_name, long_name, route_type, color, text_color}}.
create or replace function public.gtfs_routes_info(p_network text, p_ids text[] default null)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(json_object_agg(route_id, json_build_object(
    'short_name', short_name, 'long_name', long_name, 'route_type', route_type,
    'color', color, 'text_color', text_color)), '{}'::json)
  from public.gtfs_routes
  where network = p_network and (p_ids is null or route_id = any (p_ids));
$$;

-- Lines and stop areas matching a query: {lines: [...], areas: [...]}.
create or replace function public.gtfs_search(p_network text, p_q text)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  with q as (select lower(trim(p_q)) as v),
  l as (
    select r.route_id as id, r.short_name, r.long_name, r.route_type, r.color, r.text_color
    from public.gtfs_routes r, q
    where r.network = p_network
      and (lower(r.short_name) = q.v
           or lower(r.short_name) like q.v || '%'
           or lower(coalesce(r.long_name, '')) like '%' || q.v || '%'
           or lower(coalesce(r.short_name, '') || ' ' || coalesce(r.long_name, '')) like '%' || q.v || '%')
    order by (lower(r.short_name) = q.v) desc, length(r.short_name), r.short_name
    limit 8
  ),
  a as (
    select public.gtfs_area_id(st.parent_id, st.name) as id,
           min(coalesce(p.name, st.name)) as name,
           avg(ST_X(st.geom::geometry)) as lon,
           avg(ST_Y(st.geom::geometry)) as lat
    from public.gtfs_stops st
    left join public.gtfs_stops p on p.network = st.network and p.stop_id = st.parent_id
    cross join q
    where st.network = p_network and st.location_type = 0
      and lower(coalesce(p.name, st.name)) like '%' || q.v || '%'
    group by 1
    order by min(coalesce(p.name, st.name))
    limit 10
  )
  select json_build_object(
    'lines', coalesce((select json_agg(l) from l), '[]'::json),
    'areas', coalesce((select json_agg(a) from a), '[]'::json));
$$;

-- One line with its shape (GeoJSON) and ordered stop areas.
create or replace function public.gtfs_line(p_network text, p_route_id text)
returns json
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select json_build_object(
    'route', json_build_object(
      'id', r.route_id, 'short_name', r.short_name, 'long_name', r.long_name,
      'route_type', r.route_type, 'color', r.color, 'text_color', r.text_color,
      'shape', case when r.shape is null then null else ST_AsGeoJSON(r.shape)::json end),
    'stops', coalesce((
      select json_agg(json_build_object('id', x.area_id, 'name', x.name, 'lon', x.lon, 'lat', x.lat) order by x.seq)
      from (
        select rs.seq,
               public.gtfs_area_id(st.parent_id, st.name) as area_id,
               coalesce(p.name, st.name) as name,
               ST_X(st.geom::geometry) as lon,
               ST_Y(st.geom::geometry) as lat
        from public.gtfs_route_stops rs
        join public.gtfs_stops st on st.network = rs.network and st.stop_id = rs.stop_id
        left join public.gtfs_stops p on p.network = st.network and p.stop_id = st.parent_id
        where rs.network = r.network and rs.route_id = r.route_id
      ) x), '[]'::json))
  from public.gtfs_routes r
  where r.network = p_network and r.route_id = p_route_id;
$$;

revoke all on function public.gtfs_nearby(text, double precision, double precision, integer) from public, anon;
revoke all on function public.gtfs_area_stops(text, text) from public, anon;
revoke all on function public.gtfs_stop_names(text, text[]) from public, anon;
revoke all on function public.gtfs_routes_info(text, text[]) from public, anon;
revoke all on function public.gtfs_search(text, text) from public, anon;
revoke all on function public.gtfs_line(text, text) from public, anon;
grant execute on function public.gtfs_nearby(text, double precision, double precision, integer) to authenticated;
grant execute on function public.gtfs_area_stops(text, text) to authenticated;
grant execute on function public.gtfs_stop_names(text, text[]) to authenticated;
grant execute on function public.gtfs_routes_info(text, text[]) to authenticated;
grant execute on function public.gtfs_search(text, text) to authenticated;
grant execute on function public.gtfs_line(text, text) to authenticated;
