begin;

do $migration$
declare
  definition text := pg_get_functiondef(
    'private.swap_approved_leave_dates(uuid,date,uuid,date)'::regprocedure);
  cpc_condition constant text :=
    '(first_bidder.bid_role = ''CPC'' and second_bidder.bid_role = ''CPC'')';
  tmc_condition constant text := $condition$
        or (
          first_bidder.bid_role = 'TMC' and second_bidder.bid_role = 'TMC'
          and exists (
            select 1 from public.areas area
            where area.id = first_bidder.area_id and area.code = 'tmu'
          )
        )
$condition$;
begin
  if position(tmc_condition in definition) = 0 then
    if position(cpc_condition in definition) = 0 then
      raise exception 'Could not locate the approved leave swap eligibility check.';
    end if;
    definition := replace(definition, cpc_condition, cpc_condition || rtrim(tmc_condition, chr(10)));
    execute replace(definition,
      'Choose two CPC bidders or two DEV bidders from the same area.',
      'Choose two bidders from the same area and category (CPC, DEV, or TMC in TMU).');
  end if;
end;
$migration$;

commit;
