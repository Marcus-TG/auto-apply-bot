import { test } from "node:test";
import assert from "node:assert/strict";
import { prefilter, type CandidateProfile } from "../src/scoring/prefilter.js";
import type { JobPosting } from "../src/types/index.js";

const profile = (over: Partial<CandidateProfile["preferences"]> = {}): CandidateProfile => ({
  preferences: {
    remote: ["remote", "hybrid", "onsite"],
    locations: ["Burlington", "Toronto", "Remote - Canada"],
    minSalary: 0,
    salaryCurrency: "CAD",
    seniority: ["entry", "junior"],
    mustHaveKeywords: [],
    excludeKeywords: [],
    excludeCompanies: [],
    ...over,
  },
  workAuthorization: { authorizedIn: ["Canada"], requiresSponsorship: false },
});

const job = (over: Partial<JobPosting> = {}): JobPosting => ({
  id: "j1",
  source: "manual",
  ats: null,
  company: "Acme",
  title: "IT Support Technician",
  location: "Toronto, ON",
  remote: "onsite",
  url: "https://example.com/job",
  applyUrl: null,
  description: "Support end users and image laptops.",
  compensation: null,
  postedAt: null,
  discoveredAt: "2026-09-01T00:00:00.000Z",
  raw: {},
  ...over,
});

test("partTimeOnly rejects stated full-time roles", () => {
  const p = profile({ partTimeOnly: true });
  assert.match(
    prefilter(job({ description: "This is a full-time permanent position." }), p) ?? "",
    /part-time only/,
  );
  assert.match(
    prefilter(job({ description: "Schedule: 40 hours per week on site." }), p) ?? "",
    /part-time only/,
  );
});

test("partTimeOnly passes part-time, flexible, and unstated schedules", () => {
  const p = profile({ partTimeOnly: true });
  assert.equal(prefilter(job({ title: "Part-Time IT Support Technician" }), p), null);
  assert.equal(
    prefilter(job({ description: "Full-time or part-time, flexible scheduling available." }), p),
    null,
  );
  assert.equal(prefilter(job({ description: "15-20 hours per week, weekends." }), p), null);
  assert.equal(prefilter(job(), p), null); // says nothing about schedule
});

test("partTimeOnly uses structured employment type when the text is silent", () => {
  const p = profile({ partTimeOnly: true });
  assert.match(
    prefilter(job({ raw: { employmentType: "FullTime" } }), p) ?? "",
    /source metadata says full-time/,
  );
  assert.match(
    prefilter(job({ raw: { employmentType: "Full time" } }), p) ?? "", // Workday timeType
    /source metadata says full-time/,
  );
  assert.match(
    prefilter(job({ raw: { jobType: "full_time" } }), p) ?? "", // Remotive job_type
    /source metadata says full-time/,
  );
  assert.equal(prefilter(job({ raw: { employmentType: "PartTime" } }), p), null);
  assert.equal(prefilter(job({ raw: { employmentType: "Contract" } }), p), null);
  // Text offering a part-time option overrides the metadata.
  assert.equal(
    prefilter(
      job({
        raw: { employmentType: "FullTime" },
        description: "Full-time or part-time, flexible scheduling available.",
      }),
      p,
    ),
    null,
  );
});

test("full-time roles pass when partTimeOnly is off", () => {
  assert.equal(prefilter(job({ description: "Full-time permanent position." }), profile()), null);
});
