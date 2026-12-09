-- Keep existing leave dates booked during RDO edits that do not replace them.
-- Patch the installed routine so environment-specific policy updates are retained.
do $migration$
declare
  definition text := pg_get_functiondef('private.save_bidder_editor(integer,uuid,jsonb,jsonb)'::regprocedure);
  marker text;
  replacement text;
begin
  marker := '  bucket text; d date; r record;';
  if strpos(definition, marker) = 0 then
    raise exception 'Bidder editor declarations not found';
  end if;
  definition := replace(definition, marker, marker || E'\n  preserve_leave_dates boolean;');

  marker := '  -- Stage the entire final set, allowing valid swaps between two existing ranges.';
  if strpos(definition, marker) = 0 then
    raise exception 'Bidder editor leave staging not found';
  end if;
  definition := replace(definition, marker, $body$  -- Ghost Line changes already reconcile the existing dates through the
  -- RDO submission trigger. Preference edits on the current line also need
  -- no date replacement. Ghost leave may have no open slot left to rebook.
  preserve_leave_dates := coalesce(
    before_state->'rdo'->>'status' = 'approved'
    and (
      (ghost_bid and (before_state->'rdo'->>'is_ghost_bid')::boolean)
      or (not ghost_bid and line_row.id = (before_state->'assignment'->>'id')::uuid)
      or (target.bid_role = 'GL' and line_row.id = (before_state->'rdo'->>'rdo_line_id')::uuid)
    ), false
  ) and not exists (
    select 1
    from jsonb_array_elements(changes->'leave') as proposed(value)
    join jsonb_array_elements(before_state->'leave') as saved(value)
      on proposed.value->>'id' = saved.value->>'id'
    where (proposed.value->>'start_date', proposed.value->>'end_date') is distinct from
          (saved.value->>'requested_start_date', saved.value->>'requested_end_date')
  );
  if not preserve_leave_dates then
$body$ || marker);

  marker := '  -- Charge totals must be checked again after an RDO change (including 4-10 lines).';
  if strpos(definition, marker) = 0 then
    raise exception 'Bidder editor leave totals check not found';
  end if;
  definition := replace(definition, marker, '  end if;' || E'\n' || marker);

  -- Keep an existing Ghost Line editable when a live bid has since taken it.
  marker := $body$    if target.bid_role <> 'GL' and line_row.status <> 'open' and line_row.assigned_bidder_id is distinct from target.id then$body$;
  replacement := $body$    if target.bid_role <> 'GL' and line_row.status <> 'open'
      and line_row.assigned_bidder_id is distinct from target.id
      and not coalesce(ghost_bid and (before_state->'rdo'->>'is_ghost_bid')::boolean
        and line_row.id = (before_state->'rdo'->>'rdo_line_id')::uuid, false) then$body$;
  if strpos(definition, marker) = 0 then
    raise exception 'Bidder editor line availability check not found';
  end if;
  definition := replace(definition, marker, replacement);
  -- A preference-only Ghost Line edit does not change the schedule. Updating
  -- only the payload keeps the schedule trigger from recalculating leave.
  marker := $body$    else
      update public.intake_submissions set rdo_line_id=line_row.id,is_ghost_bid=ghost_bid,payload=(payload-'summary')||entry,updated_at=now()
        where id=rdo_id;
    end if;
    if rdo_status='approved' then perform public.refresh_bidder_holiday_in_lieu(year_id,target.id); end if;$body$;
  replacement := $body$    elsif ghost_bid and (before_state->'rdo'->>'is_ghost_bid')::boolean
      and line_row.id = (before_state->'rdo'->>'rdo_line_id')::uuid then
      update public.intake_submissions set payload=(payload-'summary')||entry,updated_at=now()
        where id=rdo_id;
    else
      update public.intake_submissions set rdo_line_id=line_row.id,is_ghost_bid=ghost_bid,payload=(payload-'summary')||entry,updated_at=now()
        where id=rdo_id;
      if rdo_status='approved' then perform public.refresh_bidder_holiday_in_lieu(year_id,target.id); end if;
    end if;
    if rdo_status='approved' and before_state->'rdo' = 'null'::jsonb then
      perform public.refresh_bidder_holiday_in_lieu(year_id,target.id);
    end if;$body$;
  if strpos(definition, marker) = 0 then
    raise exception 'Bidder editor RDO update not found';
  end if;
  definition := replace(definition, marker, replacement);
  execute definition;
end
$migration$;
