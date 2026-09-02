import { test } from "node:test";
import assert from "node:assert/strict";
import {
  screenOverall,
  screenVerdict,
  keywordCoverage,
  resumePageText,
  retailorDirective,
} from "../src/scoring/screener.js";

test("screenOverall is the rounded mean, and 0 for no categories", () => {
  assert.equal(screenOverall([{ score: 80 }, { score: 61 }, { score: 70 }]), 70);
  assert.equal(screenOverall([]), 0);
});

test("screenVerdict warns below the floor", () => {
  assert.equal(screenVerdict(59, 60, 1, 0), "warn");
  assert.equal(screenVerdict(60, 60, 1, 0), "pass");
});

test("screenVerdict warns on low keyword coverage only with enough keywords", () => {
  assert.equal(screenVerdict(80, 60, 0.2, 4), "warn");
  assert.equal(screenVerdict(80, 60, 0.2, 3), "pass"); // too few keywords to trust the fraction
  assert.equal(screenVerdict(80, 60, 0.5, 8), "pass");
});

test("keywordCoverage matches on significant tokens, not exact phrases", () => {
  const page = "Built n8n workflow automation and self-hosted LLM inference on Ollama.";
  assert.equal(keywordCoverage(["workflow automation"], page), 1);
  assert.equal(keywordCoverage(["Kubernetes"], page), 0);
  assert.equal(keywordCoverage(["workflow automation", "Kubernetes"], page), 0.5);
  // No keywords → vacuously covered (never a warn signal on its own).
  assert.equal(keywordCoverage([], page), 1);
});

test("resumePageText flattens what a screener actually reads", () => {
  const text = resumePageText({
    variantId: "v",
    variantVersion: 1,
    summary: "Automation builder.",
    skills: ["n8n", "TypeScript"],
    experiences: [
      {
        company: "Acme",
        title: "Ops Specialist",
        location: null,
        start: "2023-01",
        end: null,
        bullets: ["Shipped the intake pipeline."],
      },
    ],
    education: [{ school: "CompTIA", credential: "Security+", year: "2026" }],
  });
  for (const expected of [
    "Automation builder.",
    "n8n, TypeScript",
    "Ops Specialist Acme",
    "Shipped the intake pipeline.",
    "Security+, CompTIA (2026)",
  ]) {
    assert.ok(text.includes(expected), `missing: ${expected}`);
  }
});

test("retailorDirective folds weak spots and missing must-haves into one instruction", () => {
  const d = retailorDirective({
    weakSpots: ["lead with the automation work"],
    missingMustHaves: ["SQL"],
  });
  assert.match(d, /lead with the automation work/);
  assert.match(d, /SQL/);
  assert.match(d, /never imply/);
});
