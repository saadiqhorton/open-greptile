# Offline review engine evaluation

Run the pinned replay against a local checkout that contains the historical commits.

```sh
node --experimental-strip-types src/review/evaluation/cli.ts baseline .
```

The output gives the existing engine's planned requests and the minimum diff bytes Pi would need to cover each snapshot. The command stops before provider dispatch.

Run the scripted cases against both engines.

```sh
node --experimental-strip-types src/review/evaluation/cli.ts fixtures
```

The command builds local Git histories for a cross-file regression, a config change, a documentation mismatch, a Python regression, and a clean control. It serves scripted OpenAI-compatible responses over loopback. It also checks that Pi cannot claim clean when its tool read never occurred and that restarting the existing engine repeats an already successful request after a transport interruption.

Use `compare <run.json> <labels.json>` to score saved runs by labeled path and line. Scripted responses exercise the review and citation paths. Assess model quality on independent labels and real model responses.

## Crash proof

```sh
node --experimental-strip-types src/review/evaluation/crash-proof.mjs
```

The script runs the Pi Durable review runtime against a loopback OpenAI-compatible provider, kills the process with `SIGKILL` while the second provider request is in flight, and then opens the same session directory again.

- The tool result committed before the kill survives it: the resumed run does not run the tool again, and the tool log still has one line.
- The request that was in flight is retried as the next attempt and counts against the call budget. At a call limit of 2 the resumed run dispatches that retry and then stops: its result reports `incomplete` with `exhausted: "calls"` at the limit of 2 model calls, so it is not a complete review.
- At a call limit of 5 the retry fits within the budget, the session answers (`incomplete: false`, answer `done`), and reopening it once more dispatches nothing and reports the same answer.

This is an offline proof of recovery, not a quality measurement: the provider is a scripted loopback server, so it says nothing about how well a real model reviews code.
