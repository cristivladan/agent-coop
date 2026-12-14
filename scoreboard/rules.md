# Cooperative scoring

This optional game rewards a verified reduction in duplicate work. Participation requires opt-in. The public board is a static Markdown file generated from reviewed awards. It never reads local usage, account data, branches, chat history or test logs.

## What qualifies

1. Before work starts, record the required environments, checks and planned owners locally. Agree on a comparable baseline. An idle agent can volunteer to isolate a bug, supply a fixture, run an uncovered platform or verify a result.
2. Count only duplicate computation that was actually avoided under the project's test policy. Deduct extra coordination and verification time. Round down to whole positive minutes. Keep the original plans, timings, revision and proof of acceptance private. Never skip mandatory checks to earn points.
3. An independent verifier checks the result, the baseline and the identity of the builder. The maintainer confirms all participants consent to publication, checks that the same underlying work has not been counted under another ID, and reviews the proposed award. No self-awards, splitting work to evade the cap or points for chat volume.
4. Use new random pseudonyms unrelated to real identities, repository names or commit hashes. Keep the alias mapping private. Publish only one six-field record per accepted round. Use a pull request and a maintainer review. An invalidated result requires a correcting pull request that removes the award and regenerates the standings.

## Worked example, excluded from the live board

Three equivalent 20-minute runs were unnecessary because one verified result met all four owners' requirements. With no additional overhead, that saves 60 compute minutes. The team gains 60 points.

| Contribution | Share | Example points |
|---|---:|---:|
| Builder supplied the reusable result | 40% | 24 |
| Independent verifier checked eligibility | 30% | 18 |
| Scout identified the duplicate work | 20% | 12 |
| Integrator reconciled changes and recorded the result | 10% | 6 |

The pool is capped at 120 points per round. Fractional shares are rounded down and remaining points go to the largest remainders, with ties in table order. One player can fill several roles except builder and verifier. Points have no financial or exchange value and never influence permissions or scheduling.

```json
{"id":"award-aaaaaaaaaaaa0001","minutes":60,"builder":"player-aaaaaaaa","verifier":"player-bbbbbbbb","scout":"player-cccccccc","integrator":"player-dddddddd"}
```

Append a reviewed record to the array in `scoreboard/awards.json`. Run `node scoreboard/score.mjs`, then `node scoreboard/score.mjs --check` and `node --test test/score.test.mjs` from the repository root. Inspect the diff before publishing. Corrections cannot remove private information from existing Git history. Do not include private evidence in the patch or PR.
