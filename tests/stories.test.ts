import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStory, tokenize, scoreStory, matchStories, storyAnswer } from "../src/stories/bank.js";

const MD = `# Rescued a failing onboarding by automating intake

tags: automation, client-communication, deadline
source: Example Co

**Situation:** Intake data arrived as inconsistent spreadsheets.

**Task:** Get onboarding back on schedule.

**Action:** Built a validation-and-import pipeline.

**Result:** Cleared the backlog in three days.

**Reflection:** Separate machine-certain from needs-a-human.
`;

test("parseStory extracts title, tags, source, and sections", () => {
  const s = parseStory(MD, "onboarding")!;
  assert.equal(s.title, "Rescued a failing onboarding by automating intake");
  assert.deepEqual(s.tags, ["automation", "client-communication", "deadline"]);
  assert.equal(s.source, "Example Co");
  assert.deepEqual(
    s.sections.map((x) => x.label),
    ["Situation", "Task", "Action", "Result", "Reflection"],
  );
});

test("parseStory rejects templates (no title or no Action)", () => {
  assert.equal(parseStory("tags: a\n**Situation:** x", "no-title"), null);
  assert.equal(parseStory("# Title only\n**Situation:** x", "no-action"), null);
});

test("tokenize drops stopwords and question boilerplate", () => {
  const tokens = tokenize("Tell me about a time you handled a tight deadline");
  assert.ok(tokens.includes("deadline"));
  assert.ok(tokens.includes("handled"));
  assert.ok(!tokens.includes("tell"));
  assert.ok(!tokens.includes("time"));
});

test("scoreStory weights tags over title over body", () => {
  const s = parseStory(MD, "onboarding")!;
  const tagHit = scoreStory(s, ["deadline"]); // tag +3 (not in title/body)
  const titleHit = scoreStory(s, ["rescued"]); // title only +2
  const bodyHit = scoreStory(s, ["backlog"]); // body only +1
  assert.equal(tagHit, 3);
  assert.equal(titleHit, 2);
  assert.equal(bodyHit, 1);
  assert.equal(scoreStory(s, ["deadline", "backlog"]), 4); // additive across tokens
});

test("matchStories ranks and returns the exact approved text", () => {
  const stories = [parseStory(MD, "onboarding")!];
  const matches = matchStories("Describe a time you dealt with a hard deadline", { stories });
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.story.id, "onboarding");
  assert.equal(
    matches[0]!.answer,
    storyAnswer(stories[0]!),
  );
  assert.match(matches[0]!.answer, /^Intake data arrived/);
  // Irrelevant question → no match rather than a forced one.
  assert.equal(matchStories("questions regarding relocation logistics", { stories }).length, 0);
});
