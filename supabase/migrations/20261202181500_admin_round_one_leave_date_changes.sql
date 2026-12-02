begin;

-- Preserve the installed routines' access, charging and capacity behavior.
do $migration$
declare
  signature text;
  definition text;
  updated text;
begin
  signature := 'private.replace_approved_leave_request_dates_unchecked(uuid,date,date,boolean)';
  definition := pg_get_functiondef(signature::regprocedure);
  updated := replace(definition,
    'if other_round_usage > 2 then',
    'if other_round_usage > 2 and actor.role <> ''admin'' then');
  if updated = definition then
    raise exception 'Round 1 limit marker missing in %', signature;
  end if;
  definition := updated;
  updated := replace(definition,
    'if request_row.round_number <> 1',
    $rdo$if request_row.round_number = 1 and actor.role = 'admin'
     and (requested_start_date, requested_end_date) is distinct from
         (request_row.requested_start_date, request_row.requested_end_date) then
    target_rdo_line_id := public.effective_rdo_line_id(request_row.bid_year_id, target.id);
  end if;

  if (request_row.round_number <> 1
      or (actor.role = 'admin' and
        (requested_start_date, requested_end_date) is distinct from
        (request_row.requested_start_date, request_row.requested_end_date)))$rdo$);
  if updated = definition then
    raise exception 'RDO check marker missing in %', signature;
  end if;
  updated := replace(updated,
    'Replacement leave dates cannot include the bidder''''s RDO after Round 1.',
    'Replacement leave dates cannot include the bidder''''s RDO.');
  execute updated;

  signature := 'private.replace_bidder_editor_leave_dates(uuid,date,date,boolean,uuid)';
  definition := pg_get_functiondef(signature::regprocedure);
  updated := replace(definition,
    'if request_row.status in (''pending'',''approved'') and other_round_usage > 2 then',
    $limit$if request_row.status in ('pending','approved') and other_round_usage > 2
       and not (actor.role = 'admin' and (request_row.status = 'approved'
         or (requested_edit_start_date, requested_edit_end_date) is not distinct from
            (request_row.requested_start_date, request_row.requested_end_date))) then$limit$);
  if updated = definition then
    raise exception 'Round 1 limit marker missing in %', signature;
  end if;
  definition := updated;
  updated := replace(definition,
    'and request_row.round_number <> 1',
    $rdo$and (request_row.round_number <> 1
      or (actor.role = 'admin' and request_row.status = 'approved' and
        (requested_edit_start_date, requested_edit_end_date) is distinct from
        (request_row.requested_start_date, request_row.requested_end_date)))$rdo$);
  if updated = definition then
    raise exception 'RDO check marker missing in %', signature;
  end if;
  updated := replace(updated,
    'Replacement leave dates cannot include the bidder''''s RDO after Round 1.',
    'Replacement leave dates cannot include the bidder''''s RDO.');
  execute updated;

  -- Keep the original dates visible to the editor helper until it saves the
  -- replacement. In particular, restaging an unchanged bid may include RDOs.
  signature := 'private.save_bidder_editor(integer,uuid,jsonb,jsonb)';
  definition := pg_get_functiondef(signature::regprocedure);
  updated := replace(definition,
    'update public.leave_requests set requested_start_date=start_day,requested_end_date=end_day,',
    'update public.leave_requests set');
  if updated = definition then
    raise exception 'Bidder editor staging marker missing in %', signature;
  end if;
  execute updated;

  -- The rebuild also runs after status changes and must represent approved
  -- dates across any number of weeks. Submission routines enforce bid limits.
  signature := 'private.rebuild_round_one_week_buckets(uuid,uuid)';
  definition := pg_get_functiondef(signature::regprocedure);
  updated := replace(definition,
    $limit$  if cardinality(starts) > 2 then
    raise exception 'Round 1 can include at most two seven-day bid weeks.';
  end if;
$limit$, '');
  if updated = definition then
    raise exception 'Week bucket rebuild marker missing in %', signature;
  end if;
  execute updated;
end;
$migration$;

commit;
