import { test } from "node:test";
import assert from "node:assert/strict";
import { computeCadence, CADENCE } from "../src/followups/cadence.js";

const at = (iso: string) => new Date(iso);
const base = {
  submittedAt: "2026-08-01T12:00:00.000Z",
  statusUpdatedAt: null,
  lastActionAt: null,
  actionCount: 0,
};

test("terminal statuses need no action", () => {
  for (const status of ["rejected", "offer"] as const) {
    const r = computeCadence({ ...base, status }, at("2026-09-01T00:00:00Z"));
    assert.equal(r.state, "none");
    assert.equal(r.action, null);
  }
});

test("interview: thank-you goes urgent a day after the status change", () => {
  const input = { ...base, status: "interview" as const, statusUpdatedAt: "2026-08-10T12:00:00.000Z" };
  assert.equal(computeCadence(input, at("2026-08-10T18:00:00Z")).state, "waiting");
  const overdue = computeCadence(input, at("2026-08-12T00:00:00Z"));
  assert.equal(overdue.state, "urgent");
  assert.match(overdue.action!, /thank-you/);
});

test("interview: a logged action after the status change clears it", () => {
  const r = computeCadence(
    {
      ...base,
      status: "interview",
      statusUpdatedAt: "2026-08-10T12:00:00.000Z",
      lastActionAt: "2026-08-11T00:00:00.000Z",
      actionCount: 1,
    },
    at("2026-08-20T00:00:00Z"),
  );
  assert.equal(r.state, "waiting");
});

test("screening: quiet thread comes due after the nudge window", () => {
  const input = { ...base, status: "screening" as const, statusUpdatedAt: "2026-08-10T00:00:00.000Z" };
  assert.equal(computeCadence(input, at("2026-08-12T00:00:00Z")).state, "waiting");
  assert.equal(computeCadence(input, at("2026-08-13T00:00:00Z")).state, "due");
});

test("screening: a logged nudge restarts the clock", () => {
  const r = computeCadence(
    {
      ...base,
      status: "screening",
      statusUpdatedAt: "2026-08-10T00:00:00.000Z",
      lastActionAt: "2026-08-14T00:00:00.000Z",
      actionCount: 1,
    },
    at("2026-08-15T00:00:00Z"),
  );
  assert.equal(r.state, "waiting");
});

test("applied: waiting inside the first week, due after it", () => {
  const input = { ...base, status: "applied" as const };
  assert.equal(computeCadence(input, at("2026-08-05T00:00:00Z")).state, "waiting");
  const due = computeCadence(input, at("2026-08-09T00:00:00Z"));
  assert.equal(due.state, "due");
  assert.match(due.action!, /1 of 2/);
});

test("applied: second nudge is timed from the first, then the row goes cold", () => {
  const afterFirst = computeCadence(
    { ...base, status: "applied", lastActionAt: "2026-08-08T12:00:00.000Z", actionCount: 1 },
    at("2026-08-10T00:00:00Z"),
  );
  assert.equal(afterFirst.state, "waiting");
  const secondDue = computeCadence(
    { ...base, status: "applied", lastActionAt: "2026-08-08T12:00:00.000Z", actionCount: 1 },
    at("2026-08-16T00:00:00Z"),
  );
  assert.equal(secondDue.state, "due");
  const spent = computeCadence(
    { ...base, status: "applied", lastActionAt: "2026-08-16T00:00:00.000Z", actionCount: CADENCE.appliedMaxNudges },
    at("2026-09-01T00:00:00Z"),
  );
  assert.equal(spent.state, "cold");
});

test("applied: never-nudged stale application goes cold, not due", () => {
  const r = computeCadence({ ...base, status: "applied" }, at("2026-08-23T00:00:00Z"));
  assert.equal(r.state, "cold");
});
