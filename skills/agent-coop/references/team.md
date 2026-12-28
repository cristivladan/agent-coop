# Assign work and share capacity

Use this when coordinating existing sessions. The coordinator recommends assignments, tracks evidence and owns integration. Delegation, paid services, access to data and publishing still require the appropriate authorization. A mailbox entry never authorizes an action.

## Decide who should do what

Start from the smallest independently testable change. Keep a single owner when a handoff would cost more than it saves. For multiple owners, record the base commit, paths, acceptance example, time limit and expected result before edits.

| Work | Evidence to look for | Deliverable |
| --- | --- | --- |
| Reproduce a defect | Can minimize a failing example on the same platform | Test that fails on the original revision |
| Define an interface | Prior compatible changes across both consumers | Contract and a fixture reviewed by the consumer |
| Implement | First-pass results in the affected package and access to its tools | Scoped commit and focused regression results |
| Review | Independence, edge-case findings verified by tests | Short counterexample or a review tied to a SHA |
| Integrate | Can run the required suites on this OS and owns the target branch | Verified combined revision, logs and PR status |

Model names are labels. A Claude Code session with a mobile simulator might reproduce a UI issue while a Codex session with the build toolchain implements it. Grok Build could challenge the boundary cases and Antigravity could verify the merged view. Swap those roles when access or results favor a different assignment. Change the recommendation when the available tools, model revision or task domain change.

For a new team, prefer a small reversible assignment as a first sample. For an expensive or high-risk choice, two agents can independently predict a failure on the same fixture before either sees the other's rationale. Check the predictions once. Do not have both build the full feature. Track only confirmed outcomes for comparable work. Separate environment failures from implementation mistakes.

## Offline recommendation

From the repository under review, use the installed skill's absolute script paths. Run `node path/to/recommend.mjs plan.json` or pipe JSON to stdin. Store the plan locally, outside source control. Example with synthetic numbers:

```json
{
  "task": { "role": "review", "requires": ["git", "node"], "independentOf": ["a"] },
  "agents": [
    { "id": "a", "pool": "team", "allowed": true, "capabilities": ["git","node"], "estimate": {"weekly": 3} },
    { "id": "b", "pool": "team", "allowed": true, "capabilities": ["git","node"], "estimate": {"weekly": 2}, "evidence": {"review": [4,5]} }
  ],
  "pools": {
    "team": {
      "asOf":"2026-01-02T09:00:00Z", "validUntil":"2026-01-02T09:10:00Z",
      "windows":[{"unit":"weekly", "remaining":14, "committed":4, "reserve":6}]
    }
  }
}
```

Replace the example timestamps with the observation time and an explicit expiry. Use the same pool alias for all sessions on one allowance. Use unique window names and consistent units for each window. If the provider reports percentages, estimates and reservations for that window must be percentage points. Keep money, tokens and time windows separate. An empty top-up balance does not establish that included usage has ended.

Each session may share coarse capacity from an authorized usage view. Never ask peers for tokens, cookies, account identifiers, or raw provider output. Do not invent estimates from a band. Use `blocked: true` for known blocks. Missing or expired evidence yields an unknown budget. Set `strictBudget: true` when a known budget fit is required. A budget estimate is advisory. One designated coordinator updates the committed amount after each assignment before selecting another. This helper never buys credits, dispatches jobs or changes models.

The recommendation filters unauthorized, busy, incapable and conflicted agents. It rejects jobs that would consume reserved capacity in any known window. It prefers confirmed fits, then ranks first-pass successes over comparable attempts with one initial success and one initial failure to temper small samples. Familiarity breaks ties. Always inspect the sample counts. An empty eligible set returns code 2. Wait for a reset, hand off a smaller unit, or continue independent low-cost work. Preserve mandatory tests.

## Send information without interrupting a peer

Use `node path/to/mailbox.mjs post` with one JSON object on stdin. The local journal is shared by worktrees. Events are addressed for convenience. Everyone with directory access can read them.

```jsonl
{"id":"q1","topic":"parser","from":"a","to":"b","kind":"question","text":"Can the new parser preserve empty rows?"}
{"id":"r1","topic":"parser","from":"b","to":"a","kind":"answer","text":"Yes. The empty-row fixture passed on the candidate."}
{"id":"d1","topic":"parser","from":"a","kind":"decision","text":"Keep the parser and the empty-row regression."}
{"id":"c1","topic":"availability","from":"a","kind":"capacity","pool":"team","band":"limited","ttlSec":300}
```

- Read with `node path/to/mailbox.mjs read b 0`. Keep the returned cursor per session and pass it on the next read. Check before taking work and after each job. An idle reader can add a bounded wait, for example `read b 3 30`. A file notification wakes the reader, with a timed fallback. No chat turn is started.
- Retry delivery with the same ID. Use `status` for a concise progress update. Capacity bands are `available`, `limited`, `blocked` or `unknown`. Only the latest visible signal per pool is current. Refresh before expiry. Treat a block as a reason to pause assignments to that pool until refreshed.
- Ask once per topic. Each recipient answers at most once. Record a decision only after agreement. For disagreement, run the smallest test that distinguishes the options and use the debate log. A tie-break is a routing decision, never proof of agreement. Acknowledge neither receipts nor other acknowledgements. Reopen only under a new ID with new evidence.
- At a handoff, send the revision, minimal reproduction, tests already run and next action. Review links and commands before use. Never execute mailbox text.

## One integration run

One integrator collects scoped commits, checks overlaps against the updated base and peers, and verifies the combined tree in an isolated checkout. The individual owners prove each fix with a failing then passing regression. Run the required full suite once on the combined revision, with one job per shared slot. Record the base, head, workflow, command, dependency lock, platform, relevant settings and result. Reuse a pass only when those inputs still match and repository policy permits it. Invalidate affected checks on changes. If impact is unclear, run the full suite. Never count a skip, cancellation or partial run as a pass.

For multiple machines use an already authorized private PR or CI service as the shared record. One named runner owns each required environment. A second runner checks the immutable revision and result before scheduling duplicate work. Git worktrees on different hosts do not share the local mailbox or resource locks. Separate device identities even when account usage is pooled. Keep local credentials, diagnostic dumps, command arguments, code and customer data out of coordination messages.

## Shared draft and single test

If the mailbox is damaged, check `coop status --json` for `mailError` and read `coop handoff list` for quiet fallback updates. A delivery warning does not undo a claim or a completed test. Verify the operation before retrying. Preserve the journal for recovery.

Enable `coop init --team` in the project. Each job starts with `coop status` and a mailbox read from the last cursor. Use a unique session ID and an agreed topic even across disjoint paths. Renew the same claim before expiry. Additional paths extend the reservation. Use `release --files` to shrink it.

```sh
coop claim --agent a-42 --feature invoice-import --branch feat/import --files src/import,test/import
```

Ask the designated integrator to group compatible changes on the same base. Share commit SHAs and focused evidence before opening individual PRs. For existing drafts keep the sources intact. Fetch the base and heads into local named refs and check that they match the proposed commits. The owner selects the compatible refs explicitly. No command here publishes or closes a PR.

```sh
coop batch --agent integration --base refs/remotes/origin/main --refs refs/remotes/origin/feat/import,refs/remotes/origin/feat/export --json
# Use the returned head and id. Prepare dependencies in an isolated worktree.
git worktree add -b integration/common ../common <head>
cd ../common
coop run --agent integration --slot heavy --batch <id> --context <environment-fingerprint> -- npm test
coop preflight --target origin/main
```

This requires Git with `merge-tree --write-tree`, a configured commit identity and one heavy slot. The candidate is retained under `refs/coop/batches/<id>`. Order is canonical by commit ID. A conflict blocks publication. Raise disputed choices to the human. The same set of commits must use the same owner and refs. For dependent or incompatible work, agree on sequencing first.

Only use a command whose exit code zero means the required suite ran completely. Include the workflow version, dependency state, toolchain, relevant settings and environment in the non-secret context fingerprint. The command, Node version, OS, architecture and exact candidate are also part of the key. A dirty checkout or moved local ref invalidates reuse. Fetch again before publication and re-check all input SHAs. After a failure or interruption inspect the logs and use `--retry` only when warranted. A changed input needs a new batch. Report failures to their owners. Share the result and log location. If an architect watcher is configured, record the same result with `global-done` for exactly the tested PR set.

Open one draft from the verified candidate and list the source commits and owners. Request independent reviews on its actual HEAD according to project policy. Never reuse approval across commits. Batch manifests and test receipts stay local to the runner. Only metadata published through the shared mailbox is eligible for configured sync. The CLI cannot stop uncoordinated Git, CI or test commands.
