# Harbor execution and builtin fidelity

Filed 2026-12-15. Closed with the Harbor evaluation, which the project owner confirmed complete. The host record is in `asterism/plans/archived/todo-2026-12-15-harbor-evaluation.md`.

## Original comparison

At `asterism-plugins` revision `3cc08af` and `asterism` revision `5177332f`, the trial entry assembled its own workspace and submitted input after creation. Builtin could prepare input during creation. An unexpected subscription closure could also produce different outcomes. Those differences motivated a comparison of session assembly, turn boundaries and usage attribution.

## Implementation at closure

The comparison below uses plugin revision `2079742` and host revision `7db2422f`. These identify the code inspected at closure. The exact revisions used for the evaluation were not recorded here.

- [HarborTrialCommand](../../src/runtime.ts) and the builtin headless conversation command both invoke `ConversationEntry` to assemble the Session, then use public builtin messages to submit input, observe completion and cancel the Agent. Harbor waits for a settled turn from the trial Agent. An unexpected subscription closure reports an unavailable boundary. Builtin additionally tracks acceptance by submission ID and checks that the end position is on the current history path.
- The [installed agent](../../python/asterism_harbor/agent.py) runs one non-interactive instruction in a fresh data directory inside the task environment. The evaluator supplies the host and builtin configurations. Personal skills are disabled. The task Directory and any extra resource creations are selected for the trial.
- The [ATIF exporter](../../src/atif.ts) derives steps from the primary Agent and aggregates usage from timeline execution records across Agents through the observed end position. Child activity can therefore contribute to totals without appearing as primary Agent steps. The exporter can include recorded thinking text or summaries, tool arguments and observations. The original expectation that private reasoning would be excluded is unverified.
- [Trial outcome handling](../../src/trial-outcome.ts) keeps completed and limited turns eligible for grading. Failed and cancelled turns result in a nonzero process exit after artifact export.

## Evidence and limits

The evaluation confirmation closes this plan. It establishes neither identical desktop and headless behavior nor a scoring advantage. The original comparison proposed matched input replays, cancellation and observer-loss checks, child and partial-tool usage reconciliation, clean Linux installation checks, oracle and no-op controls, and a hello-world pilot. This record contains no independent results for those checks or evidence of artifact clearance for publication.
