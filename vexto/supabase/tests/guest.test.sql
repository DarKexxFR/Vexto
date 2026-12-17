\set ON_ERROR_STOP 1
-- Guest (anonymous) accounts: everything works except redeeming vouchers.
set role authenticated;
select set_config('request.jwt.claim.sub', 'cccccccc-0000-4000-8000-000000000003', false);
select set_config('request.jwt.claims', '{"is_anonymous": true}', false);
do $$ declare cheap uuid; t public.trips; begin
  if not public.is_guest() then raise exception 'FAIL: guest not detected'; end if;

  insert into public.trips (user_id, mode, distance_km, gps_track, started_at, ended_at)
  values (auth.uid(), 'walk', 1,
          ST_GeomFromText('LINESTRING(2.35 48.85, 2.355 48.853, 2.36 48.856)', 4326),
          now() - interval '15 minutes', now())
  returning * into t;
  t := public.verify_trip(t.id);
  if t.status <> 'verified' then raise exception 'FAIL: guest trip not verified (%)', t.rejection_reason; end if;
  raise notice 'ok  guests can record and verify trips';

  select id into cheap from public.rewards where points_cost = 5;
  begin
    perform public.redeem_reward(cheap);
    raise exception 'FAIL: guest redeemed a voucher';
  exception when raise_exception then
    if sqlerrm <> 'account_required' then raise; end if;
    raise notice 'ok  guests cannot redeem vouchers';
  end;
end $$;
select set_config('request.jwt.claims', '{"is_anonymous": false}', false);
do $$ begin
  if public.is_guest() then raise exception 'FAIL: full account seen as guest'; end if;
  raise notice 'ok  full accounts are not guests';
end $$;
reset role;
select 'ALL GUEST TESTS PASSED' as result;
