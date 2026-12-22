import { test } from "node:test";
import assert from "node:assert/strict";
import { expandOccurrences, nextOccurrence, zonedToUtc, isValidTimeZone } from "../functions/_lib/recurrence.js";

const ms = (s) => Date.parse(s);

test("non-repeating event appears once, only inside the range", () => {
  const e = { id: "e", starts_at: "2027-05-01T10:00:00Z", recurrence: null };
  assert.equal(expandOccurrences(e, ms("2027-05-01T00:00:00Z"), ms("2027-05-02T00:00:00Z")).length, 1);
  assert.equal(expandOccurrences(e, ms("2027-06-01T00:00:00Z"), ms("2027-07-01T00:00:00Z")).length, 0);
});

test("weekly series expands to every week in range and keeps duration, series id and index", () => {
  const e = { id: "w", starts_at: "2027-01-04T10:00:00Z", ends_at: "2027-01-04T11:30:00Z", recurrence: "weekly" };
  const out = expandOccurrences(e, ms("2027-01-01T00:00:00Z"), ms("2027-01-31T23:59:59Z"));
  assert.deepEqual(out.map((o) => o.starts_at.slice(0, 10)), ["2027-01-04", "2027-01-11", "2027-01-18", "2027-01-25"]);
  assert.equal(out[2].ends_at, "2027-01-18T11:30:00.000Z");
  assert.equal(out[2].series_id, "w");
  assert.equal(out[2].occurrence_index, 2);
});

test("a series that began years ago still lands in a distant window (skip-ahead, not a long walk)", () => {
  const e = { id: "old", starts_at: "2020-01-06T09:00:00Z", recurrence: "weekly" };
  const out = expandOccurrences(e, ms("2027-03-01T00:00:00Z"), ms("2027-03-31T23:59:59Z"));
  assert.equal(out.length, 5); // Mondays: Mar 1, 8, 15, 22, 29
  assert.ok(out.every((o) => new Date(o.starts_at).getUTCDay() === 1));
});

test("monthly on the 31st clamps to month end without drifting", () => {
  const e = { id: "m", starts_at: "2027-01-31T10:00:00Z", recurrence: "monthly" };
  const out = expandOccurrences(e, ms("2027-01-01T00:00:00Z"), ms("2027-06-01T00:00:00Z"));
  assert.deepEqual(out.map((o) => o.starts_at.slice(0, 10)), ["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
});

test("yearly on Feb 29 lands on Feb 28 in common years and Feb 29 in leap years", () => {
  const e = { id: "y", starts_at: "2028-02-29T08:00:00Z", recurrence: "yearly" };
  const out = expandOccurrences(e, ms("2028-01-01T00:00:00Z"), ms("2032-12-31T00:00:00Z"));
  assert.deepEqual(out.map((o) => o.starts_at.slice(0, 10)), ["2028-02-29", "2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
});

test("recurrence_until is inclusive and stops the series", () => {
  const e = { id: "u", starts_at: "2027-01-01T10:00:00Z", recurrence: "daily", recurrence_until: "2027-01-03T10:00:00Z" };
  const out = expandOccurrences(e, ms("2027-01-01T00:00:00Z"), ms("2027-02-01T00:00:00Z"));
  assert.equal(out.length, 3);
});

test("a daily 9am Los Angeles event stays 9am local across the March 2027 DST change", () => {
  const e = { id: "d", starts_at: "2027-03-12T17:00:00Z", recurrence: "daily", timezone: "America/Los_Angeles" }; // 09:00 PST
  const out = expandOccurrences(e, ms("2027-03-12T00:00:00Z"), ms("2027-03-17T00:00:00Z"));
  assert.deepEqual(out.map((o) => o.starts_at.slice(11, 16)), ["17:00", "17:00", "16:00", "16:00", "16:00"]); // Mar 14 is the first PDT day
});

test("without a timezone a series follows UTC (no DST shift)", () => {
  const e = { id: "d", starts_at: "2027-03-12T17:00:00Z", recurrence: "daily" };
  const out = expandOccurrences(e, ms("2027-03-12T00:00:00Z"), ms("2027-03-17T00:00:00Z"));
  assert.ok(out.every((o) => o.starts_at.slice(11, 16) === "17:00"));
});

test("zonedToUtc resolves a wall-clock time inside the spring-forward gap forward", () => {
  const utc = zonedToUtc({ y: 2027, mo: 3, d: 14, h: 2, mi: 30, s: 0 }, "America/Los_Angeles"); // does not exist locally
  assert.equal(new Date(utc).toISOString(), "2027-03-14T10:30:00.000Z");
});

test("an invalid timezone is ignored", () => {
  assert.equal(isValidTimeZone("Not/AZone"), false);
  const e = { id: "d", starts_at: "2027-03-12T17:00:00Z", recurrence: "daily", timezone: "Not/AZone" };
  assert.equal(expandOccurrences(e, ms("2027-03-12T00:00:00Z"), ms("2027-03-14T00:00:00Z")).length, 2);
});

test("max caps the output", () => {
  const e = { id: "d", starts_at: "2027-01-01T00:00:00Z", recurrence: "daily" };
  assert.equal(expandOccurrences(e, ms("2027-01-01T00:00:00Z"), ms("2030-01-01T00:00:00Z"), { max: 10 }).length, 10);
});

test("garbage start dates yield nothing instead of throwing", () => {
  assert.deepEqual(expandOccurrences({ id: "x", starts_at: "nope", recurrence: "daily" }, 0, 1e15), []);
});

test("nextOccurrence is strictly after the given instant and null once the series has ended", () => {
  const e = { id: "w", starts_at: "2027-01-04T10:00:00Z", recurrence: "weekly" };
  assert.equal(nextOccurrence(e, ms("2027-01-11T10:00:00Z")).starts_at, "2027-01-18T10:00:00.000Z");
  assert.equal(nextOccurrence({ ...e, recurrence_until: "2027-01-10T00:00:00Z" }, ms("2027-01-04T10:00:00Z")), null);
  assert.equal(nextOccurrence({ ...e, recurrence: null }, 0), null);
});
