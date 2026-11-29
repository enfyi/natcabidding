-- Round 5 holidays use personal leave until Round 6. A workday holiday
-- bid in Round 6 has an immediate credit, represented by zero net charge.
-- Area workday accounting and daily holiday slot approval are independent.
begin;

create or replace function private.holiday_credit_days_for_round(
  year_id uuid, target_bidder_id uuid, target_round integer
)
returns integer language sql stable set search_path = '' as $function$
  select case when target_round < 4 then 0 else (
    select count(distinct day.leave_date)::integer
    from public.leave_request_dates day
    join public.leave_requests request on request.id = day.leave_request_id
    where request.bid_year_id = year_id and request.bidder_id = target_bidder_id
      and request.round_number between 1 and least(target_round - 1, 5)
      and request.status in ('pending', 'approved')
      and day.charged and (day.is_holiday or day.is_holiday_in_lieu)
  ) + (
    select coalesce(sum(event.credit_days), 0)::integer
    from public.leave_credit_events event
    where event.bid_year_id = year_id and event.bidder_id = target_bidder_id
      and event.round_number <= target_round and event.source = 'manual_adjustment'
  ) end
$function$;
revoke all on function private.holiday_credit_days_for_round(uuid, uuid, integer)
from public, anon, authenticated;

-- Preserve the installed authorization, preflight, capacity and edit rules.
do $upgrade$
declare
  signature text;
  definition text;
  original text;
begin
  foreach signature in array array[
    'private.submit_leave_bid_batch_unchecked(integer,jsonb,text,text,boolean)',
    'public.submit_leave_bid_batch(integer,jsonb,text,text,boolean)',
    'private.replace_approved_leave_request_dates_unchecked(uuid,date,date,boolean)',
    'private.replace_bidder_editor_leave_dates(uuid,date,date,boolean,uuid)',
    'public.refresh_bidder_holiday_in_lieu(uuid,uuid)',
    'private.recalculate_pending_leave_after_rdo_assignment()'
  ] loop
    original := pg_get_functiondef(signature::regprocedure);
    definition := replace(original, 'round_no <= 4 or (not is_holiday', 'round_no <= 5 or (not is_holiday');
    definition := replace(definition, 'batch_round <= 4 or (not exists', 'batch_round <= 5 or (not exists');
    definition := replace(definition, 'request_row.round_number <= 4', 'request_row.round_number <= 5');
    definition := replace(definition, 'request.round_number <= 4', 'request.round_number <= 5');
    definition := replace(definition, 'lr.round_number <= 4', 'lr.round_number <= 5');
    if definition = original then
      raise exception 'Expected holiday charging rule missing in %', signature;
    end if;
    execute definition;
  end loop;

  -- Some installed bidder editors inline this credit query. Editors that
  -- call holiday_credit_days_for_round already use the revised cutoff.
  signature := 'private.save_bidder_editor(integer,uuid,jsonb,jsonb)';
  original := pg_get_functiondef(signature::regprocedure);
  definition := replace(original, 'least(round_no - 1, 4)', 'least(round_no - 1, 5)');
  if definition = original and position('private.holiday_credit_days_for_round(' in original) = 0 then
    raise exception 'Expected holiday credit rule missing in %', signature;
  end if;
  definition := replace(definition, 'for round_no in 1..5 loop', 'for round_no in 1..6 loop');
  if definition <> original then
    execute definition;
  end if;
end
$upgrade$;

-- Repair previously uncharged Round 5 holiday bids without releasing slots.
update public.leave_request_dates day
set charged = true
from public.leave_requests request
where request.id = day.leave_request_id and request.round_number = 5
  and not day.is_rdo and (day.is_holiday or day.is_holiday_in_lieu)
  and not day.charged;

update public.leave_requests request
set charged_days = (select count(*)::integer from public.leave_request_dates day
                    where day.leave_request_id = request.id and day.charged),
    updated_at = now()
where request.round_number = 5
  and request.charged_days is distinct from
    (select count(*)::integer from public.leave_request_dates day
     where day.leave_request_id = request.id and day.charged);

update public.intake_submissions submission
set payload = jsonb_set(coalesce(submission.payload, '{}'::jsonb), '{days}', to_jsonb(request.charged_days)),
    updated_at = now()
from public.leave_requests request
where submission.leave_request_id = request.id and request.round_number = 5
  and submission.submission_type = 'leave'
  and submission.payload->>'days' is distinct from request.charged_days::text;

commit;
