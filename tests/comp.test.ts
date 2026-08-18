import { test } from "node:test";
import assert from "node:assert/strict";
import { extractStatedComp, assessComp, marketQueryTitle, marketQueryWhere } from "../src/comp/research.js";

test("extractStatedComp: annual ranges in common phrasings", () => {
  assert.deepEqual(extractStatedComp("Salary: $65,000 - $75,000 per year", "CAD"), { min: 65000, max: 75000, currency: "CAD", period: "year" });
  assert.deepEqual(extractStatedComp("Pay range $65k–$75k annually", "CAD"), { min: 65000, max: 75000, currency: "CAD", period: "year" });
  assert.deepEqual(extractStatedComp("compensation of 70,000 to 85,000 CAD per annum", "USD"), { min: 70000, max: 85000, currency: "CAD", period: "year" });
});

test("extractStatedComp: hourly and single amounts", () => {
  assert.deepEqual(extractStatedComp("Rate: $28 - $32 / hour", "CAD"), { min: 28, max: 32, currency: "CAD", period: "hour" });
  assert.deepEqual(extractStatedComp("This role pays $72,000 per year.", "CAD"), { min: 72000, max: 72000, currency: "CAD", period: "year" });
  assert.deepEqual(extractStatedComp("Starting at $30/hr", "CAD"), { min: 30, max: 30, currency: "CAD", period: "hour" });
});

test("extractStatedComp: ignores years, counts, and unrelated numbers", () => {
  assert.equal(extractStatedComp("Founded 2015 - 2025 growth; 3 - 5 years experience; team of 10 to 20", "CAD"), null);
  assert.equal(extractStatedComp("Manage budgets of $2,000,000 - $5,000,000", "CAD"), null); // implausible salary
  assert.equal(extractStatedComp("No pay listed here", "CAD"), null);
});

test("extractStatedComp: currency hints override the default", () => {
  assert.equal(extractStatedComp("USD $90,000 - $110,000 per year", "CAD")!.currency, "USD");
  assert.equal(extractStatedComp("£40,000 - £50,000 per annum", "CAD")!.currency, "GBP");
});

test("assessComp: stated range aims upper-middle, compares to floor", () => {
  const r = assessComp({ min: 60000, max: 80000, currency: "CAD", period: "year" }, null, { minSalary: 70000, currency: "CAD" });
  assert.equal(r.reliability, "stated");
  assert.equal(r.vsFloor, "straddles");
  assert.equal(r.expectationAnswer, "74,000 CAD (within the posted range)");
  assert.equal(assessComp({ min: 50000, max: 60000, currency: "CAD", period: "year" }, null, { minSalary: 70000, currency: "CAD" }).vsFloor, "below");
  assert.equal(assessComp({ min: 80000, max: 90000, currency: "CAD", period: "year" }, null, { minSalary: 70000, currency: "CAD" }).vsFloor, "above");
});

test("assessComp: hourly stated comp is annualized", () => {
  const r = assessComp({ min: 30, max: 30, currency: "CAD", period: "hour" }, null, { minSalary: 0, currency: "CAD" });
  assert.equal(r.rangeLow, 62400);
  assert.equal(r.vsFloor, "no_floor");
});

test("assessComp: market estimate gives a band; thin samples stay open", () => {
  const solid = assessComp(null, { mean: 70716, count: 12, query: { what: "IT support", where: "Toronto" } }, { minSalary: 0, currency: "CAD" });
  assert.equal(solid.reliability, "market");
  assert.equal(solid.rangeLow, 62230);
  assert.match(solid.expectationAnswer, /^62,000–79,000 CAD/);
  const thin = assessComp(null, { mean: 70716, count: 3, query: { what: "x", where: null } }, { minSalary: 0, currency: "CAD" });
  assert.equal(thin.reliability, "thin");
  assert.equal(thin.expectationAnswer, "Open to discussion");
});

test("assessComp: nothing known → unknown, open answer", () => {
  const r = assessComp(null, null, { minSalary: 70000, currency: "CAD" });
  assert.equal(r.reliability, "unknown");
  assert.equal(r.vsFloor, "unknown");
  assert.equal(r.expectationAnswer, "Open to discussion");
});

test("market query helpers de-noise title and location", () => {
  assert.equal(marketQueryTitle("IT Support Specialist (Remote) - Toronto"), "IT Support Specialist");
  assert.equal(marketQueryTitle("Junior Systems Administrator | Hybrid"), "Junior Systems Administrator");
  assert.equal(marketQueryWhere("Toronto, ON, Canada"), "Toronto");
  assert.equal(marketQueryWhere("Remote - Canada"), null);
  assert.equal(marketQueryWhere(null), null);
});

test("plausibleAdapterComp rejects mis-parsed structured comp", async () => {
  const { plausibleAdapterComp } = await import("../src/comp/research.js");
  assert.equal(plausibleAdapterComp({ min: 152, max: 9000, currency: "USD", period: "year" }), null);
  assert.equal(plausibleAdapterComp({ min: 225300, max: 3617500, currency: "USD", period: "year" }), null);
  assert.deepEqual(plausibleAdapterComp({ min: 120000, max: 160000, currency: "USD", period: "year" }), { min: 120000, max: 160000, currency: "USD", period: "year" });
  assert.equal(plausibleAdapterComp(null), null);
});

test("ashby parseComp handles decimal-K, currency prefixes, and hourly", async () => {
  const { parseComp } = await import("../src/discovery/ashby.js");
  assert.deepEqual(parseComp("CA$151.2K – CA$189K • Offers Equity"), { min: 151200, max: 189000, currency: "CAD", period: "year" });
  assert.deepEqual(parseComp("$120K – $160K"), { min: 120000, max: 160000, currency: "USD", period: "year" });
  assert.deepEqual(parseComp("€110.5K – €181.5K • Offers Equity • Multiple Ranges"), { min: 110500, max: 181500, currency: "EUR", period: "year" });
  assert.deepEqual(parseComp("CA$25.00 – CA$26.50 per hour"), { min: 25, max: 26.5, currency: "CAD", period: "hour" });
  assert.equal(parseComp(undefined), null);
});
