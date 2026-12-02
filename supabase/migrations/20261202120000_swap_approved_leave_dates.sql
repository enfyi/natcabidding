begin;

create or replace function private.swap_approved_leave_dates(
  first_request_id uuid,
  first_expected_date date,
  second_request_id uuid,
  second_expected_date date
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_id uuid := private.current_admin_profile_id();
  first_request public.leave_requests%rowtype;
  second_request public.leave_requests%rowtype;
  capacity_lock bigint;
  swap_id uuid := gen_random_uuid();
begin
  if actor_id is null then
    raise exception 'Bidding administrator access is required.' using errcode = '42501';
  end if;

  if first_request_id is null or second_request_id is null
    or first_expected_date is null or second_expected_date is null
    or first_request_id = second_request_id or first_expected_date = second_expected_date
  then
    raise exception 'Choose two distinct approved leave dates.';
  end if;

  -- Follow the approved-date API's request-before-actor lock order.
  perform 1 from public.leave_requests
    where id in (first_request_id, second_request_id) order by id for update;
  perform 1 from public.bidders where id = actor_id for update;

  select * into first_request from public.leave_requests where id = first_request_id;
  select * into second_request from public.leave_requests where id = second_request_id;
  if first_request.id is null or second_request.id is null
    or first_request.status <> 'approved' or second_request.status <> 'approved'
    or first_request.requested_start_date is distinct from first_expected_date
    or first_request.requested_end_date is distinct from first_expected_date
    or second_request.requested_start_date is distinct from second_expected_date
    or second_request.requested_end_date is distinct from second_expected_date
  then
    raise exception 'The approved dates have changed. Refresh Intake and select the dates again.';
  end if;
  if first_request.bid_year_id <> second_request.bid_year_id
    or first_request.bidder_id = second_request.bidder_id
  then
    raise exception 'Choose two different bidders in the same bid year.';
  end if;

  if exists (
    select 1
    from (values (first_request_id, first_expected_date), (second_request_id, second_expected_date))
      as selected(request_id, expected_date)
    where (
      select array_agg(request_date.leave_date)
        from public.leave_request_dates request_date
        where request_date.leave_request_id = selected.request_id
    ) is distinct from array[selected.expected_date]
  ) then
    raise exception 'Each bid must contain exactly one approved date.';
  end if;
  if exists (
    select 1 from public.leave_request_dates
    where leave_request_id in (first_request_id, second_request_id) and is_rdo
  ) then
    raise exception 'Only approved leave on workdays can be swapped.';
  end if;

  -- Match the date locks used by approved-date replacement. The two
  -- released slots become available to validation within this transaction.
  for capacity_lock in
    select pg_catalog.hashtextextended(
      first_request.bid_year_id::text || ':' || scope.area_id::text || ':' ||
      scope.bucket || ':' || swap_date.value::text, 0)
    from (values (first_expected_date), (second_expected_date)) as swap_date(value)
    cross join (
      select distinct bidder.area_id,
        case when bidder.bid_role in ('R-DEV', 'D-DEV', 'DEV', 'TMCIT') then 'dev' else 'cpc' end as bucket
      from public.bidders bidder
      where bidder.id in (first_request.bidder_id, second_request.bidder_id)
    ) as scope
    order by swap_date.value, scope.area_id, scope.bucket
  loop
    perform pg_catalog.pg_advisory_xact_lock(capacity_lock);
  end loop;

  delete from public.leave_slots
  where source_leave_request_id in (first_request_id, second_request_id)
    and (slot_code like 'OVERRIDE-%' or slot_code like 'OVR-%');

  update public.leave_slots
  set bidder_id = null, slot_initials = null, status = 'open',
      source_leave_request_id = null, updated_at = now()
  where source_leave_request_id in (first_request_id, second_request_id);

  perform public.replace_approved_leave_request_dates(
    first_request_id, second_expected_date, second_expected_date, false);
  perform public.replace_approved_leave_request_dates(
    second_request_id, first_expected_date, first_expected_date, false);

  -- Round 1's editor can include uncharged RDOs in a week. A one-day swap
  -- needs a workday for each bidder, and must preserve area workday usage.
  if exists (
    select 1 from public.leave_request_dates
    where leave_request_id in (first_request_id, second_request_id) and is_rdo
  ) then
    raise exception 'At least one destination date is the receiving bidder''s RDO.';
  end if;

  insert into public.audit_events (
    bid_year_id, area_id, actor_id, event_type, entity_table, entity_id, details
  )
  select first_request.bid_year_id, bidder.area_id, actor_id,
    'approved_leave_dates_swapped', 'leave_requests', first_request_id,
    jsonb_build_object(
      'swap_id', swap_id,
      'first_request_id', first_request_id, 'first_bidder_id', first_request.bidder_id,
      'first_old_date', first_expected_date, 'first_new_date', second_expected_date,
      'second_request_id', second_request_id, 'second_bidder_id', second_request.bidder_id,
      'second_old_date', second_expected_date, 'second_new_date', first_expected_date
    )
  from public.bidders bidder where bidder.id = first_request.bidder_id;

  return swap_id;
end;
$$;

revoke all on function private.swap_approved_leave_dates(uuid, date, uuid, date) from public, anon, authenticated;
grant execute on function private.swap_approved_leave_dates(uuid, date, uuid, date) to authenticated;

create or replace function public.swap_approved_leave_dates(
  first_request_id uuid,
  first_expected_date date,
  second_request_id uuid,
  second_expected_date date
)
returns uuid
language sql
security invoker
set search_path = ''
as $$
  select private.swap_approved_leave_dates(
    first_request_id, first_expected_date, second_request_id, second_expected_date);
$$;

revoke all on function public.swap_approved_leave_dates(uuid, date, uuid, date) from public, anon, authenticated;
grant execute on function public.swap_approved_leave_dates(uuid, date, uuid, date) to authenticated;

commit;
