# Harbor evaluation review

Filed 2026-12-17. Findings are open. The recommendations below describe possible fixes and acceptance checks. No product or API changes have been approved by this review.

## Summary

Keep the current installed-agent architecture. The host can run other plugins through the same headless commands, session services and interaction providers. The review found no Harbor-specific execution branch in the host, SDK or Builtin API.

The highest priorities are the accuracy of reported results and the visibility of uploaded artifacts. Three local reproductions showed that the workbench can discard a valid passing reward, report a 50 percentage point improvement on a tied comparison, and declare an unfinished job ready for submission. The private upload action also omits the flag that changes an existing public job to private.

Those observations justify reviewing the underlying Harbor files before relying on a workbench summary. They do not establish that any previous benchmark score was wrong or that any particular artifact was published.

## Scope and evidence

| Component | Reviewed version or location |
| --- | --- |
| Companion plugin | `asterism-plugins` at `2079742`, `plugins/harbor/` |
| Host and Builtin | `asterism` at `7db2422f` |
| Plugin development packages | `@asterism-app/sdk` 11.0.0 and `@asterism-app/builtin-api` 4.0.0 |
| Framework | [Harbor 0.28.0](https://pypi.org/project/harbor/0.28.0/), inspected from the locally cached distribution |
| Trajectory format | ATIF-v1.8 |

Relative links refer to the plugin. Host paths start at the `asterism` repository root. Framework paths start at the installed Python `harbor/` package. Line numbers refer to the reviewed versions. The [earlier fidelity record](archived/todo-2026-12-15-native-fidelity.md) describes the original execution comparison and its evidence limits.

**Reproduced** means a local call to plugin logic produced the reported result with synthetic job files. **Source verified** means the behavior follows from the reviewed implementations. **Conditional** identifies an environment or interaction that still needs runtime validation. P1 findings can change conclusions about a run or the exposure of its artifacts. P2 findings affect execution reliability, diagnostic quality or repeatability.

## Ownership and API boundaries

Harbor owns task selection, sandbox lifecycle, time limits, verification, reward validity and upload semantics. The [installed agent](../python/asterism_harbor/agent.py#L135-L249) stages the evaluation bundle and settings, invokes the plugin command and returns artifacts to Harbor. The [trial command](../src/runtime.ts#L41-L164) assembles a fresh session through `ConversationEntry`, submits a non-interactive instruction and observes `AgentTurnEnded`. Builtin executes the conversation. The plugin translates records to ATIF and presents Harbor job results.

| Owner | Responsibility | Relevant contract or implementation |
| --- | --- | --- |
| Host and SDK | Command discovery, task and stdio lifetimes, cancellation and session access | `packages/sdk/src/headless-commands.ts`, `runtime-headless-commands.ts`, `runtime-sessions.ts` |
| Builtin and Builtin API | Agent selection, session topology, input admission, execution events and record meaning | `packages/builtin-api/src/agent.ts`, `agent-events.ts`, `records.ts` |
| Companion plugin | Linux bundle preparation, evaluation profile, trial boundaries, ATIF projection, comparison, upload intent and desktop presentation | [Preparation](../prepare.mjs), [image](../eval.Dockerfile), [contracts](../src/contracts.ts), [runtime](../src/runtime.ts), [workbench](../src/renderer.tsx) |
| Harbor framework | Meaning of a valid reward, aggregation by evaluation, job completion and Hub visibility | `models/trial/result.py`, `models/trial/error_policy.py`, `job_plan.py`, `cli/upload.py` |

Use a simple test for any proposed public capability. Would a caller still understand its purpose, inputs and result if the Harbor plugin disappeared? A typed record of a completed delegation passes that test. The choice of which delegations count toward a benchmark, which turn failures permit grading and which fields enter ATIF belongs to the plugin and framework.

The existing entry, message and observation primitives cover the trial lifecycle. This review found no need for a new SDK turn runner, evaluation mode, trial usage endpoint, leaderboard policy or Harbor-specific storage format.

## P1 findings

### P1-1. The workbench can disagree with Harbor on which trials count

**Reproduced.** [Trial parsing](../src/jobs.ts#L29-L54) treats any exception as a failed attempt. [Job aggregation](../src/jobs.ts#L130-L153) divides passes by all readable trials. [Per-task comparison](../src/jobs.ts#L193-L203) applies the same assumption. The parser recognizes only `verifier_result.rewards.reward` and uses a threshold of one.

Harbor computes `TrialResult.reward_valid` from the verifier result and the policies of all recorded exceptions, including step exceptions. `AgentTimeoutError` allows a valid verifier reward under the default policy. Some infrastructure and provider errors invalidate rewards. Harbor filters on validity before applying the configured metrics for each evaluation group.

| Input | Harbor 0.28.0 semantics | Workbench result |
| --- | --- | --- |
| Timeout with valid binary reward 1 | Count the pass and record the timeout | Report an error and 0% accuracy for a single trial |
| Invalid reward after an infrastructure failure | Exclude from valid rewards | Include in the accuracy denominator |
| Dataset with another reward key or metric | Apply the dataset metric | Treat the result as unscored or apply an unrelated binary threshold |

Framework evidence appears in `models/trial/result.py:130–150`, `models/trial/error_policy.py:38–110`, `models/job/result.py:129–165` and `job_plan.py:378–395`.

**Recommendation.** Read Harbor's evaluation groups and official metrics where available. Keep valid sample counts and execution errors independent. Use the recorded validity for binary per-task views. Where the metric or validity cannot be established, communicate that limitation. A job with multiple agents, models or datasets needs distinct groups before a comparison can be interpreted.

**Acceptance check.** A valid timeout pass contributes to the score and the exception count. An invalid reward changes the exception or coverage display without lowering the valid-sample mean. A job with no valid samples has no accuracy value.

### P1-2. Paired comparisons include unpaired work in the headline deltas

**Reproduced.** [The comparator](../src/jobs.ts#L205-L232) classifies shared tasks individually, then subtracts whole-job accuracies and costs. [The comparison view](../src/renderer.tsx#L360-L380) presents those numbers together.

| Task | Baseline | Candidate |
| --- | --- | --- |
| A | Pass | Pass |
| B | Fail | Missing |

The plugin returned `sharedTasks = 1`, `tied = 1` and `accuracyDelta = 0.5`. The common task has a zero percentage point change. The extra 50 points come entirely from the difference in coverage.

Task names alone also allow unrelated revisions to match. Harbor records `task_id`, `source` and `task_checksum` in `models/trial/result.py`. The scanner currently drops that provenance.

**Recommendation.** Match comparable task identities and revisions within selected evaluation groups. Calculate paired deltas over the same eligible population. Label whole-job totals separately. Decide how to weight tasks with unequal valid attempt counts and whether to compare cost per attempt or total spend. Show missing tasks and incompatible revisions explicitly.

**Acceptance check.** Adding an unmatched task to one side leaves paired deltas unchanged. A changed checksum is visible as a mismatch. With no comparable tasks, paired deltas are unavailable. Missing cost data remains distinguishable from zero cost.

### P1-3. Trial usage omits recorded work and can disagree with per-model totals

**Source verified.** [Usage aggregation](../src/atif.ts#L100-L168) calls `decodeExecution`, skips phantom blocks and groups the remaining records by resource and response. [Step projection](../src/atif.ts#L219-L269) selects only the primary Agent. The distinction matters for the following cases.

| Source of work | Observed accounting gap | Evidence in Asterism |
| --- | --- | --- |
| Ordinary child Agent | Execution records can enter the trial total. Primary-only steps omit the child from Harbor's reconstructed model breakdown. | `packages/builtin-api/src/records.ts:26–37` |
| Subagent Pool | The pool keeps individual events in its audit and settles a `Delegation` operation with `output.usage`. The exporter does not decode that operation. | `packages/builtin/src/subagents/execution.ts:224–260`, `contract.ts:58–72`, `service.ts:202–207` |
| Context maintenance | `ContextShake` and `ContextSummary` contain model completions outside the two execution contracts. | `packages/builtin/src/agent/controller.ts:134–147`, `packages/builtin-api/src/records.ts:39–59` |
| Interrupted response | The final block can be phantom and still carry the only completion. Filtering it first can lose reported usage or leave an entire token total unknown. | `packages/builtin/src/agent/response-messages.ts:4–8`, `packages/runtime/src/execution/response.ts:175–192` |

The [Python adapter](../python/asterism_harbor/agent.py#L235-L249) populates aggregate tokens without `context.model_usage`. Harbor then reconstructs that breakdown from steps and embedded subagent trajectories in `trial/trial.py:1203–1209` and `utils/trajectory_utils.py:16–54`. The [existing test](../src/atif.test.ts) uses an ordinary Agent execution record for its child. It exercises a different record shape from a pool delegation.

**Recommendation.** Separate response accounting from the selection of content for display. Count each recorded completion once, include the public maintenance records and derive per-model totals from the same population. Preserve unknown values and distinguish partial data. Specify the cutoff for outstanding work when the primary Agent settles. Until the pool's completed usage is accessible through a supported contract, describe the missing coverage in exported metadata and the workbench.

**Acceptance check.** Reconcile a normal response, a completed delegation, a maintenance completion and a response whose final block is phantom. Verify that totals and the per-model breakdown agree for fully observed usage. Check that a delegation visible through several status queries contributes only once.

### P1-4. The submission audit can approve an unfinished job

**Reproduced.** [The scanner](../src/jobs.ts#L29-L46) drops trial directories whose results are missing or unreadable. [The audit](../src/jobs.ts#L74-L112) counts only observed task names. [Job summarization](../src/jobs.ts#L114-L153) reads the configuration without consulting the job-level `result.json`. An array-valued `steps` field suffices for the trajectory check, including an empty array.

With `n_samples = 1`, `n_total_trials = 2`, `finished_at = null` and only one readable scored trial, the audit returned `ready = true`. The trial's trajectory contained only an empty `steps` array. This confirmed the local badge behavior. Hub acceptance was outside the review.

Harbor records completion and coverage in `models/job/result.py:273–288`. Its upload archive also expects lock metadata, as described in `upload/uploader.py:77–112`.

**Recommendation.** Distinguish job completion, trajectory validity and benchmark-specific eligibility. Reconcile planned and finished trials using the job summary and available task identities. Keep a distinct unknown state when evidence is absent. Reserve leaderboard claims for checks backed by the selected benchmark's documented rules.

**Acceptance check.** A wholly absent task, a partial write, an invalid trajectory and an unfinished job each prevent a positive readiness claim. A complete local artifact check describes exactly which checks passed.

### P1-5. Private re-upload can preserve public visibility

**Source verified.** [UploadJob](../src/runtime.ts#L236-L243) passes `--public` for public uploads and omits a visibility flag for private uploads. Harbor 0.28.0 distinguishes three states in `cli/upload.py:22–33` and `162–177`.

| CLI choice | New upload | Re-upload |
| --- | --- | --- |
| `--public` | Public | Request public visibility |
| `--private` | Private | Request private visibility |
| Neither flag | Private | Preserve existing visibility |

Consequently, clicking **Upload Private** for a previously public job can leave it public.

**Conditional target mismatch.** [Refresh and selection](../src/renderer.tsx#L52-L89) can retain old details when the configured jobs directory changes. [The buttons](../src/renderer.tsx#L207-L232) submit only the displayed job name. The backend resolves that name against the current directory. Two directories containing identically named jobs can therefore make the displayed target differ from the resolved upload target.

**Recommendation.** Express both visibility choices explicitly. Tie the upload action to the reviewed job identity and clear stale details when selection or directory changes.

**Acceptance check.** Inspect the generated CLI arguments without contacting Hub. Confirm that the private action requests `--private`. Manually switch between two directories with identically named jobs and verify that the action follows the displayed job.

### P1-6. Public artifacts can contain more information than the audit covers

**Source verified.** [The exporter](../src/atif.ts#L198-L214) fills `reasoning_content` from recorded thinking text or summaries. It also exports [tool inputs and observations](../src/atif.ts#L239-L253). The [launcher](../python/asterism_harbor/agent.py#L213-L233) saves stdout and stderr under the agent logs directory. Harbor includes the `agent/` directory in its trial archive and can upload `trajectory.json` separately, as shown in `upload/uploader.py:77–112` and `661–674`.

The workbench offers a direct public upload action. The [README](../README.md) also documents `--upload --public` during a run. A check in the desktop view alone would leave the CLI route uncovered. No actual credential disclosure or previous publication was established.

**Recommendation.** Decide which recorded reasoning, tool content and diagnostic logs may be published. Explain the scope of the complete archive before publication and give the operator a way to review it. Apply export policy in the plugin while preserving original Asterism session records.

**Acceptance check.** Use synthetic markers in reasoning, tool arguments, observations and stderr. Inspect the local trajectory and archive contents against the agreed policy before any authorized remote verification.

## P2 findings

### P2-1. A non-root task user may be unable to read the staged profile

**Conditional.** Asterism writes its host configuration with mode `0600` in `packages/runtime/src/configuration/store.ts:210–213`. The [adapter](../python/asterism_harbor/agent.py#L197-L229) creates the data directory as the task user, uploads the profile files and launches headless as that user. Harbor's Unix Docker path uses `docker compose cp` in `environments/docker/docker_unix.py:152–165`. A root-owned copy with its private mode preserved will be unreadable to a different task user.

**Recommendation.** Follow Harbor's configuration staging convention in `agents/installed/base.py:1130–1153`. Ensure the intended task user owns and can read the staged settings while keeping the files private. Keep profile handling in the adapter.

**Acceptance check.** In an isolated Docker task, stage synthetic private configuration files for a non-root user. Verify startup and file ownership without exposing live credentials. Check the default root case separately.

### P2-2. Startup failures can receive the same grading policy as execution failures

**Source verified.** The [adapter's exit-code branch](../python/asterism_harbor/agent.py#L224-L233) follows `exec_as_agent()`. Harbor's `_exec()` already raises on a nonzero return code. Its classifier falls back to `NonZeroAgentExitCodeError` when no specific pattern matches. The default policy for that error permits grading and a valid reward.

An unrecognized headless startup failure can therefore produce a scored trial even when the Agent never began solving the task. This is independent of P1-1, which concerns how the workbench interprets a saved result. Framework evidence appears in `agents/installed/base.py:1006–1042,1084–1093,1117–1128`, `models/trial/error_policy.py:100–110` and `trial/single_step.py:75–95`.

The [failure formatter](../src/trial-outcome.ts#L12-L32) also selects the last recorded failed completion. A later attempt can end without any response block. In that case a previous interruption can be misreported as the terminal cause. See `packages/runtime/src/execution/response.ts:164–173` and `packages/builtin-api/src/agent-events.ts:17–30`.

**Recommendation.** Remove the unreachable branch. Classify identifiable setup and configuration failures using Harbor's supported error policies. Preserve the framework's treatment of work completed before an execution failure. Use a generic terminal diagnostic when the final cause cannot be attributed reliably.

**Acceptance check.** Distinguish a startup failure before input admission, a failure after a task edit and a failed retry with no final response block. Check the resulting exception, grading eligibility and displayed diagnostic independently.

### P2-3. Trial completion and exported history can refer to different boundaries

**Source verified, conditional impact.** [HarborTrialCommand](../src/runtime.ts#L60-L129) waits for a settled event from the starting Agent. It generates a submission ID without observing its acceptance. An absent input record produces a starting index of zero. An unknown end position yields an empty text slice while the [ATIF exporter](../src/atif.ts#L175-L180) falls back to all records.

The Builtin command in `packages/builtin/src/agent/runtime.ts:232–279` observes `AgentInputAccepted` by submission ID and checks the end position against the current history path. The normal fresh, single-instruction sandbox reduces exposure. Follow-up messages and changes to the active path make the difference relevant.

**Recommendation.** Define whether the trial ends with the submitted turn or the entire settled loop. Use the existing public events to correlate input and completion. Resolve the history range once and use it consistently for text, failure attribution, steps and usage. Report a missing required boundary as unavailable.

**Acceptance check.** A normal isolated turn exports its intended range. A missing end record prevents an apparently complete export. A following message has the documented effect on trial completion.

### P2-4. Desktop monitoring repeats synchronous work on the runtime thread

**Source verified.** During an active job the [view](../src/renderer.tsx#L52-L89) refreshes every two seconds. Each refresh invokes a [synchronous CLI version probe](../src/runner.ts#L7-L14) with an eight-second timeout. [Listing jobs](../src/jobs.ts#L114-L190) synchronously reads results and parses full trajectories across all job directories. The selected job is read again for details.

Large histories can delay other runtime operations. The size of that delay has not been measured. The view also waits for the environment and list calls together. A list failure prevents the latest process status from being displayed even when the process has exited.

**Recommendation.** Separate CLI discovery, live process status, job summaries and detail reads. Use job-level summaries for the list and load trajectories when their content is needed. Keep status updates available when a directory cannot be read.

**Acceptance check.** With a representative local job history, inspect which files are opened during a status refresh. Verify that a directory read error still permits the UI to show a finished process and its exit status.

### P2-5. The exported run identity and cost data are insufficient for some comparisons

**Source verified.** [Runtime preparation](../prepare.mjs) produces a reusable Linux bundle. The [adapter](../python/asterism_harbor/agent.py#L125-L172) reads the bundle's package version and separately packs the current plugin directories at installation time. Rebuilding a plugin during a job can change later trials without changing the reported Agent version. The adapter also reads the supplied configuration files for each trial.

The [trajectory](../src/atif.ts#L272-L308) includes role, optional thinking override and observed models. These fields alone cannot reconstruct the exact bundle, plugin builds or effective role defaults. The exporter supplies no `total_cost_usd`. The [adapter](../python/asterism_harbor/agent.py#L235-L249) reads that optional field and the [scanner](../src/jobs.ts#L48-L53) falls back to the saved agent cost. The plugin alone cannot guarantee a cost delta.

**Recommendation.** Record build identifiers or content digests for the runtime and plugin artifacts. Capture the Harbor version, task revision and effective non-sensitive execution settings. Keep credentials and raw profile contents out of published provenance. Document the source and coverage of cost data. Preserve an unavailable value when pricing is incomplete.

**Acceptance check.** Two trials using different plugin builds can be distinguished even if the runtime version matches. A role default can be distinguished from an explicit override. An unpriced run cannot appear to cost zero.

## Independent Builtin contract questions

### Queued follow-up input can lose unattended intent

`SubmitAgentInput` exposes `interactive` as the interaction intent when a submission opens a turn in `packages/builtin-api/src/agent.ts:69–76`. The queued draft in `packages/builtin/src/agent/admission.ts:10–14` retains the submission ID, mode, parts and sender. It omits the interaction flag. When follow-up drafts open another turn, `packages/builtin/src/agent/controller.ts:207–212` explicitly restores host-controlled interaction.

An automation client submitting `mode: "follow"` with `interactive: false` to a busy Agent can therefore get an interactive follow-up when a desktop provider is present. The isolated Harbor path generally lacks that provider. This is an issue for any automation client sharing a live session.

Decide how interaction intent applies to queued, combined and resumed inputs. Document that rule in Builtin and check it with a provider present. If the solution changes the persisted draft format, handle older drafts through the host's versioned migration process.

### Access to settled delegation usage

The completed delegation in P1-3 has useful meaning for history viewers, usage analysis and audit tools. The reviewed `builtin-api` exposes execution and context maintenance records, while the delegation schema remains internal to `packages/builtin/src/subagents/contract.ts`.

First identify the fields required by real consumers. A supported Builtin record decoder or a smaller attribution view could expose settled usage without exposing transient audit storage. The decision should cover identity, settlement and unknown usage. Harbor retains responsibility for trial cutoff, metric selection and ATIF serialization. This question can be decided independently of the plugin fixes.

## Suggested order of work

1. Correct reward interpretation, matched comparisons and completion checks in the companion plugin. These findings have local reproductions.
2. Correct explicit visibility and job selection before relying on desktop uploads. Decide which artifacts may be published through either entry point.
3. Reconcile usage from available public records, align turn boundaries, and distinguish adapter startup failures. Document any remaining gaps in delegation accounting.
4. Separate process monitoring from history reads and improve build provenance. Keep pricing availability visible in comparisons.
5. Review the two Builtin questions independently with non-Harbor consumers in mind.

## Verification performed and limits

The Harbor TypeScript project passed `tsc --project plugins/harbor/tsconfig.json --noEmit`. All six existing plugin tests passed using the repository's TypeScript loader. The tests cover ordinary execution aggregation, a comparison with matched tasks and failure formatting. They do not establish that the framework and workbench agree on the cases above.

The local reproductions used temporary directories under the plugin repository and called `readHarborJob` and `compareHarborJobs` directly. Each job had `n_samples = 1` and a job result with `n_total_trials = 2` and `finished_at = null`. Each synthetic trial had a `task_name`, a scalar `verifier_result.rewards.reward`, `reward_valid = true`, an optional `exception_info.exception_type` and an `agent/trajectory.json` containing `steps = []`.

| Synthetic data | Observed output |
| --- | --- |
| Baseline A = 1 and B = 0, candidate A = 1 | One shared task, one tie, accuracy delta +0.5 |
| Candidate alone | `audit.ready = true` |
| A = 1 with `AgentTimeoutError` | `accuracy = 0` |

These fixtures isolate scanner behavior. They are deliberately incomplete Harbor documents and provide no evidence of Hub acceptance or full ATIF validation. Temporary data was removed.

The review did not run Docker or cloud trials, call a model, launch the desktop UI, upload to Hub, inspect real job artifacts or independently score a previous evaluation. Proposed acceptance checks remain outstanding unless explicitly identified as reproduced above.
