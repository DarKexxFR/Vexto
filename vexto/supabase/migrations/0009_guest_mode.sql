-- Vexto 0009 — guest mode. Guests use Supabase anonymous sign-in
-- (Authentication › Sign In / Providers › "Allow anonymous sign-ins"): they
-- get a real but anonymous account, so trips, points and the forest work as
-- usual and RLS still applies. They keep everything when they later add an
-- email or Google to the same account.
--
-- Redeeming rewards (real vouchers) needs a full account, so throwaway
-- anonymous accounts cannot be used to farm codes.

create or replace function public.is_guest()
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false);
$$;

create or replace function public.redeem_reward(p_reward_id uuid)
returns public.redemptions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me      uuid := auth.uid();
  v_reward  public.rewards;
  v_profile public.profiles;
  v_row     public.redemptions;
begin
  if v_me is null then
    raise exception 'not_authenticated';
  end if;
  if public.is_guest() then
    raise exception 'account_required';
  end if;

  select * into v_reward from public.rewards where id = p_reward_id and active;
  if not found then
    raise exception 'reward_unavailable';
  end if;
  if v_reward.expiration_date is not null and v_reward.expiration_date < current_date then
    raise exception 'reward_expired';
  end if;

  select * into v_profile from public.profiles where id = v_me for update;
  if not found then
    raise exception 'profile_not_found';
  end if;
  if v_profile.cumulative_points - v_profile.spent_points < v_reward.points_cost then
    raise exception 'insufficient_points';
  end if;

  update public.profiles
     set spent_points = spent_points + v_reward.points_cost
   where id = v_me;

  insert into public.redemptions
    (user_id, reward_id, points_spent, voucher_code, reward_title, brand_name)
  values
    (v_me, v_reward.id, v_reward.points_cost, v_reward.voucher_code,
     v_reward.title, v_reward.brand_name)
  returning * into v_row;

  return v_row;
end;
$$;

revoke execute on function public.redeem_reward(uuid) from public, anon;
grant execute on function public.redeem_reward(uuid) to authenticated;
revoke execute on function public.is_guest() from public, anon;
grant execute on function public.is_guest() to authenticated;
