# 07 — Regression after the code-review fixes

Tester: QA agent, fresh context. Inputs: `problem.pdf`, `README.md`, `DESIGN.md`, `LLD.md`, the code, `reports/06-final-accuracy.md` (scenario list and invariant checks) and `reports/code-review.md`. No other report was read.

**Result:** every review fix works as described, and the whole regression passes. Every job checked has exact per-item outcomes and clean invariants. That covers a ~49k job with manual moves, a ~48k job killed with SIGKILL and resumed, a ~45k job across a database restart, and two worker containers. The whole-database sweep is clean (1,547 completed jobs, 7,191 / 7,191 job_history rows to jobs writes).

**One medium failure.** It is a side effect of the lock-wait fix. A job blocked by an outside row lock **never reaches `stuck`**: it stays `slow` for as long as the lock is held. Report 06 K04 showed `stuck` after about 60 s. README, DESIGN and LLD 6 still promise `stuck`.

Also found: one low gap (a `FOR UPDATE` lock taken before the selection holds the slot) and two low documentation drifts.

| Group | Rows | PASS | FAIL |
|---|---|---|---|
| 1 Bring-up and flakiness | 4 | 4 | 0 |
| 2 Review fixes | 38 | 37 | 1 (medium) |
| 3 Regression (from report 06) | 16 | 16 | 0 |
| 4 Whole-database sweep | 1 | 1 | 0 |
| 5 Probes and documents | 3 | 0 | 3 (low) |

## Environment

| Item | Value |
|---|---|
| Date | 2026-12-20 / 21 |
| Host | Apple M3 Pro, 11 cores, 19,327,352,832 bytes RAM (`sysctl`) |
| Docker | server 29.10.2, Compose 5.8.1, VM 11 CPUs / 8,319,303,680 bytes; PostgreSQL 16.16 |
| Repo | branch `feat/bulk-stage-move-impl`, HEAD `95228bd`, `git status --short` empty before the report |
| Changes since report 06 | `git log 64e1a8e..HEAD`: `validation.ts` (UTC year > 9999 → invalid), `config.ts` (min 1 for 5 settings; `BATCH_SIZE / BULK_ROWS_PER_SEC` < 60 s), `scheduler.ts` (5 lock conflicts in a row end the turn; `attempts - 1`), `batch.ts` (restore the previous `enable_seqscan`), `migrate.ts` / `seed.ts` (advisory keys `(727274,1)` / `(727274,2)`), `migrations/003_jobs_list_index.sql`, tests (21 → 31) |
| Stack | Project `bsmrevqa`, one stack. Brought up with `up -d --build`, small seed, then `run --rm seed --size large` (run while a job was running, see R-L3) |
| Audit (DB only) | `setup.sql` from report 06: trigger `qa_job_write` on `jobs` → `qa_job_writes`, and baselines `qa_status_snap` / `qa_stage_snap`. The baselines were extended to the 500,003 deals from the large seed. `qa_stage_snap.base` is the history id at each baseline (37,500 small / 571,039 large) |
| Scripts | `/Users/gaurav/.claude/jobs/5ea64245/tmp/qa-rev/`. New: `dates.py`, `dates2.py`, `locks.py`, `lockwait.py`, `jobslist.py`, `jobslist2.py`, `health.py`, `big.py`, `twow.py`, `idle.py`. Reused from `qa-final/` after reading them, with only the project name and paths changed: `qa.py` (= `acc2/qa.py`), `chk.py`, `fn/lib.mjs`, `fn/api.mjs`, `fn/bulk.mjs`, `setup.sql`, `sweep.sql` (its fixed history id 537500 became the per-deal `s.base`). Raw output is in the `*.out` files |

**Invariants checked on every job** (`qa.py:inv`):
- When completed: completed + skipped = total_items = count(job_items), and 0 items are pending.
- Counters equal the item status counts.
- Exactly 1 `opportunity_history` row per completed item, 0 for skipped items.
- Every completed deal is in the target stage.
- No history row outside the job's items, and no item from another workspace.
- History status equals deal status.
- `count(job_history)` = `count(qa_job_writes)`, and the last `job_history` row equals the `jobs` row.

**Extra checks on the large jobs** (`chk.py`):
- `exact_compare`: the final `(status, remark)` of every item matches an outcome computed in advance.
- `rule_check`: every item checked against its deal's stage history.
- No deal in the Large workspace changed stage outside a job or a manual move.

---

## 1. Bring-up and flakiness (4 / 4)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| S01 | `docker compose -p bsmrevqa up -d --build` | exit 0, services up | `up exit=0`, 7.43 s. `ps`: db healthy, migrate/seed `Exited (0)`, api `Up (healthy)`, worker up. Migrations `001_init.sql, 002_speed_indexes.sql, 003_jobs_list_index.sql` | PASS |
| S02 | `docker wait` on the test container, and its summary | 0; 0 failures | `wait=0`; `ℹ tests 31 ℹ pass 31 ℹ fail 0 ℹ duration_ms 27604.0` | PASS |
| S03 | `docker compose -p bsmrevqa run --rm test` #1 | exit 0 | `exit=0`; 31/31; 27791.1 ms | PASS |
| S04 | same #2 | exit 0 | `exit=0`; 31/31; 29730.1 ms | PASS |

---

## 2. Review fixes (37 / 38)

### 2a. Dates past year 9999 in UTC (`dates.py`, `dates2.py`, Small 4)

| ID | `filter` | Expected | Actual | Result |
|---|---|---|---|---|
| R-D01 | `created_to 9999-12-31T23:59:59.999Z` (last UTC ms) | 202 | `202`; job completed, 3,524 items, `problems=[]` | PASS |
| R-D02 | `created_from 9999-12-31T23:59:59.999Z` | 202 | `202`; completed, 0 items | PASS |
| R-D03 | `created_from 9999-12-31T23:59:59.999+00:00` | accepted | First run: `200`, because D02 (the same instant) was still active, which is the documented same-job rule. Alone (`dates2.py`): `202`, completed. Sending the `Z` form again with a new key while it was active → `200 same_ref=True` | PASS |
| R-D04 | `created_from 9999-12-31T23:00:00+05:30` (UTC 17:30) | 202 | `202`; completed, 0 items | PASS |
| R-D05 | `created_from 9999-12-31T23:59:59.999-00:01` (UTC 10000-01-01T00:00:59.999) | 400 | `400 VALIDATION_FAILED` "filter.created_from must be an ISO 8601 date-time with an offset…" | PASS |
| R-D06 | `created_to 9999-12-31T20:00:00-05:00` (UTC 10000-01-01T01:00) | 400 | `400 VALIDATION_FAILED` | PASS |
| R-D07 | `created_to 9999-12-31T10:00:00-14:00` (UTC exactly 10000-01-01T00:00) | 400 | `400 VALIDATION_FAILED` | PASS |
| R-D08 | `created_from 9999-12-31T09:59:59.999-14:00` (UTC 9999-12-31T23:59:59.999) | accepted | Same as D03: `200` while D02 was active; alone `202`, completed; same-instant replay `200 same_ref=True` | PASS |
| R-D09 | `created_from 10000-01-01T00:00:00Z` | 400 | `400 VALIDATION_FAILED` | PASS |
| R-D10 | `created_from 0001-01-01T00:00:00+14:00` (UTC year 0) | 202 or 400, never 500 | `400 VALIDATION_FAILED` | PASS |
| R-D11 | `created_to …-23:59` (offset over 14 h) | 400 | `400 VALIDATION_FAILED` | PASS |
| R-D12 | valid `created_from`, `created_to 9999-12-31T23:30:00-01:00` | 400 | `400 VALIDATION_FAILED` | PASS |
| R-D13 | No server error, and only accepted requests make jobs | 0 `INTERNAL_ERROR`; jobs = accepted | `api INTERNAL_ERROR lines: 0`; `jobs created: 3 accepted: 3` | PASS |

### 2b. Bad worker settings refused at start (`config.out`)

Command: `docker compose -p bsmrevqa run --rm --no-deps -e <setting> worker`, then the exit code and the `Error:` line.

| ID | Setting | Expected | Actual | Result |
|---|---|---|---|---|
| R-C01 | `BATCH_SIZE=0` / `-1` / `abc` / `1.5` | exit ≠ 0, message names the setting | `exit=1 :: Error: BATCH_SIZE must be an integer >= 1, got "0"` (also `"-1"`, `"abc"`, `"1.5"`) | PASS |
| R-C02 | `WORKER_SLOTS=0`, `POLL_INTERVAL_MS=0`, `MAX_JOB_ITEMS=0`, `MAX_ATTEMPTS=0` | refused | `exit=1`, each `… must be an integer >= 1, got "0"` | PASS |
| R-C03 | `BATCH_SIZE=120000 BULK_ROWS_PER_SEC=2000` (exactly 60 s) | refused | `exit=1 :: Error: BATCH_SIZE / BULK_ROWS_PER_SEC must be under 60 s (the worker's idle_session_timeout), got 120000 / 2000` | PASS |
| R-C04 | `BATCH_SIZE=60 BULK_ROWS_PER_SEC=1`, `BATCH_SIZE=500 BULK_ROWS_PER_SEC=8` | refused | `exit=1`, the same message with `60 / 1` and `500 / 8` | PASS |
| R-C05 | Just inside the limit: `59 / 1`, `119999 / 2000`, and `120000 / 0` (pacing off) | starts | `state=running`, `worker_started … batch_size 59 / 119999 / 120000` | PASS |
| R-C06 | A 59 s pacing pause keeps the session (`idle.py`: `BATCH_SIZE=59 BULK_ROWS_PER_SEC=1`, 100 items, Small 2) | completes, no connection error | `completed total=100 in 118.6s`; events `['claim','job_completed','selection']`, errors `[]`; `job_hist=7/writes=7 problems=[]` | PASS |

### 2c. Outside row lock: the slot is given away (`lockwait.py LW1`)

Setup:
- Worker settings: `WORKER_SLOTS=1 BULK_ROWS_PER_SEC=500`; `LOCK_TIMEOUT_MS=2000`, `LOCK_RETRY_DELAY_MS=200` and `MAX_ATTEMPTS=5` are the defaults.
- Job A: Small 3 `{stage_id: 40}` → 37, 2,939 items.
- After A's selection, psql held `BEGIN; SELECT id FROM opportunities WHERE id=28250 FOR UPDATE; SELECT pg_sleep(75); COMMIT`. Deal 28250 is A's last item, still pending.
- Once A logged its first `batch_lock_retry`, two jobs from other workspaces were submitted: B (Small 4 `{stage_id: 50}` → 49) and C (Small 5 `{status: open}` → 63).

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| R-W01 | A's turn ends after 5 lock conflicts in a row | `slice_end lock_wait=true` | `batch_lock_retry: 24`, `max in_a_row: 5`, `slice_end lock_wait=true: 4`, lock-wait turns `[15874, 10907, 10863, 10867]` ms | PASS |
| R-W02 | Other workspaces' jobs progress on the only slot while the lock is held | B and C complete during the hold | B (4,250) completed at +18.3 s, C (3,501) at +26.2 s after A's first conflict. The lock was held 76.1 s. Samples: `(11.5, A waiting_for_worker, B in_progress 1500)`, `(22.8, B completed, C in_progress)` | PASS |
| R-W03 | Attempts are not used up by waiting | attempts ≤ 1, never `failed` | Max attempts while held `1`. Attempts history `0,1,1,0,…,1,0,1,0,0`. An earlier run (75 s, B empty) had **7 claims of A, more than MAX_ATTEMPTS = 5**, and A still completed (`lw1.out`) | PASS |
| R-W04 | A completes correctly after the release | completed, exact | `completed/done total=2939 c=2939 s=0` 0.00 s after release, `attempts=0`. Locked deal: `completed`, now in stage 37. `INV … job_hist=19/writes=19 problems=[]` | PASS |
| R-W05 | B and C invariants | `[]` | B `4250 … job_hist=14/writes=14 problems=[]`; C `3501 … 13/13 problems=[]` | PASS |
| R-W06 | **Health of a job blocked by a row lock** (`lockwait.py K04`; 4 slots, rate 500; deal 28250 held 90 s, job 727286, 3,011 items) | `slow`, then **`stuck`** after `STUCK_AFTER_SEC` (60 s), as in report 06 K04 and README / DESIGN / LLD 6 | **Never `stuck`**: `{'progressing': 7, 'slow': 38}`, `first stuck at: None`. `updated_at` moves every ~11 s (`19:38:35, :46, :57, 19:39:08, :19, :30`) because each lock-wait turn writes `attempts` (claim +1, `slice_end` −1). The LW1 run with 1 slot shows the same: 43 `slow`, 15 `waiting_for_worker`, 0 `stuck` over 76 s. The job completed correctly (`3011`, `problems=[]`) | **FAIL (medium)** |

### 2d. Migrate and seed while jobs run (`locks.py`)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| R-L1 | Job id **727274** (`setval` so the old migrate key collides) runs and holds its lock. Run `docker compose run --rm migrate`, then `run --rm seed` | Both exit at once; the job keeps running | Locks: `[0, 727274, 1, granted, bulk-worker]`. migrate `exit=0 0.32s`, seed `exit=0 0.97s`. Job `in_progress progressing 200/1854`, then `completed 1854`, `problems=[]`. `run --rm migrate` alone prints `migrations: up to date` | PASS |
| R-L2 | An outside session holds `pg_advisory_lock(727274,1)` and `(727274,2)` for 25 s. Submit a job | The job is claimed and completes; migrate waits | Locks `[727274,1,2,qa_holder]`, `[727274,2,2,qa_holder]`. Job 727275 `completed total=127 in 0.44s` while the holder was still running. A migrate started meanwhile was `running` after 3 s, and `exited exit=0` after the release | PASS |
| R-L3 | `run --rm seed --size large` while a Main job runs. Submit a new job during the seed, and run migrate during the seed | The job is claimed; Main keeps going; migrate does not wait for the seed | Locks during seed: `[0,727276,1,bulk-worker]`, `[727274,2,2,seed]`. New job `completed total=202` at seed+3.34 s, seed still running. migrate `exit=0 0.49s`. Main 1,500 → 2,500 during the seed, final `completed 4665`, `[]`. Seed `exit=0`, `created Large workspace: 500000 deals in 8946 ms` | PASS |

### 2e. GET /jobs after migration 003 (`jobslist.py`, `jobslist2.py`)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| R-J1 | Index exists | `(workspace_id, id)` | `CREATE INDEX jobs_workspace_id_id ON public.jobs USING btree (workspace_id, id)` | PASS |
| R-J2 | Plan after 1,500 more jobs in Small 5 and `ANALYZE` | Small and empty workspaces use the new index | ws 7 (0 jobs) and ws 2 (5 jobs): `Index Scan Backward using jobs_workspace_id_id`, 0.125 / 0.144 ms. ws 6 (1,502 of 1,548 jobs): `Index Scan Backward using jobs_pkey`, 0.127 ms. Expected for a workspace that holds most of the rows; README names this limit | PASS |
| R-J3 | Every workspace, `limit` 1 / 3 / 50 / 200, every page plus one past the end, against SQL `ORDER BY id DESC` (8 fields, no `filter` / `health`, pagination flags) | 0 bad | `GET /jobs pages requested: 87 bad: 0` | PASS |
| R-J4 | ws 6 with 1,502 jobs, `limit` 200 / 37 | Equal to SQL | 1,502 rows each way; 8 pages (last page 102 rows) and 41 pages (last 22); `pages 49 bad 0` | PASS |
| R-J5 | Errors | 400 / 404 | `limit=0, 201, -1, abc`, `page_no=0, 1.5` → `400 VALIDATION_FAILED`. No header → `400 MISSING_WORKSPACE_HEADER`. Unknown workspace → `404`. Another workspace's job → `404` | PASS |
| R-J6 | Speed | ms | `50 x GET /jobs?limit=50`: 1.2 ms (ws 2), 1.5 ms (ws 6); page 30: 1.9 ms | PASS |

### 2f. Health values (`health.py`; api `STUCK_AFTER_SEC=10`, worker 300 rows/s; Main `{stage_id: 12}` → 2, 7,817 items)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| R-H1 | `GET /health` | `200 {"status":"ok"}` | `(200, {'status': 'ok'})` | PASS |
| R-H2 | Each state | queued → progressing → slow → stuck → waiting_for_worker → done | Worker stopped: `queued` 0.0–2.3 s. Running: `progressing` 2.8–10.0 s (2,500). Paused: `progressing` 10.7–12.2, `slow` 12.7–18.9, `stuck` 19.4–25.5. Unpaused: `slow` 26.8–28.9 (4,000). SIGKILL: `waiting_for_worker` 29.5–31.1. Restart: `done` 34.1 s, 7,817. `job_hist=22/writes=22 problems=[]` | PASS |
| R-H3 | `failed` | `failed`, nothing moved | Large `{stage_id: 73}` (109,498 deals): `failed failed too_many_matches: more than 50000 items 0 moved 0` | PASS |
| R-H4 | Settings restored | defaults | `STUCK_AFTER_SEC=60`, worker `2000` | PASS |

`enable_seqscan` restore (`batch.ts`): covered by suite test "the previous `enable_seqscan` is restored" (31/31 × 3) and not reproduced separately here. No large job showed a slow batch (all ran at ~1,965 items/s).

---

## 3. Regression from report 06 (16 / 16)

| ID | Scenario | Expected | Actual (raw output file) | Result |
|---|---|---|---|---|
| G-01 | `fn/api.mjs` on Small 1 and 2: every endpoint's happy path and main errors. Covers /health, /stages, POST/GET/PUT opportunities, POST /jobs (replay, 10 concurrent same key, key reuse 422, active duplicate 200, 400s, 422s), GET /jobs, /jobs/{id}, items | as report 06 | `PASS 94 FAIL 0` (`fn/api.out`). E.g. `E06 … 1 ref, statuses 200×9,202`, `E04 422 IDEMPOTENCY_KEY_REUSED`, `C13 404`, `D07 422 STAGE_INACTIVE`, `I04 372 equal=true` | PASS |
| G-02 | `fn/bulk.mjs` on Main: one bulk move per filter field (status + value range, owner, status, value range, date range with `+05:30`, combination), each checked by SQL | 51 / 51 | `PASS 51 FAIL 0` (`fn/bulk.out`). Sets equal SQL: J1 8,305 (late deal `in_items=false stage=1`), J2 397, J3 1,590, J4 1,094, J5 3,037, J6 7,683 | PASS |
| G-03 | Manual moves during a running Main job (J6) | exact remarks | `7663+20`. 10 `stage_changed: expected X, found 8` with the person's stage kept; 10 `already_in_target`; 0 job history rows for edited deals; `status changed 0 (20001 deals compared)` | PASS |
| G-04 | 20 concurrent POSTs, same key (`big.py IDEM`, Small 2) | 1 × 202 + 19 × 200, 1 job | `{200: 19, 202: 1} refs 1` | PASS |
| G-05 | 20 concurrent POSTs, new keys, same filter | 1 job | `{202: 1, 200: 19} refs 1` | PASS |
| G-06 | 10 concurrent POSTs, same key, 2 bodies | no 500, 1 job | `{202: 1, 422: 5, 200: 4} refs 1` (README notes this can rarely give 2 jobs; not seen) | PASS |
| G-07 | Replay after completion; same key with another body | 200 same job; 422 | `200 True completed`, `jobs with key: 1`; `422 IDEMPOTENCY_KEY_REUSED`. All 3 jobs `problems=[]` | PASS |
| G-08 | **~49k job with manual moves** (`big.py MIX`): Large `{stage_id: 75, value_max: 87581.20}` → 77. 800 PUTs on the last 1,200 items while the job ran (`tail_plan`: 1/6 into the target, 1/6 to 10 rotating other stages, 1/6 A→B→A) | exact per-item | `selected total=49000 after 0.91s`; `manual PUTs {200: 800} in 0.41s` at processed 3,000. `completed done 49000 48600 400`, wall 24.93 s = 1,965 /s. `EXACT items=49000 expected_special=600 mismatches=0` | PASS |
| G-09 | G-08 rules and invariants | 0 / `[]` | `RULE violations 0` (48,600 / 400). `INV … opp_hist=48600 job_hist=111/writes=111 problems=[] attempts 0`. Status changed 0; moved outside the snapshot 0 | PASS |
| G-10 | **SIGKILL and resume, ~48k** (`big.py KILL`): Large `{stage_id: 74, value_max: 24353.15}` → 80, `docker compose kill -s KILL worker` at ≥ 60 % | waiting_for_worker; counters = DB | `selected total=48000`. 5 samples 1 s apart, all `in_progress/waiting_for_worker c=29500 s=0 db_done\|hist=29500\|29500`. Worker `exited exit=137` | PASS |
| G-11 | G-10: 800 PUTs spread over the 18,500 pending items while down, then `up -d worker` | completes, exact | `{200: 800}`; `completed done 48000 47600 400`, restart→done 9.55 s, wall 30.82 s. `EXACT items=48000 mismatches=0`; 36 batches mix skipped and completed | PASS |
| G-12 | G-10 full SQL invariant check | 0 / `[]` | `RULE violations 0`. `INV … opp_hist=47600 job_hist=108/writes=108 problems=[] attempts 0`. Status changed 0; moved outside the snapshot 0 | PASS |
| G-13 | **Two worker containers** (`twow.py`: `--scale worker=2`, `WORKER_SLOTS=1 SLICE_BATCHES=2 BATCH_SIZE=200 BULK_ROWS_PER_SEC=3000`), 8 jobs in 7 workspaces (2 in Main) | both claim; one running job per workspace; no double history | worker-1 claimed 7 jobs, worker-2 claimed 4; 3 jobs claimed by both in different turns; errors 0 / 0. Max in_progress per workspace `{1:1, 5:1, 7:1}`. Duplicate (job, deal) history rows `0` | PASS |
| G-14 | G-13 invariants | `[]` | 7 jobs `problems=[]` (13,536 … 66; ws 3 had 0 matches). Main's first job shows `completed_not_in_target`: all 13,536 of its deals were moved on by Main's second job (SQL `13536\|13536`), by design, as in report 06 P-B2b | PASS |
| G-15 | **DB restart mid-job** (`big.py DBR`): Large `{stage_id: 76, value_max: 239747.34}` → 82, 45,000 items, `docker compose restart db` at 13,500 | completes; api / worker not restarted | restart `exit 0 7.1s`. GET codes `{500: 1, 200: 51}` (the 500 is documented). `completed 45000 45000 0`, 15.9 s after the restart. api / worker `running restarts=0`; `/health 200` | PASS |
| G-16 | G-15 full check | 0 / `[]` | `EXACT mismatches=0`. `RULE violations 0`. `INV … job_hist=104/writes=104 problems=[] attempts 0`. Status changed 0; moved outside the snapshot 0 | PASS |

---

## 4. Whole-database sweep (1 / 1)

`sweep.sql` at the end (`sweep.out`):

| Check | Value |
|---|---|
| jobs by status | completed=1547, failed=1 (the intended `too_many_matches`, R-H3) |
| completed jobs: sum≠total, total≠items, pending>0 / counters ≠ item counts | 0 / 0 |
| completed items without exactly 1 job history row | 0 |
| job history rows for non-completed items / outside the snapshot / stage ≠ target | 0 / 0 / 0 |
| job_history rows / jobs writes | 7191 / 7191 |
| jobs whose job_history count ≠ writes / whose last row ≠ jobs row | 0 / 0 |
| deal status changed vs baseline | 0 |
| deals whose stage ≠ newest history row / without history | 0 / 0 |
| deals moved vs stage baseline with no history row after baseline | 0 |
| job-moved history rows total | 249,301 |
| leftover QA triggers | 0 |

---

## 5. Probes and documents (0 / 3)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| X-01 | `FOR UPDATE` on a matching deal taken **before** the job is submitted (`lockwait.py LW2`; 1 slot; held 30 s). A: Small 3 `{status: lost}`; B: Small 4 `{status: lost}` | The slot is given away, as for batches | The selection's `INSERT … job_items` waits on the foreign key's key-share lock. The selection has no `lock_timeout`, so the slot is held: **A and B both `created/queued` for all 14 samples (2.1–28.3 s)**. Both completed after the release (240 / 294, `[]`). The app's own manual move uses `FOR NO KEY UPDATE` and does not block this (LLD 4.6), so only an outside `FOR UPDATE` / `FOR KEY SHARE` writer triggers it. With 4 slots, it takes 4 such locks to stall every other workspace | FAIL (low) |
| X-02 | README test count | 31 | `README.md:59` comment still shows `ℹ tests 21 / ℹ pass 21`; `README.md:316` says "21 end-to-end tests". Elsewhere it says 31, and the suite runs 31 | FAIL (low, docs) |
| X-03 | Worker-only settings in the API process | API ignores worker settings, or README says otherwise | `docker compose run --rm --no-deps -e BATCH_SIZE=0 api` → `exit=1 :: Error: BATCH_SIZE must be an integer >= 1, got "0"`. The config module is shared and compose passes the worker variables to `api` too. A bad worker setting so also stops the API. README's table lists `BATCH_SIZE` as "Read by worker" | FAIL (low, docs) |

---

## Failures by severity

- **High:** none.
- **Medium:**
  1. **R-W06 — a job blocked by a row lock never shows `stuck`.** The lock-wait fix writes `jobs` at each lock-wait claim (`attempts + 1`) and at each `slice_end` (`attempts - 1`), about every 11 s. `job-health.ts` judges `stuck` by `idle_sec` from `updated_at`, so the 60 s threshold is never reached. Measured: 90 s hold → 0 `stuck` polls (38 `slow`); report 06 K04 got `stuck` after ~60 s. It breaks the README health table ("nothing committed for 60 s"), DESIGN.md:27 and LLD 6 / line 639 ("then `stuck` at `STUCK_AFTER_SEC`"). It weakens problem requirement 3 (tell slow from stuck): a job blocked forever reads `slow` forever. The job's correctness is not affected (R-W04).
- **Low:**
  1. X-01: an outside `FOR UPDATE` taken before the selection holds a slot, and the job shows `queued`, for as long as the lock is held. The lock-wait fix covers only batches.
  2. X-02: two stale "21 tests" spots in README.
  3. X-03: worker settings are validated in the API process too; the README table says "worker".
- **Not failures (harness):** R-D03 / R-D08 first returned `200` because an equal instant was already active (correct same-job rule). Rechecked alone: `202`.

## Teardown

`docker compose -p bsmrevqa down -v` after this report.
