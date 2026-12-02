begin;

create or replace function private.move_approved_leave_date(
  request_id uuid,
  original_date date,
  destination_date date,
  capacity_override boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  approved_request public.leave_requests%rowtype;
  retained_request public.leave_requests%rowtype;
  original_day public.leave_request_dates%rowtype;
  submission public.intake_submissions%rowtype;
  retained_submission public.intake_submissions%rowtype;
  target public.bidders%rowtype;
  next_priority integer;
  retained_span record;
  slot_day date;
  slot_bucket text;
  result jsonb;
begin
  perform private.assert_intake_leave_round_open(request_id);
  if original_date is null or destination_date is null or original_date = destination_date then
    raise exception 'Choose an approved date and a different replacement date.';
  end if;

  select * into strict approved_request from public.leave_requests where id = request_id;
  select * into original_day from public.leave_request_dates
    where leave_request_id = request_id and leave_date = original_date;
  if original_day.id is null or original_day.is_rdo then
    raise exception 'The selected workday is no longer on this approved bid. Refresh and try again.';
  end if;

  -- Lock the reviewer and bidder before allocating request priorities and capacity.
  perform 1 from public.bidders
    where auth_user_id = auth.uid() and lower(email) = lower(auth.jwt()->>'email') and active
    for update;
  select * into strict target from public.bidders where id = approved_request.bidder_id for update;
  slot_bucket := case when target.bid_role in ('R-DEV', 'D-DEV', 'DEV', 'TMCIT') then 'dev' else 'cpc' end;
  for slot_day in select unnest(array[original_date, destination_date]) order by 1 loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      approved_request.bid_year_id::text || ':' || target.area_id::text || ':' ||
      slot_bucket || ':' || slot_day::text, 0));
  end loop;

  select max(priority) into next_priority from public.leave_requests
    where bid_year_id = approved_request.bid_year_id and bidder_id = approved_request.bidder_id
      and round_number = approved_request.round_number;
  select * into submission from public.intake_submissions
    where leave_request_id = request_id and submission_type = 'leave' and status = 'approved'
    order by submitted_at desc nulls last, created_at desc, id limit 1;

  -- Existing readers and editors use contiguous request ranges. Keep each
  -- untouched span contiguous and transfer its date and reservation rows.
  -- The original request ID stays with the moved day and its audit history.
  update public.leave_requests
    set requested_start_date = original_date, requested_end_date = original_date,
        charged_days = original_day.charged::integer
    where id = request_id;

  for retained_span in
    select min(leave_date) as first_day, max(leave_date) as last_day,
           count(*) filter (where charged)::integer as charged_days
    from (
      select leave_date, charged, leave_date - row_number() over (order by leave_date)::integer as span
      from public.leave_request_dates where leave_request_id = request_id and leave_date <> original_date
    ) days
    group by span order by min(leave_date)
  loop
    next_priority := next_priority + 1;
    retained_request := approved_request;
    retained_request.id := gen_random_uuid();
    retained_request.priority := next_priority;
    retained_request.requested_start_date := retained_span.first_day;
    retained_request.requested_end_date := retained_span.last_day;
    retained_request.charged_days := retained_span.charged_days;
    retained_request.holiday_credit_days_used := 0;
    retained_request.updated_at := now();
    insert into public.leave_requests select (retained_request).*;

    update public.leave_request_dates set leave_request_id = retained_request.id, week_bucket_id = null
      where leave_request_id = request_id and leave_date between retained_span.first_day and retained_span.last_day;
    update public.leave_slots set source_leave_request_id = retained_request.id
      where source_leave_request_id = request_id and slot_date between retained_span.first_day and retained_span.last_day;

    if submission.id is not null then
      retained_submission := submission;
      retained_submission.id := gen_random_uuid();
      retained_submission.leave_request_id := retained_request.id;
      retained_submission.payload := (submission.payload - 'summary') || jsonb_build_object(
        'start_date', retained_span.first_day, 'end_date', retained_span.last_day,
        'days', retained_span.charged_days, 'priority', next_priority);
      retained_submission.updated_at := now();
      insert into public.intake_submissions select (retained_submission).*;
    end if;
  end loop;

  -- Older approvals used OVR-* for extra slots. Retire these when releasing
  -- the selected day, so an override never becomes ordinary open capacity.
  delete from public.leave_slots
    where source_leave_request_id = request_id and slot_date = original_date and slot_code like 'OVR-%';

  result := public.replace_approved_leave_request_dates(
    request_id, destination_date, destination_date, coalesce(capacity_override, false));

  if exists (select 1 from public.leave_request_dates where leave_request_id = request_id and is_rdo) then
    raise exception 'The replacement date is the bidder''s RDO.';
  end if;

  update public.intake_submissions
    set payload = (payload - 'summary') || jsonb_build_object(
      'start_date', destination_date, 'end_date', destination_date, 'days', result->'charged_days'),
        updated_at = now()
    where leave_request_id = request_id and submission_type = 'leave' and status = 'approved';

  return result;
end;
$function$;

revoke all on function private.move_approved_leave_date(uuid, date, date, boolean) from public, anon;
grant execute on function private.move_approved_leave_date(uuid, date, date, boolean) to authenticated;

create or replace function public.move_approved_leave_date(
  request_id uuid,
  original_date date,
  destination_date date,
  capacity_override boolean default false
)
returns jsonb
language sql
security invoker
set search_path = ''
as $function$
  select private.move_approved_leave_date(request_id, original_date, destination_date, capacity_override);
$function$;

revoke all on function public.move_approved_leave_date(uuid, date, date, boolean) from public, anon;
grant execute on function public.move_approved_leave_date(uuid, date, date, boolean) to authenticated;

commit;
