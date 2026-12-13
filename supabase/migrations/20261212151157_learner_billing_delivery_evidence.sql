-- Record refund observations without using an order to grant or revoke a subscription.
begin;
set local lock_timeout='5s';

alter table public.polar_webhook_events
  add column if not exists polar_order_id text,
  add column if not exists polar_order_status text
    check (polar_order_status in ('refunded','partially_refunded'));

create or replace function public.sync_polar_subscription(
  p_user_id uuid, p_snapshot jsonb, p_dry_run boolean default false,
  p_webhook_id text default null, p_event_type text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  s public.subscriptions%rowtype; v_id text := p_snapshot->>'id'; v_status text := p_snapshot->>'status';
  v_modified timestamptz := coalesce(nullif(p_snapshot->>'modified_at','')::timestamptz,nullif(p_snapshot->>'created_at','')::timestamptz);
  v_created timestamptz := nullif(p_snapshot->>'created_at','')::timestamptz;
  v_start timestamptz := nullif(p_snapshot->>'current_period_start','')::timestamptz;
  v_end timestamptz := nullif(p_snapshot->>'current_period_end','')::timestamptz;
  v_ended timestamptz := nullif(p_snapshot->>'ended_at','')::timestamptz;
  v_plan text := 'genius'; v_outcome text := 'applied'; v_before jsonb; v_after jsonb;
begin
  if p_user_id is null or v_id is null or v_status is null or v_modified is null then
    raise exception 'Incomplete provider snapshot';
  end if;
  if p_webhook_id is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('polar-webhook:'||p_webhook_id,0));
    if exists(select 1 from public.polar_webhook_events e where e.webhook_id=p_webhook_id) then
      return jsonb_build_object('outcome','duplicate','userId',p_user_id);
    end if;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('billing:'||p_user_id::text,0));
  select * into s from public.subscriptions where user_id=p_user_id for update;
  v_before := case when s.user_id is null then null else jsonb_build_object('plan_type',s.plan_type,'status',s.status) end;
  if s.polar_subscription_id=v_id and s.polar_modified_at is not null and v_modified < s.polar_modified_at then
    v_outcome := 'stale';
  elsif s.polar_subscription_id is not null and s.polar_subscription_id<>v_id and (
    v_status not in ('active','trialing') or v_created is null
    or v_created <= coalesce(s.polar_created_at,s.current_period_start,s.created_at)
  ) then v_outcome := 'other_subscription';
  end if;
  if nullif(p_snapshot->>'paused_at','') is not null and
    (nullif(p_snapshot->>'resumes_at','') is null or (p_snapshot->>'resumes_at')::timestamptz>now()) then
    v_status := 'paused';
  elsif v_status in ('active','trialing') and coalesce((p_snapshot->>'cancel_at_period_end')::boolean,false) then v_status := 'canceling';
  elsif v_status='unpaid' then v_plan := 'scholar'; v_status := 'canceled';
  elsif v_status='past_due' then v_status := 'past_due';
  elsif v_status='canceled' and (v_ended is null or v_ended>now()) and v_end>now() then v_status := 'canceling';
  elsif v_status not in ('active','trialing','incomplete') then v_plan := 'scholar'; v_status := 'canceled';
  end if;
  v_after := jsonb_build_object('plan_type',v_plan,'status',v_status);
  if p_dry_run then return jsonb_build_object('outcome',case when v_outcome='applied' then 'dry_run' else v_outcome end,'userId',p_user_id,'before',v_before,'after',v_after); end if;
  if v_outcome='applied' then
    -- Repair a legacy checkout claim against another account, but only when
    -- the verified provider snapshot explicitly identifies the real owner.
    if coalesce(p_snapshot#>>'{metadata,user_id}',p_snapshot#>>'{customer,external_id}')=p_user_id::text then
      update public.subscriptions set plan_type='scholar',status='invalid_owner',polar_subscription_id=null,
        polar_checkout_id=null,polar_customer_id=null,polar_product_id=null,updated_at=now()
      where polar_subscription_id=v_id and user_id<>p_user_id;
    end if;
    insert into public.subscriptions (user_id,plan_type,status,polar_subscription_id,polar_customer_id,polar_product_id,
      polar_checkout_id,current_period_start,current_period_end,cancel_at_period_end,past_due_at,ended_at,recurring_interval,polar_modified_at,polar_created_at,updated_at)
    values (p_user_id,v_plan,v_status,v_id,coalesce(p_snapshot->>'customer_id',p_snapshot#>>'{customer,id}'),p_snapshot->>'product_id',
      coalesce(p_snapshot->>'checkout_id',s.polar_checkout_id),v_start,v_end,coalesce((p_snapshot->>'cancel_at_period_end')::boolean,false),
      case when v_status='past_due' then least(coalesce(nullif(p_snapshot->>'past_due_at','')::timestamptz,
        case when s.polar_subscription_id=v_id then s.past_due_at end,least(v_end,v_modified)),now()) end,
      v_ended,p_snapshot->>'recurring_interval',v_modified,v_created,now())
    on conflict(user_id) do update set plan_type=excluded.plan_type,status=excluded.status,
      polar_subscription_id=excluded.polar_subscription_id,polar_customer_id=excluded.polar_customer_id,polar_product_id=excluded.polar_product_id,
      polar_checkout_id=excluded.polar_checkout_id,current_period_start=excluded.current_period_start,current_period_end=excluded.current_period_end,
      cancel_at_period_end=excluded.cancel_at_period_end,past_due_at=excluded.past_due_at,ended_at=excluded.ended_at,
      recurring_interval=excluded.recurring_interval,polar_modified_at=excluded.polar_modified_at,polar_created_at=excluded.polar_created_at,updated_at=now();
  end if;
  if p_webhook_id is not null then
    insert into public.polar_webhook_events(webhook_id,event_type,polar_subscription_id,user_id,outcome,polar_order_id,polar_order_status)
    values(p_webhook_id,coalesce(p_event_type,'subscription.reconciled'),v_id,p_user_id,v_outcome,
      case when p_event_type='order.refunded' then p_snapshot#>>'{quillglow_order_evidence,id}' end,
      case when p_event_type='order.refunded' then p_snapshot#>>'{quillglow_order_evidence,status}' end)
    on conflict(webhook_id) do nothing;
  end if;
  return jsonb_build_object('outcome',v_outcome,'userId',p_user_id,'before',v_before,'after',v_after);
end $$;

revoke all on function public.sync_polar_subscription(uuid,jsonb,boolean,text,text) from public,anon,authenticated;
grant execute on function public.sync_polar_subscription(uuid,jsonb,boolean,text,text) to service_role;
notify pgrst, 'reload schema';
commit;
