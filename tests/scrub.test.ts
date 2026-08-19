import { test } from "node:test";
import assert from "node:assert/strict";
import { closedByRedirect, atsCoordinates, isStale } from "../src/orchestrator/scrub.js";

test("closedByRedirect: verified dead-posting redirect shapes", () => {
  assert.equal(closedByRedirect("https://job-boards.greenhouse.io/2k?error=true"), true);
  assert.equal(closedByRedirect("https://apply.workable.com/mistywest/?not_found=true"), true);
  assert.equal(closedByRedirect("https://weworkremotely.com/"), true);
  assert.equal(closedByRedirect("https://weworkremotely.com/categories/remote-programming-jobs"), true);
});

test("closedByRedirect: live pages are not flagged", () => {
  assert.equal(closedByRedirect("https://job-boards.greenhouse.io/altoslabs/jobs/5812857004"), false);
  assert.equal(closedByRedirect("https://apply.workable.com/tecsys/j/63CC5101D0/apply"), false);
  assert.equal(closedByRedirect("https://weworkremotely.com/remote-jobs/datadog-partner-solutions-architect"), false);
  assert.equal(closedByRedirect("not a url"), false);
});

test("atsCoordinates: prefers raw, derives from URL for aggregator-sourced rows", () => {
  const base = { url: "https://builtin.com/job/x/1", applyUrl: null as string | null, raw: {} as Record<string, unknown> };
  assert.deepEqual(
    atsCoordinates({ ...base, ats: "greenhouse", applyUrl: "https://job-boards.greenhouse.io/2k/jobs/4567890" }),
    { boardToken: "2k", greenhouseId: "4567890" },
  );
  assert.deepEqual(
    atsCoordinates({ ...base, ats: "greenhouse", applyUrl: "https://job-boards.greenhouse.io/embed/job_app?for=samsara&token=123" }),
    { boardToken: "samsara", greenhouseId: "123" },
  );
  assert.deepEqual(
    atsCoordinates({ ...base, ats: "greenhouse", raw: { boardToken: "raw", greenhouseId: "1" }, applyUrl: "https://job-boards.greenhouse.io/2k/jobs/4567890" }),
    { boardToken: "raw", greenhouseId: "1" },
  );
  assert.deepEqual(
    atsCoordinates({ ...base, ats: "lever", applyUrl: "https://jobs.lever.co/waabi/09e213fd-70fb-4715-949a-891576309002/apply" }),
    { handle: "waabi", leverId: "09e213fd-70fb-4715-949a-891576309002" },
  );
  assert.deepEqual(
    atsCoordinates({ ...base, ats: "ashby", applyUrl: "https://jobs.ashbyhq.com/Merge%20Labs/5bb3a8fd-eb15-40aa-84ba-716026440000" }),
    { org: "Merge Labs", ashbyId: "5bb3a8fd-eb15-40aa-84ba-716026440000" },
  );
  assert.deepEqual(
    atsCoordinates({ ...base, ats: "workable", applyUrl: "https://apply.workable.com/mistywest/j/5F44D6F2BE/" }),
    { account: "mistywest", shortcode: "5F44D6F2BE" },
  );
  assert.deepEqual(atsCoordinates({ ...base, ats: "workable" }), { account: "", shortcode: "" });
});

test("isStale: only scored rows, only past the window, 0 disables", () => {
  const now = new Date("2026-08-19T00:00:00Z");
  const old = { postedAt: "2026-06-01T00:00:00Z", discoveredAt: "2026-06-02T00:00:00Z" };
  assert.equal(isStale({ ...old, status: "scored" }, 45, now), true);
  assert.equal(isStale({ ...old, status: "awaiting_approval" }, 45, now), false);
  assert.equal(isStale({ ...old, status: "approved" }, 45, now), false);
  assert.equal(isStale({ ...old, status: "scored" }, 0, now), false);
  assert.equal(isStale({ postedAt: null, discoveredAt: "2026-08-10T00:00:00Z", status: "scored" }, 45, now), false);
  // Falls back to discoveredAt when postedAt is missing.
  assert.equal(isStale({ postedAt: null, discoveredAt: "2026-06-01T00:00:00Z", status: "scored" }, 45, now), true);
});

test("hasVerifier: API-checkable rows are never candidates for the age backstop", async () => {
  const { hasVerifier } = await import("../src/orchestrator/scrub.js");
  const base = { url: "https://builtin.com/job/x/1", applyUrl: null as string | null, raw: {} as Record<string, unknown> };
  assert.equal(hasVerifier({ ...base, ats: "ashby", applyUrl: "https://jobs.ashbyhq.com/cohere/554a9380-ab50-4338-88a9-c6b8ab19d92e" }), true);
  assert.equal(hasVerifier({ ...base, ats: "workday", raw: { tenant: "t", wd: "wd5", site: "s", externalPath: "/job/x" } }), true);
  assert.equal(hasVerifier({ ...base, ats: "workday", applyUrl: "https://tr.wd5.myworkdayjobs.com/External/job/US/Eng_JREQ1" }), true);
  assert.equal(hasVerifier({ ...base, ats: null }), false); // aggregator: no verifier
  assert.equal(hasVerifier({ ...base, ats: "bamboohr" }), false);
  assert.equal(hasVerifier({ ...base, ats: "workable" }), false); // no coordinates derivable
});
