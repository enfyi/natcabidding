begin;

-- Keep the existing swap transaction and all of the approved-date rules.
do $migration$
declare
  definition text := pg_get_functiondef(
    'private.swap_approved_leave_dates(uuid,date,uuid,date)'::regprocedure);
  marker constant text := '  -- Match the date locks used by approved-date replacement.';
  eligibility constant text := $guard$
  -- Hold roster rows through the swap so a concurrent area or role change
  -- cannot invalidate the eligibility check before the dates are saved.
  perform 1 from public.bidders
    where id in (first_request.bidder_id, second_request.bidder_id)
    order by id for share;

  if not exists (
    select 1 from public.bidders first_bidder
    join public.bidders second_bidder on second_bidder.area_id = first_bidder.area_id
    where first_bidder.id = first_request.bidder_id
      and second_bidder.id = second_request.bidder_id
      and first_bidder.active and second_bidder.active
      and (
        (first_bidder.bid_role = 'CPC' and second_bidder.bid_role = 'CPC')
        or (
          first_bidder.bid_role in ('R-DEV', 'D-DEV', 'DEV', 'TMCIT')
          and second_bidder.bid_role in ('R-DEV', 'D-DEV', 'DEV', 'TMCIT')
        )
      )
  ) then
    raise exception 'Choose two CPC bidders or two DEV bidders from the same area.';
  end if;

$guard$;
begin
  if position(eligibility in definition) = 0 then
    if position(marker in definition) = 0 then
      raise exception 'Could not locate the approved leave swap capacity lock.';
    end if;
    execute replace(definition, marker, eligibility || marker);
  end if;
end;
$migration$;

commit;
