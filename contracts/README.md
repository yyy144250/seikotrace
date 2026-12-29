# SeikoTrace wire v1

One JSON object per line (UTF-8). The TypeScript and Python SDKs use the same
camelCase wire keys. A bare run may be imported by parseRun / parse_run.
A context record wraps {version:1, run, flow}. Use parseContextRecord /
parse_context_record for the full envelope. Both validate nested objects,
parent links, counters and transport coverage before analysis.

- Run startedAt is Unix milliseconds. Span startMs is relative to the run.
  Application status is explicit. A successful model call alone cannot
  establish a successful operation. IDs are random per run and span.
- usage.input includes cached input. output includes reasoning. Optional
  counters are absent when unknown. Zero is a measurement. A localHits
  entry needs a confirmed zero-input, zero-output model span.
- flow.sources identifies successful tool outputs by span ID. Events link
  exact copies, including duplicates. prepared means callback input, sent
  means an observed HTTP request with a response status, including errors.
  requestIndex is dispatch order. A matching ID alone is insufficient.
  Counts describe UTF-8 tool text, not total network bytes or billed tokens.
- dropped and unknown mark missing evidence. No prompts, credentials, raw
  output, external tool references or content fingerprints belong here.
  Use controlled static labels only. Validation is not authentication.

context-v1.json is a synthetic fixture. Each entry in invalid-v1.json replaces
one path with an invalid value. Both test suites read these files directly.
Unknown keys and versions fail closed. Introduce incompatible fields with a
new protocol version and test both readers before switching writers.

The spend-v1.json fixture checks the two SDKs against the same sparse UTC
summary and query window. It pins the derived result at exact call-intensity
and cache-share thresholds. These derived fields never enter a v1 run.
