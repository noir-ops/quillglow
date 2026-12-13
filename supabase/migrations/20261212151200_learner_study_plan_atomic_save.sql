begin;
set local lock_timeout='5s';

alter table public.study_plans add column if not exists save_request_id uuid;
create unique index if not exists study_plans_save_request_idx on public.study_plans(user_id,save_request_id);

create or replace function public.save_learner_study_plan(
  p_plan jsonb, p_goals jsonb, p_request_id uuid default null
) returns uuid language plpgsql security invoker set search_path='' as $$
declare
  owner_id uuid:=auth.uid();
  plan_id uuid;
  first_day date:=(p_plan->>'startDate')::date;
  last_day date:=(p_plan->>'endDate')::date;
begin
  if owner_id is null then raise exception 'Sign in required' using errcode='42501'; end if;
  if jsonb_typeof(p_goals) is distinct from 'array' or jsonb_array_length(p_goals)>365 or
      nullif(btrim(p_plan->>'title'),'') is null or first_day is null or last_day is null or first_day>last_day then
    raise exception 'Invalid study plan' using errcode='22023';
  end if;

  insert into public.study_plans(user_id,title,subject,start_date,end_date,duration,goals_text,tips,save_request_id)
  values(owner_id,p_plan->>'title',p_plan->>'subject',first_day,last_day,p_plan->>'duration',
    array(select jsonb_array_elements_text(coalesce(p_plan->'goals','[]'))),
    array(select jsonb_array_elements_text(coalesce(p_plan->'tips','[]'))),
    p_request_id)
  on conflict(user_id,save_request_id) do nothing returning id into plan_id;

  if not found then
    select p.id into plan_id from public.study_plans p where p.user_id=owner_id and p.save_request_id=p_request_id;
    if not found then raise exception 'Saved plan unavailable' using errcode='PT409'; end if;
    return plan_id;
  end if;

  insert into public.study_plan_goals(plan_id,title,description,priority,due_date,estimated_hours)
  select plan_id,g.title,g.description,coalesce(g.priority,'medium'),g."dueDate",g."estimatedHours"
  from jsonb_to_recordset(p_goals) as g(title text,description text,priority text,"dueDate" date,"estimatedHours" integer);
  return plan_id;
end $$;
revoke all on function public.save_learner_study_plan(jsonb,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.save_learner_study_plan(jsonb,jsonb,uuid) to authenticated;
notify pgrst, 'reload schema';
commit;
