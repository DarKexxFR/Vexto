\set ON_ERROR_STOP 1
-- A second network (Toulouse) next to Divia: lookups must pick the right one.
\i :seed
\i :seed

set role authenticated;
select set_config('request.jwt.claim.sub', 'cccccccc-0000-4000-8000-000000000003', false);
do $$
declare j json;
begin
  j := public.gtfs_network('tisseo');
  if j->>'name' <> 'tisseo' or j->'rt_urls'->>0 <> 'https://rt.example/tisseo' then raise exception 'FAIL: network row %', j; end if;
  if (select stops_count from public.gtfs_networks where network = 'tisseo') <> 4 then raise exception 'FAIL: hull/count not refreshed'; end if;
  raise notice 'ok  network listed with its real-time feeds and hull';

  j := public.gtfs_networks_near(1.445, 43.605);
  if json_array_length(j) <> 1 or j->0->>'network' <> 'tisseo' then raise exception 'FAIL: networks near Toulouse %', j; end if;
  j := public.gtfs_networks_near(5.04, 47.32);
  if json_array_length(j) <> 1 or j->0->>'network' <> 'divia' then raise exception 'FAIL: networks near Dijon %', j; end if;
  j := public.gtfs_networks_near(2.35, 48.85);
  if json_array_length(j) <> 0 then raise exception 'FAIL: network found in Paris %', j; end if;
  raise notice 'ok  networks found by position (Toulouse, Dijon, none in Paris)';

  j := public.gtfs_nearby_any(1.4441, 43.6045, 600);
  if j->0->>'network' <> 'tisseo' or j->0->>'name' <> 'Capitole' or j->0->>'id' <> 'n:capitole' then raise exception 'FAIL: nearby any %', j; end if;
  j := public.gtfs_nearby_any(5.0346, 47.3226, 300);
  if j->0->>'network' <> 'divia' or j->0->>'id' <> 'SA:DARCY' then raise exception 'FAIL: nearby any Dijon %', j; end if;
  raise notice 'ok  nearby stop areas across networks';

  j := public.gtfs_search_near(1.445, 43.605, 'capi');
  if json_array_length(j) <> 1 or j->0->>'network' <> 'tisseo' or j->0->'areas'->0->>'name' <> 'Capitole' then raise exception 'FAIL: search near %', j; end if;
  j := public.gtfs_search_near(1.445, 43.605, 'a');
  if j->0->'lines'->0->>'short_name' <> 'A' then raise exception 'FAIL: line search near %', j; end if;
  raise notice 'ok  search in the networks around the user';
end $$;
reset role;

set role anon;
do $$ begin
  begin
    perform public.gtfs_nearby_any(1.44, 43.6, 600);
    raise exception 'FAIL: anon called gtfs_nearby_any';
  exception when insufficient_privilege then raise notice 'ok  anon cannot query the networks'; end;
  begin
    perform public.gtfs_refresh_network('tisseo');
    raise exception 'FAIL: anon refreshed a network';
  exception when insufficient_privilege then raise notice 'ok  only the import can refresh a network'; end;
end $$;
reset role;
select 'ALL NATIONAL GTFS TESTS PASSED' as result;
