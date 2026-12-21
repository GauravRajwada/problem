# Evaluation — SDE-3 Backend Take-Home (Bulk Stage Move)

Evaluator: independent panel reviewer, fresh context. Date: 2026-12-21.
Submission: `/Users/gaurav/Downloads/Personal/se-dev/high`, branch `feat/bulk-stage-move-impl`, HEAD `f55ab36` (68 commits).
Hardware used for re-runs: Apple M3 Pro, 11 cores, 18 GiB. Docker Desktop 29.10.2 (VM 11 CPUs / 7.75 GiB), Compose v5.8.1. This is the same machine class as the one `BENCHMARKS.md` names.

I did not modify any repository file. Scratch work, probes and mutated copies are in `/Users/gaurav/.claude/jobs/5ea64245/tmp/eval/`. All stacks were removed with `down -v` at the end.

---

## Verdict

**Overall: 8 / 10. Hire.**

The core is good engineering that I could check, not just claims. PostgreSQL is both the store and the queue. The cursor is `job_items.status = 'pending'`, committed in the same transaction as the moves and the counters. Three separate guards stop a double move: an advisory lock per job, a row lock plus a "not already final" condition on items, and a unique index on history. I tried to break the five properties directly. I sent 30 concurrent same-key submits, ran 1,500 manual moves while a job ran, and SIGKILLed the worker three times mid-run with 2,000-row transactions while 5,991 manual moves and 19 same-key retries ran at the same time. All invariants held: 0 lost manual moves, 0 duplicate history rows, counters exact. The headline numbers reproduced within about 1–3 %, and the write-up states its own weak points honestly. That is what the brief says scores highest.

It is not a strong hire, for three reasons:

1. **The design misses a real scaling and isolation hole.** Filters without a stage (owner only, date only) run a parallel seq scan of the whole shared `opportunities` table, every tenant included. The 10× section says "the read is already indexed", which is true only for stage filters.
2. **The selection is one transaction that cannot resume.** Repeated worker crashes while it runs permanently fail the job. I reproduced this.
3. **The amount of material hurts ownership.** That means 19 process reports (about 80k words with `LLD.md`), a `DESIGN.md` about twice the requested length, and a core system that landed in about 8 minutes of commits. Together with some planner tricks that are easy to break (toggling `enable_seqscan`, a predicate written to dodge a partial index), the review call has to confirm the candidate owns this code. The brief says that is the bar.

---

## Scores

Weighted in the brief's order: architecture and resumability, then concurrency and retry, then isolation, then honest measurement, then code and write-up.

| # | Criterion | Score | Weight used |
|---|---|---|---|
| 1 | Requirements coverage | 8 | medium |
| 2 | Correctness (concurrency, retry, resume) | 9 | high |
| 3 | Design quality (architecture, resumability, isolation) | 8 | highest |
| 4 | Code quality | 7 | low |
| 5 | Testing | 8 | medium |
| 6 | Performance and honesty of measurement | 9 | medium-high |
| 7 | Documentation | 6 | low |
| | **Overall** | **8** | |

### 1. Requirements coverage — 8

What I checked and found:

- **Part 1.** All three calls work: create, single move with history, list by stage with paging. `src/opportunities/opportunities.service.ts:19-96`. I used all three in probes.
- **Part 2, all five properties are implemented:**
  - Idempotent: `migrations/001_init.sql:59`, `:66-70`; `src/jobs/job-submit.service.ts:26-71`.
  - Resumable: `src/worker/batch.ts:26-118`.
  - Observable: `src/jobs/job-health.ts:66-83` gives `done / failed / queued / waiting_for_worker / stuck / slow / progressing`.
  - Correct under concurrent edits: `batch.ts:49-75`.
  - Well-behaved: token bucket `src/worker/token-bucket.ts`, slot rotation `scheduler.ts:200-236`, one running job per workspace `001_init.sql:64-65`.
- **Seed.** I ran `fresh` four times. It produced 500,000 deals over 12 uneven stages plus 5 small workspaces (2,000–5,000 each), in about 24 s for the whole `fresh` step (`time node scripts/bench/run.mjs fresh` → 23.76 s total).
- **One command.** `docker compose -p bsmeval up -d --build` finished in 7.97 s with a warm cache. A `docker build --no-cache` took 13.2 s, with the base image already present locally. The test container exited **0**: `ℹ tests 34 / ℹ pass 34 / ℹ fail 0`, `duration_ms 34449`.
- **Deliverables.** README, DESIGN, BENCHMARKS and real multi-commit history are all present.

Deductions:

- The headline bulk move is about **46,000 deals, not 50,000**. My runs moved 45,906, 45,421 and 46,116. It is disclosed (`BENCHMARKS.md` Caveats), but a filter that matched about 50k would have been easy to pick.
- `docker compose up`, as documented, never returns. The test result must be read from the `test` container's exit code or its logs (README "Run"). That is acceptable, but it is not a self-reporting command.
- **Over-built against "out of scope":**
  - Validation is close to exhaustive: NUL bytes, dates past year 9999, 12-digit money, UUID keys, 413 bodies, a 9-row error code table. There are dedicated fix commits for it: `d740e82`, `a443ff1`.
  - Extra endpoints: a job list endpoint with its own index migration (`003_jobs_list_index.sql`).
  - Config tests check that the worker refuses to start on bad settings.
  - None of this is harmful, but it is budget spent where the brief said not to spend it.

### 2. Correctness — 9

Reproduced by me, all on the submission's own stack:

| Probe | Result |
|---|---|
| 30 concurrent `POST /jobs`, same key and body | `{200: 29, 202: 1}`, 1 distinct job |
| Same key, two different bodies sent at once, ×20 | 20 of 20 pairs had one `422`; never two jobs |
| Job (4,483 deals, paced to 300 rows/s) plus 8 parallel clients doing 1,500 manual moves into the filter set (20 % into the target) plus 20 A→B→A deals | `manual_lost 0`, `pending 0`, `counter_gap 0`, history rows = completed items, skip remarks `already_in_target` and `stage_changed`. Manual move p50/p95/p99/max = 4.0 / 7.3 / 9.4 / 27.9 ms |
| **Kill storm.** Unpaced, `BATCH_SIZE=2000`, so a SIGKILL almost always lands inside an open transaction. Job of 32,429 deals. SIGKILL at 12,000, 16,000 and 22,000, restarted at once each time. 6 clients did 5,991 manual moves while 1 client retried the same key 19 times | `completed`, 30,602 completed + 1,827 skipped = 32,429. `manual_overwritten 0`, `dup_hist 0`, `hist_vs_completed 0`, `completed_elsewhere 0`, `manual_skipped 1,827`, `max_attempts 1`. Every retry returned the same `reference_id` |
| Harness kill/resume (`run.mjs kill --at 0.6 --down-ms 5000`) | All 10 proof checks were 0 or true (`kill.json` → `proof`) |
| Cross-tenant: another workspace's job, deal or stage | `404` / `404` / `422` |

The collision rule is sound and defended. The batch locks items, then deals, both in `opportunity_id` order (`batch.ts:33-51`). It moves a deal only if its stage still equals `from_stage_id` under the row lock (`:64`). The manual move uses `FOR NO KEY UPDATE` (`opportunities.service.ts:64`), so it does not wait on the selection's FK key-share locks. Their argument for that is correct.

Deductions:

- **A crash loop during selection permanently fails the job.** In my first kill storm the kills landed while the selection ran, which takes about 0.8 s. After 6 kills the job ended `failed` with `attempts_exceeded: 5`, nothing selected. The cause:
  - the selection is one all-or-nothing transaction (`selection.ts:47-96`, "All or nothing, so no resume logic", `DESIGN.md:9`);
  - only a committed selection or batch resets `attempts` (`DESIGN.md:35`).

  This is the documented behaviour, and the user can resubmit with a new key. But a deploy loop or an OOM-killed worker would fail jobs. At 10× the selection grows to about 8–9 s by their own estimate, which makes this far more likely.
- The A→B→A gap (a deal moved away and back by hand is still moved) is documented as a known gap (`DESIGN.md:69`), not closed. A version check (`updated_at` or a row version recorded at selection) would close it cheaply.

### 3. Design quality — 8

Strong points:

- **The cursor is the data.** `pending` items are committed with the moves (`batch.ts:77-117`), so there is no separate cursor to drift. The partial index `job_items_pending (job_id, opportunity_id) WHERE status='pending'` (`002_speed_indexes.sql:8`) matches the read's key and order exactly. The plan while the worker was down showed an `Index Scan using job_items_pending`, 0.55 ms.
- **Dedupe state lives in PostgreSQL.** `UNIQUE (workspace_id, idempotency_key)` is backed by a second guard: a partial unique index, one active job per filter, with `NULLS NOT DISTINCT`. Storing the filter as typed columns makes `"1000"` equal `"1000.00"`. That is a thoughtful touch.
- **Snapshot plus a check at move time** is the right call, and it is argued well (`DESIGN.md` §4).
- **Health is computed from committed `job_history`,** not from an in-memory counter, and it separates `waiting_for_worker`, `stuck` and `slow`.

Weaknesses a reviewer would raise:

1. **Filters without a stage are not indexed, and they scan every tenant.**
   - `EXPLAIN` of the selection predicate for `created_by = 3` gives `Parallel Seq Scan on opportunities … Rows Removed by Filter: 171150` (×3 workers). That is the whole 537,500-row table, all workspaces included.
   - Measured selection times: owner-only filter 959 ms for 9,464 deals; 19-day date range 1,216 ms for 16,123 deals. The stage-filtered 46k selection took 763 ms.
   - `DESIGN.md:100` says "The read is already indexed by `(workspace_id, stage_id, id)`", and the 10× section names FK checks as the first thing to fail. At 20M deals, a seq scan of the shared table inside a selection transaction comes first for these filters, and it is a cross-tenant isolation hole that §5 does not list.
2. **The selection cannot resume** (see Correctness). The fix the candidate proposes (paged selection) is right, but it is not built, and the crash-loop consequence is not discussed.
3. **Isolation is per process and in memory.**
   - The bucket starts full after a restart: I saw 4 batches in about 65 ms after the restart (`kill.json` timeline ids 66–69).
   - There is no global cap, so up to `WORKER_SLOTS × BULK_ROWS_PER_SEC` = 8,000 rows/s of bulk writes can run across 4 tenants.
   - Both are honestly listed as holes (`DESIGN.md` §5).
4. **Health cannot tell "no worker exists" from "between turns".** A job with no live worker stays `waiting_for_worker` forever (`job-health.ts:72`), never `stuck` or `failed`.
5. `GET /jobs/{id}` reads `pg_locks` on every poll. This is acknowledged in README Known limitations.

### 4. Code quality — 7

- Small and readable. About 1,900 lines of TypeScript under `src/`. The worker splits into scheduler, selection, batch and job-write. SQL is explicit, parameterised and commented with its reason.
- Good error discipline: a connection that saw any error is destroyed, not returned to the pool (`scheduler.ts:139-140`, `db.ts:26-43`).
- **Brittle planner workarounds**, which a reviewer would ask about:
  - `batch.ts:96-106` turns `enable_seqscan` off for one statement and restores it.
  - `batch.ts:102` writes the guard as `status NOT IN ('completed','skipped')` on purpose, so it cannot match the partial index.

  These came from a real measured regression (stale statistics), which is defensible. But the defence lives in a long comment, and the code depends on planner behaviour. A plain `UPDATE … FROM unnest(...)` keyed by primary key, or a CTE, would likely be simpler.
- `updateJob(client, id, set: string, …, extraWhere: string)` (`job-write.ts:8-27`) builds SQL by string. All call sites pass constants, but it is a footgun.
- `scheduler.ts` (258 lines) mixes lock-conflict counting, attempts bookkeeping and give-away paths. It is correct as far as I probed, but it is the densest file to defend.

### 5. Testing — 8

- 34 end-to-end tests run against real PostgreSQL, with real API and worker processes, including SIGKILL. They pass in compose: `ℹ pass 34`, 34.4 s.
- **Mutation spot-checks.** I mutated scratch copies, rebuilt the image and ran the relevant test file against a fresh database:

| Mutation | Result |
|---|---|
| M1 `batch.ts:64`: also move deals a person moved elsewhere (manual move no longer wins) | **Caught.** `manual move after selection…` fails, `actual: 'completed', expected: 'skipped'` |
| M5 `batch.ts`: drop `FOR UPDATE` on items and the not-final guard | **Caught.** `two workers on one job…` fails (`total_items_completed … actual 1500, expected 0`), and `second batch waits…` fails |
| M3b `selection.ts:67`: drop the `created_at <= job.created_at` snapshot bound | **Caught.** `deal created after submit is not moved`, `actual: 21, expected: 20` |
| M4 `selection.ts:66`: drop `o.workspace_id = $2` | **Caught.** The isolation test fails (the composite FK also turns the cross-tenant move into a batch error, so there is a second line of defence) |
| M2 `001_init.sql:59`: drop `UNIQUE (workspace_id, idempotency_key)` | **Caught** by `same key with a different body → 422` and by `same key after completion → 200`. **Not** caught by `10 concurrent requests with the same key`: the per-filter active-job index absorbs it, so that test does not guard the property its name suggests |

- Gaps:
  - No test shows that a batch is atomic, that is, that a split commit would be caught. The candidate admits this (README Known limitations, "Batch atomicity tested only through SIGKILL timing").
  - No test covers a crash during selection.
  - Several tests cover config validation and input edge cases, which is out-of-scope polish.

### 6. Performance and honesty of measurement — 9

I reproduced the numbers with the documented commands (`run.mjs fresh / bulk / openloop / kill`), single runs, on the same hardware class:

| Metric | BENCHMARKS.md (median of 3) | My run | Gap |
|---|---|---|---|
| Paced bulk move, wall | 23.3 s, 2,049 rows/s (batch phase) | **23.02 s**, 2,062 rows/s (45,906 deals) | −1 % |
| Unpaced bulk move, wall | 2.37 s, 29,375 rows/s | **2.29 s**, 29,911 rows/s (45,421 deals) | −3 % |
| Selection | 763–787 ms | 753 / 766 / 777 ms | ≈ |
| Open loop, same workspace p95 / p99 during job | 3.2 / 5.6 ms (baseline 3.2 / 6.5) | **3.5 / 7.1 ms** (baseline 3.5 / 6.4) | p99 +1.5 ms |
| Open loop, different workspace p95 / p99 | 3.0 / 5.3 ms (baseline 3.0 / 6.4) | **3.4 / 7.3 ms** (baseline 3.4 / 6.1) | p99 +2 ms |
| Kill at ~61 % → `completed` | 14.48 s (14.38–14.56) | **14.94 s** (killed at 28,000 of 46,116) | +3 % |
| Kill proof | all pass | all 10 checks 0 or true | match |

The conclusions hold. The paced job has no measurable effect on p95 in either workspace. My p99 during the job was 0.7–1.2 ms above my baseline, where theirs was slightly below. Their text already says to read this as "no measurable effect" and explains why their baseline p99 is inflated. The hardware, method, raw-JSON fields, a disclosed outlier run kept in the medians, and the "about 46,000, not 50,000" caveat are all stated. That is honest measurement.

Deductions:

- The offered interactive load (736 + 350 req/s) is light for the database. Isolation was measured with **one** bulk job only. The worst case that §5 describes, 4 tenants' jobs at once at 8,000 rows/s total, is not measured.
- The median tables came from "a small script that is not in the repository" (`BENCHMARKS.md`, How to reproduce).

### 7. Documentation — 6

- `DESIGN.md` answers all seven required questions:

| Required question | Where |
|---|---|
| Chunking, cursor and index | §1 |
| Idempotency, including where a retry slips through | §2, with two real gaps named |
| Single-record concurrency | §3 |
| Snapshot or live set | §4 |
| Isolation and its hole | §5 |
| What breaks at 10× | §6 |
| Another week, ranked | §7 |

- Its weaknesses section is unusually candid.
- **Length.** `DESIGN.md` is 2,409 words plus tables (`wc -w`), about 4–5 pages against the requested 2–3.
- **Volume.**
  - README: 390 lines.
  - `LLD.md`: 755 lines.
  - `reports/`: 19 process reports. `wc -w reports/*.md LLD.md` → 81,773 words.

  The essentials are buried. A reviewer has to dig to find what is design and what is process log.
- **Doc vs code.**
  - The 10× claim "The read is already indexed" (`DESIGN.md:100`) holds only for stage filters (see Design 1).
  - The isolation holes in §5 leave out the seq scan across tenants.
- **Commit history.** It is real, not squashed, but the whole system landed in 8 minutes (`2b3f0f3` 17:14 → `7d5b668` 17:22, about 5,600 insertions), with docs first and tests committed before the worker. After that come about 60 fix, perf and report commits. It reads as generated, then hardened through rounds of automated QA. AI use is allowed. The question for the review call is ownership.

---

## Strengths

1. **Resumability is built on committed data.** The `pending` cursor commits in the same transaction as the moves and the counters. Under 3 SIGKILLs mid-transaction, with concurrent edits and retries, it finished with exact counters and one history row per deal.
2. **Layered guards against a double move, each tested.** Advisory lock, item row lock plus a not-final guard plus counting `RETURNING` rows, and a unique `(job_id, opportunity_id)` history index. Mutation M5 shows the tests guard them.
3. **The collision rule is correct and argued.** `FOR NO KEY UPDATE` avoids blocking on the selection's FK locks, and a manual move always wins. 1,500 and then 5,991 concurrent manual moves lost 0 updates. Worst manual move was 27.9 ms.
4. **Benchmarks reproduce.** Within about 1–3 % for wall time and throughput, with every proof check passing. Caveats are stated, not hidden.
5. **Two-layer idempotency with typed filter columns.** Key unique per workspace plus one active job per filter (`NULLS NOT DISTINCT`), with an honest list of where retries still slip through.

## Weaknesses

1. **Non-stage filters seq-scan the shared table.** Owner-only or date-only filters scan every tenant's rows, measured at 959 ms and 1,216 ms on 537.5k rows. This is the real first failure at 20M deals and an unlisted isolation hole. `DESIGN.md:100` says the read is indexed.
2. **The selection cannot resume.** It is one transaction, and crashes during it count toward `MAX_ATTEMPTS`. I reproduced a permanent `attempts_exceeded: 5` failure with nothing selected. That risk grows with the 10× selection time.
3. **Over-built and over-documented against the brief.** Close-to-exhaustive validation and an error taxonomy, a job list endpoint plus its index, config-validation tests, 19 process reports, and a `DESIGN.md` about twice the length asked for.
4. **The planner tricks will be hard to defend live** (`batch.ts:96-106`). They work, but they depend on planner behaviour, and the reason sits in a 7-line comment.
5. **Isolation is measured narrowly.** One bulk job and light interactive load. Concurrent bulk jobs in several tenants, which the design says can reach 8,000 rows/s with no global cap, were not measured.
6. **Health has no "no worker" signal.** A dead worker fleet leaves jobs `waiting_for_worker` indefinitely.
7. **The headline measures ~46k, not 50k** (disclosed).
8. **Commit history:** the core arrived as one 8-minute burst.

## What would raise the score (ranked)

1. **Index or bound the non-stage selection.** Add `(workspace_id, created_by)` and `(workspace_id, created_at)` indexes, or force the selection to scope by workspace first. Add this to the §5 holes and the §6 first-to-fail analysis.
2. **Page the selection** (keyset on `opportunity_id`, committed chunks), so a crash during selection resumes instead of burning attempts. Add a test that SIGKILLs during selection.
3. **Cut `DESIGN.md` to 2–3 pages,** and move `reports/` out of the submission or into one short appendix. Reviewers should find the reasoning, not the process.
4. **Measure the isolation worst case.** Run 4 tenants' bulk jobs at once plus interactive load in a 5th tenant. Add a global cap if it degrades.
5. **Close the A→B→A gap** with a row version or `updated_at` check captured at selection.
6. **Replace the `enable_seqscan` toggle** with a plan-stable statement, for example an `UPDATE` joined to `unnest` by primary key, and keep the EXPLAIN test.
7. **Add a staleness signal for missing workers** (for example, `waiting_for_worker` for more than N s → `stuck`).
8. **Benchmark exactly 50,000 deals,** and commit the median script.

---

## Evidence log (commands run)

- `docker compose -p bsmeval up -d --build` → 7.97 s. `docker wait bsmeval-test-1` → `0`. Logs show `ℹ tests 34`, `ℹ pass 34`, `ℹ fail 0`, `ℹ duration_ms 34449.566474`.
- `docker build --no-cache -t bsmeval-clean:check .` → 13.2 s, success.
- Mutation runs: `tmp/eval/mutate.sh <name> <file> <perl-subst> <test> <db>` (M1–M5 above, fresh database per mutation).
- Probes: `tmp/eval/probe/collide.mjs`, `adv.mjs`, `killstorm.mjs`, `killstorm2.mjs`, with SQL checks `check.sql` and `storm2.sql`.
- Benchmarks: a scratch copy of the repo (so the git-ignored `scripts/bench/results/` in the submission stays untouched), run with `BENCH_PROJECT=bsmeval`. Commands: `run.mjs fresh --rows-per-sec 2000|0`, `bulk`, `openloop --mode baseline --seconds 30`, `openloop --mode during`, `kill --at 0.6 --down-ms 5000`. Raw output: `tmp/eval/bulk-paced.json`, `bulk-unpaced.json`, `ol-base.json`, `ol-during.json`, `kill.json`.
- Selection scans: the submitted jobs logged `"selection" … total_items 9464, ms 959` and `total_items 16123, ms 1216`. `EXPLAIN` showed `Parallel Seq Scan on opportunities`, `Rows Removed by Filter: 171150` per worker.
- Cleanup: `compose.sh down -v --remove-orphans`, `docker compose -p bsmeval down -v`, and the mutation images removed. Afterwards no `bsmeval` containers or volumes existed, and `git status --short` was empty except for this file.
