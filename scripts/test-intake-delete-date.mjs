import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../bidding.js", import.meta.url), "utf8");
const start = source.indexOf("function renderApprovedLeaveDateRemoval(");
const end = source.indexOf("\nfunction syncApprovedLeaveDatePicker", start);
const keys = ["2027-06-07", "2027-06-08", "2027-06-09"];
const item = { id: "range", supabaseRequestId: "request-1", initials: "AB", status: "Approved" };
const row = { id: "request-1", round_number: 1 };
let allowed = true;
let open = true;
let confirmed = false;
let valid = true;
let editingBidder = false;
let prompt = "";
const calls = [];
const reloads = [];
const select = { value: keys[1], reportValidity: () => valid };
const button = {
  dataset: { saveLeaveDateRemoval: "request-1" },
  closest(selector) {
    if (selector === "[data-bidder-editor-form]") return editingBidder;
    return { querySelector: () => select };
  },
};
const context = vm.createContext({
  escapeHtml: (value) => value,
  formatCalendarDate: (key) => key,
  intakeQueue: [item],
  hasIntakeAccess: () => allowed,
  intakeLeaveRoundIsOpen: () => open,
  intakeItemRound: () => 1,
  hasSystemAdminAccess: () => true,
  currentUser: { role: "admin" },
  roundOneAdminEditNotice: "Round 1 notice",
  bidderEditor: { person: { id: "bidder-1", initials: "AB" }, record: { snapshot: { leave: [row] } }, initialDraft: "{}" },
  bidderEditorDraft: () => ({}),
  bidderEditorSetBusy() {},
  loadBidderEditor: async (id) => reloads.push(id),
  window: { confirm: (message) => { prompt = message; return confirmed; } },
  supabaseClient: () => ({ rpc: async (name, args) => { calls.push({ name, args: { ...args } }); return {}; } }),
  supabaseState: { connected: true },
  document: { querySelector: () => null },
  activeOverrideId: item.id,
  showActionFeedback() {},
  refreshBiddingAfterIntakeDecision: async () => {},
  renderApp() {},
});
vm.runInContext(source.slice(start, end), context);

const markup = context.renderApprovedLeaveDateRemoval(item.supabaseRequestId, keys);
for (const key of keys) assert(markup.includes(`<option value="${key}">${key}</option>`));
assert.match(markup, /<option value="">Choose an approved date/);
assert.equal(context.renderApprovedLeaveDateRemoval("", keys), "");

valid = false;
await context.removeApprovedLeaveDate(button);
assert.equal(prompt, "", "An empty selection must not prompt");
valid = true;
await context.removeApprovedLeaveDate(button);
assert.equal(calls.length, 0);
assert.match(prompt, /AB.*2027-06-08/);
assert.match(prompt, /All other approved dates will stay booked/);

confirmed = true;
allowed = false;
await assert.rejects(context.removeApprovedLeaveDate(button), /Reload the approved bid/);
allowed = true;
open = false;
await assert.rejects(context.removeApprovedLeaveDate(button), /Reload the approved bid/);
open = true;
assert.equal(calls.length, 0);

await context.removeApprovedLeaveDate(button);
assert.deepEqual(calls, [{ name: "remove_approved_leave_date", args: { request_id: "request-1", original_date: keys[1] } }]);
assert.equal(context.activeOverrideId, null);

editingBidder = true;
context.bidderEditor.initialDraft = '{"rdo":"unsaved"}';
await assert.rejects(context.removeApprovedLeaveDate(button), /Save or discard/);
context.bidderEditor.initialDraft = "{}";
await context.removeApprovedLeaveDate(button);
assert.deepEqual(calls[1], calls[0]);
assert.deepEqual(reloads, ["bidder-1"]);
assert.match(source, /renderApprovedLeaveDateRemoval\(item\.supabaseRequestId, leaveDateKeysForItem\(item\)\)/);
assert.match(source, /renderApprovedLeaveDateRemoval\(row\.id,/);
console.log("PASS individual date options, confirmation, exact request and date, access guards, and bidder reload");
