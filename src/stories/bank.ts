/**
 * STAR story bank: the bullet bank's counterpart for narratives.
 *
 * Bespoke form questions ("tell us about a time...") and interview prep are the
 * one place free-text answers used to be improvised on the spot. Stories fix
 * that the same way the bullet bank fixes resumes: the user pre-approves each
 * story once (config/stories/*.md, one story per file, synced like projects/),
 * and this module only SELECTS and returns their exact text — matching is
 * plain token scoring, zero LLM, so nothing here can invent a claim.
 *
 * Format per file (labels are what the parser keys on):
 *   # Title of the story
 *   tags: comma, separated, topics
 *   source: which project/company it comes from
 *   **Situation:** ...   **Task:** ...   **Action:** ...   **Result:** ...
 *   **Reflection:** ...  (optional — the senior-candidate "what I learned" line)
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface Story {
  /** Filename without extension. */
  id: string;
  title: string;
  tags: string[];
  source: string | null;
  sections: { label: string; text: string }[];
}

const SECTION_LABELS = ["Situation", "Task", "Action", "Result", "Reflection"] as const;

/** One story per file. Returns null for templates (no title or no Action). */
export function parseStory(md: string, id: string): Story | null {
  const title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim();
  if (!title) return null;

  const tags = (/^tags:\s*(.+)$/im.exec(md)?.[1] ?? "")
    .split(/[,;]/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const source = /^source:\s*(.+)$/im.exec(md)?.[1]?.trim() ?? null;

  const sections: Story["sections"] = [];
  const rx = /\*\*(Situation|Task|Action|Result|Reflection)[^:*]*:\*\*\s*([\s\S]*?)(?=\*\*(?:Situation|Task|Action|Result|Reflection)[^:*]*:\*\*|$)/gi;
  for (const m of md.matchAll(rx)) {
    const label = SECTION_LABELS.find((l) => l.toLowerCase() === m[1]!.toLowerCase())!;
    const text = m[2]!.trim();
    if (text) sections.push({ label, text });
  }
  if (!sections.some((s) => s.label === "Action")) return null; // template, not a story
  return { id, title, tags, source, sections };
}

export function loadStories(dir = "config/stories"): Story[] {
  const abs = resolve(process.cwd(), dir);
  let files: string[];
  try {
    files = readdirSync(abs).filter((f) => f.endsWith(".md") && !f.startsWith("example-"));
  } catch {
    return []; // no bank yet — every consumer treats that as "no matches"
  }
  return files
    .map((f) => parseStory(readFileSync(resolve(abs, f), "utf8"), f.replace(/\.md$/, "")))
    .filter((s): s is Story => s !== null);
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "you", "your", "about",
  "tell", "time", "when", "what", "how", "did", "have", "has", "was", "were",
  "describe", "give", "example", "situation", "would", "could", "please", "share",
]);

export function tokenize(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9+#.]+/)
        .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
    ),
  ];
}

/**
 * Bag-of-words relevance (career-ops' weighting): a question token hitting a
 * tag +3, the title +2, the body +1. Optional extra context (the JD) counts
 * only against tags, +2 per hit, so it steers rather than dominates.
 */
export function scoreStory(story: Story, questionTokens: string[], contextTokens: string[] = []): number {
  const title = story.title.toLowerCase();
  const body = story.sections.map((s) => s.text).join(" ").toLowerCase();
  let score = 0;
  for (const t of questionTokens) {
    if (story.tags.some((tag) => tag.includes(t))) score += 3;
    if (title.includes(t)) score += 2;
    if (body.includes(t)) score += 1;
  }
  for (const t of contextTokens) {
    if (story.tags.some((tag) => tag.includes(t))) score += 2;
  }
  return score;
}

/** The story's exact approved text as pasteable prose (Reflection included). */
export function storyAnswer(story: Story): string {
  return story.sections.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim();
}

export function matchStories(
  question: string,
  opts: { context?: string; top?: number; stories?: Story[] } = {},
): { story: Story; score: number; answer: string }[] {
  const stories = opts.stories ?? loadStories();
  const q = tokenize(question);
  const ctx = opts.context ? tokenize(opts.context) : [];
  return stories
    .map((story) => ({ story, score: scoreStory(story, q, ctx), answer: storyAnswer(story) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.top ?? 3);
}
