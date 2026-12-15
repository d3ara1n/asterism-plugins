# Validate Asterism on Terminal-Bench 2.1

Filed 2026-12-15. The [plugin](../README.md) owns the desktop workflow. The original route decision is archived in the Asterism repository at `plans/archived/todo-2026-12-15-harbor-evaluation.md`. Keep this as the single active backlog for Harbor.

## Baseline and scope

The Windows desktop runs the builtin General Agent. Harbor 0.28.0 in Ubuntu 24.04 on WSL owns serial Docker trials. A completed live hello-world check scored 1, used one container command, produced a readable ATIF trajectory and survived report reload. A separate bridge cancellation released its container. Neither check is a benchmark result. The 3-task and 89-task manifests resolved; neither suite has been accepted end to end.

Evaluate the system as shipped. Keep routing expressions local to model selection and use the final model name in results. Do not ask users to document implementation differences. The current tool profile is shell-only. Preserve it as a distinct configuration if richer tools are added.

## 1. Establish repeatability before a full run

- [ ] Pin a released host and public packages supporting unattended creation. Verify local install and loading independently of the development checkout. Explain any minimum version change in setup instructions.
- [ ] Use a dedicated evaluation environment. Check that personal context, desktop tools, unrelated resources, delegated execution, and nested script calls cannot introduce external task information. Tool filtering is not an OS sandbox.
- [ ] Run the fixed three-task pilot once with a confirmed model and budget. Match each trial ID, session, task revision, tool results, score, usage and trajectory to Harbor artifacts. Prove environment separation and reject stale calls after teardown.
- [ ] Verify unsuccessful solutions, model failure, verifier timeout, stop during a later trial, and restart with partial work. Preserve the original reason and any available evidence. Never silently retry, double-count attempts, or turn incomplete coverage into a final score.
- [ ] Manually accept the bilingual workflow from task and model selection through progress, stop, reopening a session, finding a prior report and copying it. Check narrow layouts, long task names and empty states. Keep explanations out of controls.

## 2. Make results independently checkable

- [ ] Record the effective agent and plugin versions, model name, reasoning level, task digests, tool profile, configured budgets and timings. Distinguish unavailable usage from zero. Check the exported turn boundary against later session activity.
- [ ] Validate multi-call, interrupted and missing-outcome trajectories against Harbor ATIF and compare them with original records. Check that the official tools recognize the custom agent, model identity and trajectory paths. Keep private artifacts local.
- [ ] Cross-check scoring against the [official submission pipeline](https://github.com/harbor-framework/terminal-bench-2-1/blob/main/leaderboard/SUBMIT.md) for the pinned release. Require canonical task identities and unique attempts. Errors contribute zero without hiding their causes. Verify uncertainty, pass@k and cost metrics before displaying them.
- [ ] Compare full runs with matching dataset revisions and budgets. Show per-task improvements, regressions and efficiency. Distinguish public system references from controlled same-model comparisons. Link published results to their original submission, not a hand-entered rank.

## 3. Run and review

- [ ] Confirm the total cost and execution environment before scheduling 89 tasks × 5 attempts. Use the official task timeouts and resources. Keep pilot and quick-check results out of the 445-trial denominator.
- [ ] Reconcile the complete local report with raw Harbor artifacts and investigate failures. Review successful traces for unintended shortcuts. Do not label a local result as an accepted leaderboard entry.
- [ ] Treat public upload and leaderboard submission as separate decisions. Review sensitive content and obtain explicit approval before either action. Preserve the official review outcome separately from local metrics.

## Later experiments

- [ ] Compare shell-only with Directory-equivalent editing, search, cancellation and error feedback. Run controlled comparisons with Terminus 2 or a prior Asterism build on the same model and tasks. Report paired differences and uncertainty by task.
- [ ] Revisit parallel trials or an installed runtime only after serial attribution and cleanup are reliable. Keep generic host work in the Asterism repository.
