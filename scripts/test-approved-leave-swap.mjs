import assert from 'node:assert/strict';
import fs from 'node:fs';

// Set PGLITE_MODULE when testing with PGlite installed outside this workspace.
const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const read = path => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');

const db = new PGlite();
await db.exec(`create role anon; create role authenticated; create schema auth; create schema private;
create function auth.uid() returns uuid language sql as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
create function auth.jwt() returns jsonb language sql as $$select jsonb_build_object('email',current_setting('test.email',true))$$;`);
for (const file of ['schema.sql','seed.sql','ghost_bidding.sql','transactional_bidding.sql','high_priority_bidding_fixes.sql','rdo_line_eligibility.sql','leave_submission_preflight.sql','resolve_bidding_sql_conflicts.sql','holiday_leave_round_rules.sql','member_leave_request_management.sql','member_leave_request_replacement.sql','reject_unchanged_leave_rebid.sql','admin_leave_request_edit.sql','admin_bidder_editor.sql','round_one_flexible_week_buckets.sql','round_two_three_rdo_limits.sql','round_four_holiday_allowances.sql','bid_line_import.sql','rls_area_policies.sql','active_bid_year.sql','tmu_calendar_display.sql']) {
  await db.exec(read('database/' + file).replaceAll(/create extension if not exists pgcrypto[^;]*;/g, ''));
}
for (const file of ['20261020193700_leave_date_history_and_current_round_access.sql','20261020210758_self_contained_leave_date_reviewer_access.sql','20261105155512_configurable_leave_over_accrual.sql','20261105160001_leave_approval_over_accrual_policy.sql','20261202120000_swap_approved_leave_dates.sql','20261202190000_restrict_approved_leave_swap_eligibility.sql','20261206120000_allow_tmu_tmc_leave_swaps.sql']) {
  await db.exec(read('supabase/migrations/' + file));
}
const first = async (sql, args) => (await db.query(sql, args)).rows[0];
const { id: year } = await first("select id from bid_years where bid_year=2027");
const { area_id: area } = await first("select area_id from bidders where initials='SH'");
async function bidder(initials, role, bidRole) {
  return first(`insert into bidders (area_id, auth_user_id, first_name, last_name, initials, email, role, bid_role, leave_slot_allowance)
    values ($1, gen_random_uuid(), 'Test', $2, $2, $2||'@example.test', $3, $4, 80) returning *`, [area, initials, role, bidRole]);
}
const [admin, intake, a, b] = await Promise.all([
  bidder('ZA', 'admin', 'ADM'), bidder('ZI', 'intake', 'CPC'),
  bidder('ZX', 'controller', 'CPC'), bidder('ZY', 'controller', 'CPC')
]);
async function auth(profile) {
  await db.query("select set_config('test.uid',$1,false), set_config('test.email',$2,false)", [profile.auth_user_id, profile.email]);
}
const dateA = '2027-03-19', dateB = '2027-04-01';
async function approved(bidder, date) {
  const row = await first(`insert into leave_requests (bid_year_id,bidder_id,requested_start_date,requested_end_date,charged_days,round_number,priority,status)
    values ($1,$2,$3,$3,1,4,1,'approved') returning id`, [year, bidder.id, date]);
  await db.query("insert into leave_request_dates (leave_request_id,leave_date,charged,is_rdo,is_holiday,is_holiday_in_lieu) values ($1,$2,true,false,false,false)", [row.id,date]);
  await db.query("delete from leave_slots where bid_year_id=$1 and area_id=$2 and slot_date=$3 and slot_group='cpc'", [year,area,date]);
  await db.query(`insert into leave_slots (bid_year_id,area_id,slot_date,slot_group,slot_code,bidder_id,slot_initials,status,source_leave_request_id)
    values ($1,$2,$3,'cpc','TEST',$4,$5,'approved',$6)`, [year,area,date,bidder.id,bidder.initials,row.id]);
  return row.id;
}
const requestA = await approved(a, dateA), requestB = await approved(b, dateB);
const swap = () => first('select public.swap_approved_leave_dates($1,$2,$3,$4) as id',[requestA,dateA,requestB,dateB]);
const dates = async () => (await db.query("select leave_request_id, leave_date::text from leave_request_dates where leave_request_id in ($1,$2) order by leave_request_id",[requestA,requestB])).rows;
await auth(intake);
await db.exec('set role authenticated');
await assert.rejects(swap(), /administrator access is required/);
await db.exec('reset role');
await auth(admin);
const otherArea = await first('select id from areas where id <> $1 limit 1', [area]);
await db.query('update bidders set area_id=$2 where id=$1', [b.id, otherArea.id]);
await db.exec('set role authenticated');
await assert.rejects(swap(), /from the same area/);
await db.exec('reset role');
for (const bidRole of ['D-DEV', 'GL', 'TMC']) {
  await db.query('update bidders set area_id=$2, bid_role=$3 where id=$1', [b.id, area, bidRole]);
  await db.exec('set role authenticated');
  await assert.rejects(swap(), /same area and category/);
  await db.exec('reset role');
}
await db.query("update bidders set bid_role='CPC' where id=$1", [b.id]);
const duplicate = await first(`insert into leave_requests (bid_year_id,bidder_id,requested_start_date,requested_end_date,charged_days,round_number,priority,status)
  values ($1,$2,$3,$3,1,4,2,'pending') returning id`,[year,b.id,dateA]);
await db.query("insert into leave_request_dates (leave_request_id,leave_date,charged,is_rdo,is_holiday,is_holiday_in_lieu) values ($1,$2,true,false,false,false)",[duplicate.id,dateA]);
const originalDates = await dates();
const slots = async () => (await db.query("select * from leave_slots where source_leave_request_id in ($1,$2) order by id",[requestA,requestB])).rows;
const originalSlots = await slots();
await db.exec('set role authenticated');
await assert.rejects(swap(), /already has one or more replacement dates/);
await db.exec('reset role');
assert.deepEqual(await dates(), originalDates);
assert.deepEqual(await slots(), originalSlots);
assert.equal((await first("select count(*)::int as total from audit_events where entity_id in ($1,$2)", [requestA, requestB])).total, 0);
await db.query('delete from leave_requests where id=$1',[duplicate.id]);
await db.exec('set role authenticated');
assert.match((await swap()).id,/^[a-f0-9-]{36}$/);
await assert.rejects(swap(), /approved dates have changed/);
await db.exec('reset role');
assert.deepEqual(Object.fromEntries((await dates()).map(row => [row.leave_request_id,row.leave_date])),{[requestA]:dateB,[requestB]:dateA});
assert.deepEqual(Object.fromEntries((await slots()).map(row => [row.slot_initials,row.slot_date.toISOString().slice(0,10)])),{ZX:dateB,ZY:dateA});
assert.equal((await first("select count(*)::int as total from audit_events where event_type='approved_leave_dates_swapped'")).total,1);
await db.query("update bidders set bid_role=case when id=$1 then 'R-DEV' else 'D-DEV' end where id in ($1,$2)", [a.id,b.id]);
await db.query("update leave_slots set slot_group='dev' where source_leave_request_id in ($1,$2)", [requestA,requestB]);
await db.exec('set role authenticated');
const devSwap = await first('select public.swap_approved_leave_dates($1,$2,$3,$4) as id', [requestA,dateB,requestB,dateA]);
await db.exec('reset role');
assert.match(devSwap.id, /^[a-f0-9-]{36}$/);
assert.deepEqual(await dates(), originalDates);
const tmu = await first("select id from areas where code='tmu'");
await db.query("update bidders set bid_role='TMC', area_id=$3 where id in ($1,$2)", [a.id,b.id,tmu.id]);
await db.query("update leave_slots set area_id=$3, slot_group='cpc' where source_leave_request_id in ($1,$2)", [requestA,requestB,tmu.id]);
await db.exec('set role authenticated');
assert.match((await swap()).id, /^[a-f0-9-]{36}$/);
await db.exec('reset role');
assert.deepEqual(Object.fromEntries((await dates()).map(row => [row.leave_request_id,row.leave_date])),{[requestA]:dateB,[requestB]:dateA});
console.log('PASS same-area CPC and DEV swaps, TMU TMC swaps, eligibility checks, stale retry, rollback and audit');
await db.close();
