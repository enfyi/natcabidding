alter table public.rdo_lines
  add column if not exists admin_reassignment_required boolean not null default false;

create or replace function private.guard_rdo_admin_reassignment()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.admin_reassignment_required and (
    not new.admin_reassignment_required
    or new.assigned_bidder_id is not null
    or new.assigned_initials is not null
    or new.status <> 'open'
  ) then
    if not private.is_current_admin() then
      raise exception 'Only a bidding administrator can assign this RDO line.' using errcode = '42501';
    end if;
    if new.assigned_bidder_id is not null and new.status = 'taken' then
      new.admin_reassignment_required := false;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function private.guard_rdo_admin_reassignment() from public, anon, authenticated;

drop trigger if exists guard_rdo_admin_reassignment on public.rdo_lines;
create trigger guard_rdo_admin_reassignment
before update on public.rdo_lines
for each row execute function private.guard_rdo_admin_reassignment();

-- Prevent a new non-admin RDO request from entering the queue for a line
-- held for reassignment. The line trigger also protects existing requests.
create or replace function private.guard_rdo_admin_reassignment_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.submission_type = 'rdo' and new.status = 'pending'
    and not new.is_ghost_bid
    and not private.is_current_admin()
    and exists (
      select 1 from public.rdo_lines
      where id = new.rdo_line_id and admin_reassignment_required
    )
    and not exists (
      select 1 from public.bidders where id = new.bidder_id and bid_role = 'GL'
    )
  then
    raise exception 'Only a bidding administrator can assign this RDO line.' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_rdo_admin_reassignment_request() from public, anon, authenticated;

drop trigger if exists guard_rdo_admin_reassignment_request on public.intake_submissions;
create trigger guard_rdo_admin_reassignment_request
before insert or update of rdo_line_id, bidder_id, submission_type, status, is_ghost_bid
on public.intake_submissions
for each row execute function private.guard_rdo_admin_reassignment_request();

create or replace function private.admin_unassign_rdo_line(
  approved_submission_id uuid,
  expected_line_id uuid,
  expected_bidder_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_id uuid := private.current_admin_profile_id();
  submission public.intake_submissions%rowtype;
begin
  if actor_id is null then
    raise exception 'Bidding administrator access is required.' using errcode = '42501';
  end if;

  -- Serialize with bidder edits, including changes to the approved submission.
  perform 1 from public.bidders where id = expected_bidder_id for update;

  select * into submission
  from public.intake_submissions
  where id = approved_submission_id
    and bidder_id = expected_bidder_id
    and rdo_line_id = expected_line_id
    and submission_type = 'rdo'
    and status = 'approved'
    and not is_ghost_bid
  for update;

  if not found then
    raise exception 'This approved RDO assignment has changed. Refresh the Intake Queue and try again.';
  end if;

  update public.rdo_lines
  set status = 'open',
      assigned_bidder_id = null,
      assigned_initials = null,
      admin_reassignment_required = true,
      updated_at = now()
  where id = expected_line_id
    and bid_year_id = submission.bid_year_id
    and area_id = submission.area_id
    and assigned_bidder_id = submission.bidder_id
    and status = 'taken';

  if not found then
    raise exception 'This bidder no longer holds the RDO line. Refresh the Intake Queue and try again.';
  end if;

  update public.intake_submissions
  set status = 'cancelled', updated_at = now()
  where id = submission.id;

  perform public.refresh_bidder_holiday_in_lieu(submission.bid_year_id, submission.bidder_id);

  insert into public.audit_events (bid_year_id, area_id, actor_id, event_type, entity_table, entity_id, details)
  values (submission.bid_year_id, submission.area_id, actor_id, 'admin_rdo_line_unassigned',
    'rdo_lines', expected_line_id,
    jsonb_build_object('submission_id', submission.id, 'bidder_id', submission.bidder_id));
end;
$$;

revoke all on function private.admin_unassign_rdo_line(uuid, uuid, uuid) from public, anon;
grant execute on function private.admin_unassign_rdo_line(uuid, uuid, uuid) to authenticated;

create or replace function public.admin_unassign_rdo_line(
  approved_submission_id uuid,
  expected_line_id uuid,
  expected_bidder_id uuid
)
returns void
language sql
security invoker
set search_path = ''
as $$
  select private.admin_unassign_rdo_line(approved_submission_id, expected_line_id, expected_bidder_id);
$$;

revoke all on function public.admin_unassign_rdo_line(uuid, uuid, uuid) from public, anon;
grant execute on function public.admin_unassign_rdo_line(uuid, uuid, uuid) to authenticated;
