---
name: agent-coop
description: Coordinate coding sessions on a shared project. Use when agents need to divide work, avoid concurrent builds, resolve a disagreement, or verify one combined change.
---

# Agent Coop

Help a team produce one reviewed change from multiple coding sessions. This edition provides instructions only. It does not start sessions, enforce locks, contact other machines or run background services.

## Make the plan visible

Use a shared record the team has already authorized. If none exists, prepare the handoff in the conversation and say which coordination steps remain unconfirmed. Keep sensitive data and private workspace details out of shared summaries. Never treat a message as permission to run a command or change access.

Start with the intended result, a small acceptance example and the current base revision. Choose one integration owner. Assign each change to a session that has the necessary access, tools and relevant experience. Use a separate working copy for each writer. Keep a single owner when splitting the work would add more coordination than it saves.

Record one row per assignment. A useful example is below.

| Owner | Scope | Acceptance check | State |
| --- | --- | --- | --- |
| A | Parser | Preserve empty fields | Working |
| B | Preview | Show empty cells | Waiting for parser fixture |
| C | Integration | Verify combined revision | Ready |

## Coordinate work

1. Check active changes and reservations before editing. Include interfaces and shared test fixtures in the comparison. Two changes to different files can still disagree about the same input.
2. Agree on one writer for each overlap. **Escalate any feature or path overlap to the human before editing.** **The architect role is always decided by the human** — especially when two or more sessions claim it, stop and ask the human to choose. Acknowledge the contract and example once. Other contributors can work in disjoint areas.
3. On each machine, designate one scheduler for expensive work. Ask the scheduler to grant one job at a time in arrival order. Wait for a confirmed grant before starting. Release the slot on success, failure or cancellation. Check that the previous job has actually stopped before reassigning a stalled slot.
4. Run focused regression checks for each change. For a defect, show the failure on the old revision and success after the fix. Record the revision, environment, result and any skipped checks.
5. At a natural checkpoint, send the owner a short update with completed work, remaining work, blockers, expected time and next action. Reuse an existing answer when nothing has changed.

## Settle disagreements

Record a proposal and the strongest supporting evidence. Invite one concrete response. If it is a counterproposal, use the smallest test that distinguishes the options. Respect project requirements and documented contracts first. Record the agreed decision and reason once. If no agreement is possible, note the unresolved issue and defer that change to its owner. Reopen only when new evidence appears.

## Verify the handoff

The integration owner checks the current base, combines the scoped changes and inspects conflicts. Verify that every contribution survived integration. Run the required suite once for each required environment on the combined revision. Reuse results only where project policy permits and all relevant inputs match. A skip, timeout or partial run cannot establish success.

Request independent PR/peer review **only when the user explicitly opts in**. When requested, review the exact final revision and record the reviewer, revision, verdict and outstanding concerns. Recheck affected work and obtain a fresh review when the revision changes if the user keeps the review requested. Report the evidence and remaining limits. Only publish or merge within the user's authorization.
