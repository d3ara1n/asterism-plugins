# Review Harbor fidelity to native Asterism execution

Filed 2026-12-15. Deferred review against asterism-plugins 3cc08af and asterism 5177332f. This is not a benchmark result or approval to change the harness. See the companion host plan in asterism: plans/todo-2026-12-15-headless-contracts.md.

## Observed divergence

In src/runtime.ts HarborTrialEntry creates the workspace, links resources, submits input after creation, observes AgentTurnEnded and invokes CancelAgent. The builtin ConversationEntry prepares input during creation and starts the controller after commit. An unexpectedly closed subscription can yield cancelled here but unavailable in builtin. Both use the builtin runtime; neither identical behavior nor a scoring advantage follows from that fact.

## Decisions and evidence

- [ ] Define the comparison: native builtin conversation or a separately named custom orchestration. Compare invoking ConversationEntry via plugin.ipc.entries.invoke with keeping explicit assembly. Check directory and terminal cwd, extra creations, initial links, first input admission, session identity, result position, progress and cancellation. List actual gaps before proposing any public API. Prefer reuse where semantics match. Keep benchmark policy out of builtin and the SDK.
- [ ] Replay the same controlled input through both entry paths in isolated profiles. Compare role, model, reasoning level, assembled instructions, visible tools and resources, first request and final record boundary, not stochastic answer text. Document intentional differences such as unavailable human interaction and disabled personal skills. Check normal completion, failure, limits, observer loss, timeout and stop. Verify one attempt, attributable terminal state and cleanup without silent retries.
- [ ] Reconcile src/atif.ts (main Agent record filter) with sessionUsage (includes children and maintenance). Use a child Agent and a partial tool outcome. Account for nested work, unknown usage, cached tokens, costs and later records without double counting. Validate exported ATIF with Harbor and compare to original history. Keep private reasoning and credentials out of artifacts.
- [ ] Verify python/asterism_harbor/agent.py installs a clean portable runtime and plugin in a fresh Linux task container. Record versions, task revision, provider route without secrets, budgets and network requirements. Check that no personal profile, host Docker socket or unrelated workspace is exposed to the task. Review credential handling before untrusted tasks.
- [ ] Gate a representative pilot on an oracle/nop control and a native hello-world run with matching verifier, trajectory and usage evidence. Label smoke checks and pilot separately from full results. Record unresolved differences before claiming parity. Confirm model, cost and isolation before a full run; upload requires a separate decision.
