\set ON_ERROR_STOP 1
-- Seed twice: the import must stay idempotent.
\i :seed
\i :seed

set role authenticated;
select set_config('request.jwt.claim.sub', 'cccccccc-0000-4000-8000-000000000003', false);
do $$
declare
  j json;
begin
  if (select count(*) from public.gtfs_stops where network = 'divia') <> 8 then
    raise exception 'FAIL: stops not imported once';
  end if;

  -- Near Darcy: the station groups its two platforms; Foch Gare groups by name.
  j := public.gtfs_nearby('divia', 5.0346, 47.3226, 900);
  if json_array_length(j) <> 3 or j->0->>'id' <> 'SA:DARCY' or j->0->>'name' <> 'Darcy' then
    raise exception 'FAIL: nearby areas %', j;
  end if;
  if j->1->>'id' <> 'n:foch gare' then raise exception 'FAIL: name-grouped area %', j->1; end if;
  raise notice 'ok  nearby stop areas (station + same-name platforms)';

  j := public.gtfs_area_stops('divia', 'SA:DARCY');
  if json_array_length(j) <> 2 then raise exception 'FAIL: Darcy platforms %', j; end if;
  j := public.gtfs_area_stops('divia', 'n:foch gare');
  if json_array_length(j) <> 2 then raise exception 'FAIL: Foch Gare platforms %', j; end if;
  raise notice 'ok  platforms of a stop area';

  j := public.gtfs_stop_names('divia', array['QUET-1', 'DARCY-2']);
  if j->>'QUET-1' <> 'Quetigny Centre' or j->>'DARCY-2' <> 'Darcy' then raise exception 'FAIL: stop names %', j; end if;
  j := public.gtfs_routes_info('divia', array['T1']);
  if j->'T1'->>'color' <> 'C2007F' or (j->'T1'->>'route_type')::int <> 0 then raise exception 'FAIL: route info %', j; end if;
  raise notice 'ok  stop and line names';

  j := public.gtfs_search('divia', 't1');
  if json_array_length(j->'lines') <> 1 or j->'lines'->0->>'id' <> 'T1' then raise exception 'FAIL: search line %', j; end if;
  j := public.gtfs_search('divia', 'univ');
  if json_array_length(j->'areas') <> 1 or j->'areas'->0->>'name' <> 'Université' then raise exception 'FAIL: search stop %', j; end if;
  raise notice 'ok  search lines and stops';

  j := public.gtfs_line('divia', 'T1');
  if json_array_length(j->'stops') <> 4 or j->'stops'->0->>'name' <> 'Foch Gare' or j->'stops'->3->>'name' <> 'Quetigny Centre'
     or j->'route'->'shape'->>'type' <> 'MultiLineString' then
    raise exception 'FAIL: line detail %', j;
  end if;
  raise notice 'ok  line detail: shape + ordered stops (longest trip)';
end $$;

-- Tram T1 joined the anti-cheat; bus L3 did not.
do $$ declare t public.trips; t1 uuid; begin
  select id into t1 from public.transit_operators where idfm_line_id = 'divia:T1';
  if t1 is null or exists (select 1 from public.transit_operators where idfm_line_id = 'divia:L3') then
    raise exception 'FAIL: anti-cheat lines';
  end if;
  insert into public.trips (user_id, mode, distance_km, gps_track, started_at, ended_at)
  values (auth.uid(), 'publicTransit', 6,
          ST_GeomFromText('LINESTRING(5.0346 47.3226, 5.0446 47.3263, 5.06 47.3235, 5.08 47.32, 5.095 47.3178, 5.107 47.316)', 4326),
          now() - interval '14 minutes', now())
  returning * into t;
  t := public.verify_trip(t.id);
  if t.status <> 'verified' or t.transit_operator_id is distinct from t1 then
    raise exception 'FAIL: tram T1 trip not verified (% / %)', t.status, t.rejection_reason;
  end if;
  raise notice 'ok  Divia tram trip verified against the official T1 shape';
end $$;
reset role;

-- Anonymous users cannot read the network.
set role anon;
do $$ begin
  begin
    perform public.gtfs_nearby('divia', 5.0346, 47.3226, 700);
    raise exception 'FAIL: anon called gtfs_nearby';
  exception when insufficient_privilege then raise notice 'ok  anon cannot query the network'; end;
end $$;
reset role;
select 'ALL GTFS TESTS PASSED' as result;
