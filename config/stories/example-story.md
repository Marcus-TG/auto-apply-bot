# Rescued a failing client onboarding by automating the intake pipeline

tags: automation, client-communication, deadline, workflow, ownership
source: Example Co (replace with your real project/company)

**Situation:** A new client's onboarding was stalled: their intake data arrived
as inconsistent spreadsheets and the manual cleanup was two weeks behind with a
launch date fixed.

**Task:** Get the onboarding back on schedule without adding headcount, and make
sure the same bottleneck couldn't recur for the next client.

**Action:** Built a validation-and-import pipeline that normalized the
spreadsheets, flagged only the genuinely ambiguous rows for human review, and
posted a daily progress summary to the shared channel so the client saw movement.

**Result:** Cleared the two-week backlog in three days and the launch shipped on
time; the pipeline became the standard intake path for every client after that.

**Reflection:** The unlock wasn't the code, it was separating "machine-certain"
from "needs a human" so people only touched the 5% that deserved judgment.

<!--
This file is the committed example and is ignored by the matcher (example-*).
Write one real story per file in this directory (they stay untracked, like
config/projects/): a # title, a tags: line with the topics interviewers ask
about, and the five bold sections above. The bot only ever SELECTS and quotes
these files verbatim; it never writes or embellishes a story.
-->
