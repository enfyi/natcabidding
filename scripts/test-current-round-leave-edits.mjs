// Local PostgreSQL regression: PGLITE_MODULE may point to a temporary install.
const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
import assert from 'node:assert/strict';
import fs from 'node:fs';
const root = new URL('../', import.meta.url);
const read = path => fs.readFileSync(new URL(path, root), 'utf8');
const db = new PGlite();
try {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create function auth.uid() returns uuid language sql as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql as $$select jsonb_build_object('email',current_setting('test.email',true))$$;`);
  const files = ['schema.sql','seed.sql','ghost_bidding.sql','transactional_bidding.sql','high_priority_bidding_fixes.sql','rdo_line_eligibility.sql','leave_submission_preflight.sql','resolve_bidding_sql_conflicts.sql','holiday_leave_round_rules.sql','member_leave_request_management.sql','member_leave_request_replacement.sql','reject_unchanged_leave_rebid.sql','admin_leave_request_edit.sql','admin_bidder_editor.sql','round_one_flexible_week_buckets.sql','round_two_three_rdo_limits.sql','round_four_holiday_allowances.sql','holiday_slot_reservations.sql'];
  for (const file of files) {
    await db.exec(read(`database/${file}`).replaceAll('create extension if not exists pgcrypto;', '').replaceAll('create extension if not exists pgcrypto with schema extensions;', ''));
  }
  const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  const year = (await db.query('select id from bid_years where bid_year=2027')).rows[0].id;
  const area = (await db.query('select id from areas limit 1')).rows[0].id;
  await db.exec(`insert into bidders(id,auth_user_id,area_id,first_name,last_name,initials,email,role,bid_role,leave_slot_allowance) values
    ('${id(901)}','${id(902)}','${area}','Admin','Regression','AR','admin-regression@example.test','admin','CPC',1000),
    ('${id(903)}','${id(904)}','${area}','Leave','Regression','LR','leave-regression@example.test','controller','CPC',1000);
    insert into leave_requests(id,bid_year_id,bidder_id,round_number,priority,status,requested_start_date,requested_end_date,charged_days) values
    ('${id(905)}','${year}','${id(903)}',2,1,'approved','2027-06-07','2027-06-08',2),
    ('${id(906)}','${year}','${id(903)}',2,2,'pending','2027-07-05','2027-07-05',1);
    insert into leave_request_dates(leave_request_id,leave_date,charged) values
    ('${id(905)}','2027-06-07',true),('${id(905)}','2027-06-08',true),('${id(906)}','2027-07-05',true);
    set test.uid='${id(902)}'; set test.email='admin-regression@example.test';`);
  const call = (start, end) => db.query('select private.replace_approved_leave_request_dates_unchecked($1,$2,$3,true) as result', [id(905), start, end]);
  await db.exec(read('database/intake_review_access.sql').split('do $migration$')[0]);
  await db.exec(`alter table public.bid_year_settings add column if not exists pilot_database boolean default false,
    add column if not exists pilot_enabled boolean default false,
    add column if not exists pilot_open_rounds integer[] default '{}';
    insert into bid_year_settings(bid_year_id) values ('${year}') on conflict do nothing;
    update bid_year_settings set pilot_database=true,pilot_enabled=true,pilot_open_rounds=array[2] where bid_year_id='${year}';`);
  const migration = read('database/current_round_leave_date_edits.sql');
  await db.exec(migration); await db.exec(migration);
  await db.exec('alter function private.can_review_intake_year(uuid) rename to can_review_intake_year_test_backup');
  const otherArea = (await db.query('select id from areas where id<>$1 limit 1', [area])).rows[0].id;
  await db.exec(`update bidders set role='intake',area_id='${otherArea}' where id='${id(901)}'`);
  for (const round of [1,2,3,4,5,6]) {
    await db.query('update leave_requests set round_number=$1 where id=$2',[round,id(905)]);
    if (round === 2) assert.equal((await call('2027-06-09','2027-06-09')).rows[0].result.start_date,'2027-06-09');
    else await assert.rejects(() => call('2027-06-10','2027-06-10'),/current round/);
  }
  await db.exec(`update bidders set role='admin' where id='${id(901)}'`);
  for (const round of [1,2,3,4]) {
    await db.query('update leave_requests set round_number=$1 where id=$2',[round,id(905)]);
    await db.query('select private.assert_intake_leave_round_open($1)',[id(905)]);
    const day = round % 2 ? '2027-06-10' : '2027-06-11';
    assert.equal((await call(day,day)).rows[0].result.start_date, day);
  }
  // The editor must reject cross-round edits before staging or writing leave.
  await db.exec(`update bidders set role='intake' where id='${id(901)}'`);
  const snapshot=(await db.query('select private.bidder_editor_snapshot($1,$2) as data',[year,id(903)])).rows[0].data;
  const changes={rdo:null,leave:snapshot.leave.map(row=>({id:row.id,start_date:row.requested_start_date,end_date:row.requested_end_date}))};
  changes.leave.find(row=>row.id===id(905)).start_date='2027-06-12';
  changes.leave.find(row=>row.id===id(905)).end_date='2027-06-12';
  await assert.rejects(()=>db.query('select private.save_bidder_editor(2027,$1,$2,$3)',[id(903),snapshot,changes]),/current round/);
  assert.deepEqual((await db.query('select private.bidder_editor_snapshot($1,$2) data',[year,id(903)])).rows[0].data,snapshot);
  await db.exec(read('database/fatigue_group_balancing.sql'));
  // A direct call to the lower-level helper cannot bypass the round check.
  await assert.rejects(()=>db.query('select private.replace_bidder_editor_leave_dates($1,$2,$3,false,null)',
    [id(905),'2027-06-12','2027-06-12']),/current round/);
  // Saving an unchanged older round is allowed during normal recalculation.
  await db.exec(`insert into leave_slots(bid_year_id,area_id,slot_date,slot_group,slot_code,status)
    values ('${year}','${area}','2027-06-11','cpc','TEST-OPEN','open'),
      ('${year}','${area}','2027-07-05','cpc','TEST-OPEN','open');`);
  await db.exec(`insert into rdo_lines(id,bid_year_id,area_id,line_code,pattern,status) values ('${id(920)}','${year}','${area}','TEST-RDO','S/S','open')`);
  const unchanged={rdo:{line_id:id(920),fatigue_group:null,flex:false,aws:false,mid:'No'},leave:snapshot.leave.map(row=>({id:row.id,start_date:row.requested_start_date,end_date:row.requested_end_date}))};
  assert.equal((await db.query('select private.save_bidder_editor(2027,$1,$2,$3) as result',
    [id(903),snapshot,unchanged])).rows[0].result.saved,true);
  // Exercise live schedule selection and scheduled intake, not just pilot controls.
  await db.exec(`update bid_year_settings set pilot_database=false where bid_year_id='${year}';
    delete from bid_windows where bid_year_id='${year}';
    insert into bid_windows(bid_year_id,bidder_id,round_number,opens_at,closes_at) values
      ('${year}','${id(903)}',1,now()-interval '2 days',now()-interval '1 day'),
      ('${year}','${id(903)}',2,now()-interval '1 hour',now()+interval '1 hour');
    update leave_requests set round_number=1 where id='${id(905)}';`);
  await assert.rejects(()=>call('2027-06-12','2027-06-12'),/current round/);
  await db.exec(`update leave_requests set round_number=2 where id='${id(905)}'`);
  await db.query('select private.assert_intake_leave_date_round($1)',[id(905)]);
  await db.exec(`update bidders set role='controller' where id='${id(901)}'`);
  await assert.rejects(()=>call('2027-06-12','2027-06-12'),/access is required/);
  await db.exec(`insert into intake_schedules(bid_year_id,intake_user_id,starts_at,ends_at) values ('${year}','${id(901)}',now()-interval '1 hour',now()+interval '1 hour')`);
  await db.query('select private.assert_intake_leave_date_round($1)',[id(905)]);
  await db.exec(`update bidders set active=false where id='${id(901)}'`);
  await assert.rejects(()=>call('2027-06-12','2027-06-12'),/access is required/);
  await db.exec('alter function private.can_review_intake_year_test_backup(uuid) rename to can_review_intake_year');
  await db.exec(`create function public.read_leave_intake_queue(queue_bid_year integer) returns table(id uuid,bidder_id uuid,round_number integer,status text,created_at timestamptz)
    language sql security definer set search_path=public as $$select lr.id,lr.bidder_id,lr.round_number,lr.status,lr.created_at
      from leave_requests lr join bidders target on target.id=lr.bidder_id join bid_years y on y.id=lr.bid_year_id
      where y.bid_year=queue_bid_year and (private.can_review_intake_year(y.id)
        or target.area_id=(select area_id from bidders where auth_user_id=auth.uid()))$$;
    update bidders set active=true,role='intake' where id='${id(901)}';`);
  await db.exec(read('database/leave_date_edit_history.sql'));
  await db.exec(read('database/leave_date_edit_history.sql'));
  const queue=()=>db.query('select private.read_leave_intake_queue_with_weeks(2027) as data');
  const historyBefore=(await queue()).rows[0].data.find(row=>row.id===id(905)).leaveEditHistory;
  assert.ok(historyBefore.length>=4,'Earlier direct edits are included');
  assert.equal(historyBefore[0].editedBy,'AR');
  const beforeLeave={id:id(905),requested_start_date:'2027-06-11',requested_end_date:'2027-06-11'};
  const afterLeave={...beforeLeave,requested_start_date:'2027-06-14',requested_end_date:'2027-06-14'};
  await db.query(`insert into audit_events(bid_year_id,area_id,actor_id,event_type,entity_table,entity_id,details)
    values($1,$2,$3,'bidder_bids_edited','bidders',$4,$5)`,[year,area,id(901),id(903),{before:{leave:[beforeLeave]},after:{leave:[afterLeave]}}]);
  const historyAfter=(await queue()).rows[0].data.find(row=>row.id===id(905)).leaveEditHistory;
  assert.equal(historyAfter.length,historyBefore.length+1,'Bidder-editor snapshot edits are included');
  assert.ok(historyAfter.some(edit=>edit.before.start_date==='2027-06-11' && edit.after.start_date==='2027-06-14'));
  await db.exec('grant usage on schema public, private, auth to authenticated; set role authenticated');
  assert.ok((await db.query('select public.read_leave_intake_queue_with_weeks(2027) data')).rows[0].data.length>0,
    'Authenticated wrapper works even on a legacy database without the earlier combined reader');
  await db.exec('reset role');
  await db.exec(`update bidders set role='controller' where id='${id(901)}'; delete from intake_schedules;`);
  assert.equal((await queue()).rows[0].data.length,0,'History does not expose another area to regular members');
  await db.exec("set test.uid=''");
  assert.deepEqual((await queue()).rows[0].data,[],'Anonymous callers cannot read history');
  await assert.rejects(()=>db.query('select public.read_leave_intake_queue_with_weeks(2027)'),/Authentication required/);
  await db.exec(read('supabase/migrations/20261202181500_admin_round_one_leave_date_changes.sql'));
  await db.exec(`set test.uid='${id(902)}';
    update bidders set role='admin',area_id='${area}' where id='${id(901)}';
    update bid_windows set closes_at=now()-interval '1 minute' where round_number=2;
    update leave_requests set round_number=1 where id='${id(905)}';
    insert into rdo_line_days(rdo_line_id,weekday,shift_code) values ('${id(920)}',6,'RDO');
    insert into leave_requests(id,bid_year_id,bidder_id,round_number,priority,status,requested_start_date,requested_end_date,charged_days) values
      ('${id(907)}','${year}','${id(903)}',1,2,'approved','2027-06-07','2027-06-07',1),
      ('${id(908)}','${year}','${id(903)}',1,3,'approved','2027-06-21','2027-06-21',1);
    insert into leave_request_dates(leave_request_id,leave_date,charged) values
      ('${id(907)}','2027-06-07',true),('${id(908)}','2027-06-21',true);
    insert into leave_slots(bid_year_id,area_id,slot_date,slot_group,slot_code,status) values
      ('${year}','${area}','2027-06-07','cpc','ADMIN-EDIT-TEST','open'),
      ('${year}','${area}','2027-06-21','cpc','ADMIN-EDIT-TEST','open'),
      ('${year}','${area}','2027-08-02','cpc','ADMIN-EDIT-TEST','open');
    delete from leave_slots where bid_year_id='${year}' and area_id='${area}' and slot_date='2027-07-12';`);
  const replace = (date, override = false) =>
    db.query('select public.replace_approved_leave_request_dates($1,$2,$2,$3) as result', [id(905),date,override]);
  await assert.rejects(() => replace('2027-06-12', true), /bidder's RDO/);
  await assert.rejects(() => replace('2027-07-05', true), /another pending or approved request/);
  await assert.rejects(() => replace('2027-07-12'), /No CPC leave slot is available/);
  assert.equal((await replace('2027-08-02')).rows[0].result.start_date, '2027-08-02');

  // Save through the complete bidder editor and verify it sees the original dates.
  const savedSnapshot = (await db.query('select private.bidder_editor_snapshot($1,$2) as data',[year,id(903)])).rows[0].data;
  const saveRoundOne = date => {
    const draft = structuredClone(unchanged);
    draft.leave = savedSnapshot.leave.map(row => ({
      id: row.id,
      start_date: row.id === id(905) ? date : row.requested_start_date,
      end_date: row.id === id(905) ? date : row.requested_end_date,
    }));
    return db.query('select private.save_bidder_editor(2027,$1,$2,$3) as result',[id(903),savedSnapshot,draft]);
  };
  await assert.rejects(() => saveRoundOne('2027-06-12'), /bidder's RDO/);
  await db.query("insert into leave_slots(bid_year_id,area_id,slot_date,slot_group,slot_code,status) values ($1,$2,'2027-08-09','cpc','ADMIN-EDIT-TEST','open')",[year,area]);
  assert.equal((await saveRoundOne('2027-08-09')).rows[0].result.saved, true);
  assert.equal((await replace('2027-07-12', true)).rows[0].result.capacity_override_used, true);
  const bucketCount = (await db.query(`select count(distinct bucket.bucket_start_date)::int as total
    from leave_request_week_buckets bucket join leave_requests request on request.id=bucket.leave_request_id
    where request.bidder_id=$1 and request.round_number=1`,[id(903)])).rows[0].total;
  assert.equal(bucketCount, 3);
  await db.exec(`update bid_year_settings set enforce_bid_windows=false,test_bid_round=1 where bid_year_id='${year}';
    set test.uid='${id(904)}'; set test.email='leave-regression@example.test';
    insert into leave_slots(bid_year_id,area_id,slot_date,slot_group,slot_code,status)
      values ('${year}','${area}','2027-08-10','cpc','ADMIN-EDIT-TEST','open');`);
  const ordinaryBid = JSON.stringify([{ start_date: '2027-08-10', end_date: '2027-08-10', round: 1, rdo_line_code: 'TEST-RDO' }]);
  await assert.rejects(() => db.query('select public.submit_leave_bid_batch(2027,$1::jsonb)', [ordinaryBid]),
    /at most two seven-day bid weeks/);

  await db.exec(read('supabase/migrations/20261202200000_move_one_approved_leave_date.sql'));
  await db.exec(`set test.uid='${id(902)}'; set test.email='admin-regression@example.test';`);
  for (const [round, requestId, firstDay, middleDay, lastDay, destination] of [
    [1, id(910), '2027-08-16', '2027-08-17', '2027-08-18', '2027-08-23'],
    [4, id(911), '2027-09-13', '2027-09-14', '2027-09-15', '2027-09-20'],
  ]) {
    await db.query(`insert into leave_requests(id,bid_year_id,bidder_id,round_number,priority,status,requested_start_date,requested_end_date,charged_days)
      values($1,$2,$3,$4,10,'approved',$5,$6,3)`, [requestId,year,id(903),round,firstDay,lastDay]);
    await db.query(`insert into leave_request_dates(leave_request_id,leave_date)
      select $1, unnest($2::date[])`, [requestId,[firstDay,middleDay,lastDay]]);
    await db.query(`insert into intake_submissions(bid_year_id,area_id,bidder_id,round_number,leave_request_id,submission_type,status,payload)
      values($1,$2,$3,$4,$5,'leave','approved','{"submittedBy":"AR"}')`, [year,area,id(903),round,requestId]);
    await db.query(`insert into leave_slots(bid_year_id,area_id,slot_date,slot_group,slot_code,status,bidder_id,slot_initials,source_leave_request_id)
      select $1,$2,unnest($3::date[]),'cpc','MOVE-TEST','approved',$4,'LR',$5`, [year,area,[firstDay,middleDay,lastDay],id(903),requestId]);
    const readSlots = () => db.query(`select id,slot_date::text,status,source_leave_request_id,bidder_id from leave_slots
      where bid_year_id=$1 and area_id=$2 and slot_date=any($3::date[]) and slot_code='MOVE-TEST' order by slot_date`,
      [year,area,[firstDay,middleDay,lastDay,destination]]);
    await db.query("delete from leave_slots where bid_year_id=$1 and area_id=$2 and slot_date=$3", [year,area,destination]);
    const originalSlots = (await readSlots()).rows;
    const before = (await db.query('select private.bidder_editor_snapshot($1,$2) data',[year,id(903)])).rows[0].data;
    const move = (from, to) => db.query('select public.move_approved_leave_date($1,$2,$3) result',[requestId,from,to]);

    await db.query("update bidders set role='controller' where id=$1", [id(901)]);
    await assert.rejects(() => move(middleDay,destination), /access is required/);
    await db.query("update bidders set role='intake' where id=$1", [id(901)]);
    await assert.rejects(() => move(middleDay,destination), /current round/);
    await db.query("update bidders set role='admin' where id=$1", [id(901)]);
    const saturday = round === 1 ? '2027-08-21' : '2027-09-18';
    await assert.rejects(() => move(middleDay,saturday), /bidder's RDO/);
    await assert.rejects(() => move(middleDay,firstDay), /another pending or approved request/);
    await assert.rejects(() => move(middleDay,destination), /No CPC leave slot is available/);
    assert.deepEqual((await db.query('select private.bidder_editor_snapshot($1,$2) data',[year,id(903)])).rows[0].data,before);
    assert.deepEqual((await readSlots()).rows,originalSlots);

    await db.query(`insert into leave_slots(bid_year_id,area_id,slot_date,slot_group,slot_code,status)
      values($1,$2,$3,'cpc','MOVE-TEST','open')`,[year,area,destination]);
    await db.exec('set role authenticated');
    assert.equal((await move(middleDay,destination)).rows[0].result.start_date, destination);
    await db.exec('reset role');
    await assert.rejects(() => move(middleDay,lastDay), /no longer on this approved bid/);
    const [first, released, last, moved] = (await readSlots()).rows;
    for (const [actual, original] of [[first,originalSlots[0]],[last,originalSlots[2]]]) {
      assert.equal(actual.id, original.id);
      assert.equal(actual.status, 'approved');
      assert.equal(actual.bidder_id, id(903));
      assert.notEqual(actual.source_leave_request_id, requestId);
    }
    assert.equal(released.status, 'open');
    assert.equal(moved.source_leave_request_id, requestId);
    const saved = (await db.query(`select request.requested_start_date::text as first, request.requested_end_date::text as last,
      day.leave_date::text as day, request.charged_days, submission.payload->>'submittedBy' as submitter
      from leave_requests request join leave_request_dates day on day.leave_request_id=request.id
      join intake_submissions submission on submission.leave_request_id=request.id
      where request.id=any($1::uuid[]) order by day.leave_date`, [[first.source_leave_request_id,last.source_leave_request_id,requestId]])).rows;
    assert.deepEqual(saved, [firstDay,lastDay,destination].map(day => ({first:day,last:day,day,charged_days:1,submitter:'AR'})));
    const history = (await queue()).rows[0].data.find(row=>row.id===requestId).leaveEditHistory;
    assert.ok(history.some(edit=>edit.before.start_date===middleDay && edit.after.start_date===destination));
  }
  console.log('PASS single-day moves in Rounds 1 and 4 preserve sibling reservations, roll back on conflicts, and record exact history.');
  console.log('PASS admin Round 1 date moves through both editors, RDO and duplicate rejection, capacity override, and three saved week buckets.');
  console.log('PASS database history includes old direct edits and bidder-editor snapshots, preserves scope and rejects anonymous reads.');
  console.log('PASS database current-round restrictions: intake roles/schedules, pilot/live, rounds 1–6, admin cross-round saves and editor rollback.');
} finally { await db.close(); }
