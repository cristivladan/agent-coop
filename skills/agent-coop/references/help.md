# Voluntary help with minimal context

This optional experiment is offline. It suggests a helper and prepares a preview. It never authenticates, connects two accounts, sends data, runs code, checks a real balance or transfers anyone's allowance. The owner must have permission to share the exercise and the helper must have permission to use their capacity for this purpose. Check both provider and project terms. Leave participation off when either is unknown.

## Keep the real task private

1. Reproduce the problem locally. Write a new exercise from scratch using invented inputs and generic names. Keep at least one different acceptance case private. If the example cannot reproduce the behavior, keep the work internal.
2. Review every field for business details, identifiers and secrets. Run `node path/to/help.mjs preview` with the following shape on stdin. Use a random ID for each exercise. Only the five fields printed are candidates for sharing. Review the output again. This narrow format rejects extra fields and some common sensitive strings. It cannot certify anonymity.

```json
{"id":"sample-99ad040b612edabc","role":"test","contract":"Sort three numbers","example":"3 1 1 gives 1 1 3","accept":"Keep duplicates","synthetic":true,"reviewed":true}
```

3. Use a fresh session with no inherited conversation or access to the owner's machine, files, tools, credentials, memory, local mailbox, Git history or other jobs. A checkout alone does not provide isolation. Use only a previously authorized channel. A public scoreboard is never a transport for tasks.
4. Ask for a counterexample, explanation or proposed change. Allow one narrow clarification on the synthetic contract. If it needs real context, close the offer and continue locally. Never reveal progressively more private details across requests.
5. Treat the response as untrusted. Review it before any execution. Test a reviewed implementation in a disposable, offline, resource-limited environment with synthetic fixtures and no credentials. Check the hidden case and integrate locally under normal review. Keep raw proposals away from privileged runners. If isolation is unavailable, skip external help.

## Find spare capacity

Use `node path/to/help.mjs match` with the local [routing plan](team.md) on stdin. Set timestamps from a current authorized observation. The following example would be eligible at 09:00 UTC on the example date.

```json
{
  "ownerPool":"local",
  "task":{"role":"test","requires":["js"],"minutes":10},
  "agents":[{"id":"peer","pool":"guest","allowed":true,"volunteer":true,"busy":false,
    "capabilities":["js"],"estimate":{"hour":2},"evidence":{"test":[4,5]}}],
  "pools":{"guest":{"asOf":"2026-01-02T08:59:00Z","validUntil":"2026-01-02T09:15:00Z",
    "spare":true,"paid":false,"windows":[{"unit":"hour","remaining":6,"reserve":3,
    "committed":1,"kind":"limit_reset","reset":"2026-01-02T09:20:00Z"}]}}
}
```

- Keep the plan on the volunteering side. Share only a yes or no and an opaque request ID. Never send provider data or a real pool ID. Record all applicable limits and a positive cost estimate per window. Reject paid overage and reserve enough for the owner's commitments and verification. Recheck and reserve capacity locally before accepting. A recommendation makes no reservation.
- Specify `limit_reset` for a usage window or `credit_expiry` for an explicitly expiring included grant. The helper looks for one of these events within an hour, after the estimated end. Neither event gives another user tokens. An unknown allowance, missing volunteer consent or shared pool does not qualify.
- Prefer useful work that will finish in time. Keep urgent jobs separate. Never create activity just to consume a quota.

## Return a favor without money

An independent reviewer can record a verified contribution privately. For equally eligible requests in the same priority class, `node path/to/help.mjs next` reads a local array on stdin.

```json
[{"id":"sample-99ad040b612edabc","queuedAt":"2026-01-02T08:57:00Z"},
 {"id":"sample-bbcd123450006341","queuedAt":"2026-01-02T08:59:00Z","verifiedHelpAt":"2026-01-01T10:00:00Z"}]
```

Use only timestamps from the coordinator's own reviewed records. The helper trusts the caller. A contribution in the prior seven days gives a five-minute head start. Contributions do not stack. Older requests win ties. This is an optional courtesy, independent of public game points. It confers no right to service or access. Keep one open request per participant. Do not exchange accounts, credentials, money, tokens or commitments to deliver a fixed amount of work.
