# 06 — Final accuracy regression (after the performance changes)

Tester: QA agent, fresh context. Inputs read: `problem.pdf`, `README.md`, `DESIGN.md`, `LLD.md`, the code, and (for the scenario lists only) `reports/01-functional-test.md` and `reports/02-accuracy.md`. No other report was read. README/BENCHMARKS gaps are out of scope for this phase, as instructed.

**Result: no code defect found.** The performance changes did not break correctness. Every job checked had exact per-item outcomes and clean invariants. This includes three ~50k jobs that ran with `job_items` never analyzed or analyzed stale, each with skipped and completed items in the same batches. `enable_seqscan` is not left off for any later statement. Item paging matches SQL on all 4,386 pages compared. The only failures are **4 low-severity LLD/DESIGN contract drifts** (documentation). One of them, the health rule (R2-D3), was already open from round 2.

| Group | Rows | PASS | FAIL |
|---|---|---|---|
| 1 Bring-up and flakiness | 9 | 9 | 0 |
| 2 Targeted: performance changes (new) | 34 | 34 | 0 |
| 3 Functional regression (report 01, rounds 1 and 2) | 256 | 256 | 0 |
| 4 Accuracy regression, round 1 (report 02) | 204 | 204 | 0 |
| 5 Accuracy regression, round 2 (report 02) | 53 | 53 | 0 |
| 6 Final invariant sweeps (3 stacks) | 3 | 3 | 0 |
| 7 Contract documents vs code (LLD/DESIGN) | 4 | 0 | 4 (low, docs) |

Some old scripts carry seed-specific literals or round-1 expectations that the round-2 fixes deliberately changed. Those rows are marked "PASS*". The note on each row shows the raw script verdict and why the current contract gives PASS. None of them hides a product defect. Section 8 lists every one.

## Environment

| Item | Value |
|---|---|
| Date | 2026-12-20 / 21 |
| Host | Apple M3 Pro, 11 cores, 18 GiB (`sysctl`: 19327352832 bytes) |
| Docker | server 29.10.2, Compose 5.8.1, VM 11 CPUs / 7.7 GiB |
| Repo | branch `feat/bulk-stage-move-impl`, HEAD `37c09fb`, `git status --short` empty before the report |
| Code changed since accuracy round 2 (`d11e3e1`) | `migrations/002_speed_indexes.sql` (4 indexes), `src/worker/batch.ts` (item UPDATE rewritten; `set_config('enable_seqscan','off',true)` before it, `'on'` after it), `src/jobs/jobs.service.ts` (items paged in a subquery before the join), `scripts/bench/*` |
| Settings | compose defaults (BATCH_SIZE 500, SLICE_BATCHES 20, WORKER_SLOTS 4, BULK_ROWS_PER_SEC 2000, MAX_JOB_ITEMS 50000, MAX_ATTEMPTS 5) unless a row says otherwise |
| Stacks | Project `bsmfinalqa`, brought up clean 3 times (`down -v` between). Stack 1: targeted tests. Stack 2: functional + accuracy groups 1–4 + accuracy round 2. Stack 3: accuracy group 5 (needs a seed-state large workspace). Each: `up -d --build`, then `run --rm seed --size large` |
| Audit (DB only, not repo) | Same as report 02: trigger `qa_job_write` on `jobs` → `qa_job_writes` (one row per jobs insert/update), plus baselines `qa_status_snap` (deal status) and `qa_stage_snap` (deal stage), taken after the large seed |
| Scripts | `/Users/gaurav/.claude/jobs/5ea64245/tmp/qa-final/`. New: `chk.py`, `perf_a.py`, `perf_a3.py`, `rest_a1.py`, `seqscan.js`, `pb_setup.py`, `pb_live.py`, `paging.py`, `pc_pending.py`, `sweep.sql`, `setup.sql`. Reused (copied, repointed to `bsmfinalqa`): `fn/` (from qa1/qa2), `acc1/` (qa-acc), `acc2/` (qa-acc2). Changes to reused scripts are listed in section 8. Raw output is in `*.out` next to each script |

### Per-job invariant check (used on every job)

`acc2/qa.py:inv()` (unchanged from report 02) checks: completed + skipped = total_items = count(job_items) when completed; 0 pending when completed; counters = item status counts; exactly 1 `opportunity_history` row per completed item, 0 for skipped; history rows = completed items; completed deals in target; no history row outside the job's items; history status = deal status, stage = target; no cross-workspace item; `count(job_history)` = `count(qa_job_writes)`; last `job_history` row = `jobs` row.

New in this round, `chk.py`:
- `exact_compare(job, expected)`: every `job_items` row's final `(status, remark)` against an outcome computed in advance. Deals that a person moved have their own expected outcome. Every other item must be `completed`/NULL.
- `rule_check(job)`: every item against its deal's stage history.
  - Completed: exactly one job history row, to target, remark NULL, and the deal's previous history row is in `from_stage_id`.
  - Skipped: no job row, and the remark is backed by a manual history row made after selection. For `already_in_target`, that row is in the target. For `stage_changed: expected F, found X`, it is in stage X, with F = from_stage_id and X ∉ {from, target}.

---

## 1. Bring-up and flakiness (9 / 9)

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| S01 | `docker compose -p bsmfinalqa up -d --build` from repo root (stack 1) | exit 0, all services up | `exit=0`, 11.2 s; db healthy, migrate/seed `Exited (0)`, api `Up (healthy)`, worker up | PASS |
| S02 | `test` container (stack 1) | exit 0, 0 failures | `docker wait` → `0`; `ℹ tests 21 ℹ pass 21 ℹ fail 0 … duration_ms 18680.4` | PASS |
| FL1 | `docker compose -p bsmfinalqa run --rm test` #1 | exit 0 | `exit=0`; 21/21; 18364.4 ms | PASS |
| FL2 | same #2 | exit 0 | `exit=0`; 21/21; 18382.8 ms | PASS |
| FL3 | same #3 | exit 0 | `exit=0`; 21/21; 18471.9 ms | PASS |
| S03 | clean `up` stack 2 (`down -v` first) | exit 0, suite green | `up exit=0`; suite 21/21, 18704.2 ms | PASS |
| S04 | clean `up` stack 3 | exit 0, suite green | `up exit=0`; suite 21/21, 18483.1 ms | PASS |
| S05 | Large seed (stack 1 / 2 / 3) | 500,000 deals | `created Large workspace: 500000 deals in 9008 / 8692 ms` (stack 2: 9084 ms total) | PASS |
| S06 | Suite flakiness overall | no random failure | 6 of 6 runs green (3 `up` + 3 `run --rm`), durations 18.36–18.70 s | PASS |

---

## 2. Targeted checks of the performance changes (34 / 34)

### 2a. Batch item UPDATE under missing and stale statistics (`batch.ts`)

Before any job, `job_items` had never been analyzed: `pg_stat_user_tables` gave `last_analyze=never, last_autoanalyze=never`, and `pg_class.reltuples = -1`. The seed ANALYZEs only `workspaces, stages, opportunities, opportunity_history` (`scripts/seed.ts:116`). To keep that state through A1/A2, autovacuum was switched off on `job_items` (`ALTER TABLE job_items SET (autovacuum_enabled = false)`; reset before P-B).

Manual-move pattern (`chk.tail_plan`), applied to 1,200 chosen pending deals per job:
- i%6=0: moved into the target → expect `skipped`, `already_in_target`.
- i%6=1: moved to one of 10 other stages, rotating → expect `skipped`, `stage_changed: expected F, found X`. Each deal has its own X, so a remark written to the wrong row would show up.
- i%6=2: moved A→B→A → expect `completed`.
- Rest untouched → expect `completed`.

That is 800 PUTs on 600 special deals.

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| P-A1a | Fresh large seed, **no stats on job_items**: first job ever, Large `{stage_id:73, value_max:"11627.91"}` → 77, uninterrupted, default worker | completes | `submit 202`; selected 49,900 after 0.96 s; `completed done 49900 49500 400`; wall 25.38 s | PASS |
| P-A1b | Manual moves on the 1,200 highest-id items (processed last), applied before their batch | all 800 PUTs 200, done before reached | `{200: 800}` in 0.43 s; processed after moves = 3,000, tail starts at index 48,700 | PASS |
| P-A1c | Exact per-item comparison, all 49,900 items | 0 mismatches | `EXACT items=49900 expected_special=600 mismatches=0`; 3 batches (same `updated_at`) hold both skipped and completed items | PASS |
| P-A1d | History rule, all items; invariants | 0 violations; `problems=[]` | `RULE … violations 0` (49,500 completed, 400 skipped); `INV … opp_hist=49500 job_hist=115/writes=115 problems=[]`; deal status changed 0 | PASS |
| P-A1e | Stats really absent during the run | never analyzed | after: `['never','never','49900','99800','-1']` | PASS |
| P-A2a | **Right after A1, no ANALYZE**: Large `{stage_id:74, value_max:"29066.45"}` → 80, SIGKILL worker at ≥ 60 % | completes after restart | selected 49,870 in 0.67 s; `docker kill -s KILL bsmfinalqa-worker-1` → `exited exit=137 restarts=0`; `completed done 49870 49470 400`; restart→done 10.41 s; wall 32.98 s; attempts 0 | PASS |
| P-A2b | While killed: progress endpoint | in_progress/waiting_for_worker, counters = committed DB | 6 samples 1 s apart, all `in_progress/waiting_for_worker c=30000 s=0 db_done\|hist\|db_completed=30000\|30000\|30000` | PASS |
| P-A2c | 800 PUTs on 600 deals spread across the 19,870 pending items while the worker was down (deterministic) | all 200 | `{200: 800}` | PASS |
| P-A2d | Exact per-item comparison | 0 mismatches | `EXACT items=49870 mismatches=0`; **39** batches mix skipped + completed | PASS |
| P-A2e | History rule; invariants | 0; `[]` | `violations 0` (49,470 / 400); `job_hist=116/writes=116 problems=[]`; status changed 0 | PASS |
| P-A2f | Stats still absent | never analyzed | `['never','never','99770','198170','-1']` | PASS |
| P-A3a | **Stale stats**: `ANALYZE job_items` while every row is final (`pg_stats`: `{completed,skipped} {0.9913,0.0087}`, no `pending`), then Large `{stage_id:75, value_max:"59694.10"}` → 82, SIGTERM at ≥ 30 % | worker exits 0 after the batch; attempts 0; counters = DB | stop took 0.18 s, `exited exit=0`; `in_progress/waiting_for_worker total=45000 c=14000 db_done\|hist\|attempts=14000\|14000\|0` | PASS |
| P-A3b | 800 PUTs on 600 of the 31,000 pending items, then `start worker` | completes | `{200: 800}`; `completed done 45000 44600 400`; restart→done 15.00 s | PASS |
| P-A3c | Exact comparison + history rule | 0 / 0 | `EXACT items=45000 mismatches=0`; 60 mixed batches; `violations 0` | PASS |
| P-A3d | Invariants | `[]` | `job_hist=105/writes=105 problems=[]`; status changed 0 | PASS |

### 2b. `enable_seqscan` is not left off (`batch.ts`)

Code reading: both `set_config` calls pass `is_local = true`, so the value only lives until COMMIT or ROLLBACK. The `'on'` call is skipped when the UPDATE throws, but ROLLBACK (`rollbackQuietly`) ends the transaction, so the setting is reset anyway. The two tests below check this on a live database.

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| P-B1a | `seqscan.js` in the worker image (`/app/dist/src/worker/batch.js`), one pooled client (pool max 1): `processBatch` on a 1,200-item job, then `SHOW enable_seqscan` + `EXPLAIN SELECT * FROM stages WHERE workspace_id = 2` **on the same backend** | `on`, Seq Scan | before: pid 4489 `on`, `Seq Scan on stages`; batch `{"completed":500,"skipped":0}`; after: pid 4489 `on`, `Seq Scan` | PASS |
| P-B1b | Same connection, inside the next explicit transaction | `on` | pid 4489 `on`, `Seq Scan` | PASS |
| P-B1c | Batch that **throws inside the `UPDATE job_items`** (test trigger `BEFORE UPDATE ON job_items` RAISE for that job only), then same connection | throws; `on`; nothing written | `poison batch threw: qa item poison P0001`; pid 4489 `on`, `Seq Scan`; DB after: job 5 counters `0\|0\|0`, 0 history rows, 0 non-pending items (rolled back) | PASS |
| P-B1d | Release and reacquire from the pool (same backend) | `on` | pid 4489 `on`, `Seq Scan` | PASS |
| P-B1e | Control: the probe can see `off` | Index Scan when off | `SET enable_seqscan=off` → `Index Scan using stages_workspace_id_id_key on stages` | PASS |
| P-B2a | **Live worker sessions**: `ALTER DATABASE bulk SET session_preload_libraries='auto_explain'`, `auto_explain.log_min_duration=0`, `auto_explain.log_settings=on`; new worker; 3 jobs (6 batches, 2 slots reused across turns). Each logged plan lists non-default planner settings | only the item UPDATE (and the `set_config('off')` call itself) shows `enable_seqscan = 'off'` | `plans logged: 109 \| with enable_seqscan=off: 12`; `{"SELECT set_config('enable_seqscan', 'off', true)": 6, 'UPDATE job_items': 6}`; job_items UPDATE plans 6, all 6 with off. No `job_history` write, next-batch `SELECT … FOR UPDATE`, `opportunities` UPDATE, claim or candidate query planned with off | PASS |
| P-B2b | Those jobs are correct (job 4 had 20 manual skips made while the worker was stopped) | exact, invariants | `EXACT job4 1200 mismatches 0`; job 4 `1180+20`, `RULE violations 0`; jobs 4, 5, 6 `problems=[]`. Job 5 shows `completed_not_in_target`: job 6 was my follow-up job moving the same 600 deals on (by design), not a defect | PASS |
| P-B2c | Test settings removed | none left | `pg_db_role_setting` for `bulk`: none; `qa_item_poison` dropped | PASS |

### 2c. Items list paging after page-before-join (`jobs.service.ts`)

`paging.py` reads the full expected list once with a direct join query (`job_items ⋈ opportunities ⋈ stages … ORDER BY ji.id`). It then walks every page through the API, plus one page past the end. Each page is checked on all 8 fields (id, opportunity_id, opportunity_name, from_stage_id, from_stage_name, status, remark, updated_at), the key set, and `{page_no, limit, has_next, has_previous}`.

| ID | Job / status filter / limit | Rows | Pages (+1 past end) | Last page rows | Bad pages | Result |
|---|---|---|---|---|---|---|
| P-C1a | A1 (completed, 49,900), `skipped`, 200 | 400 | 2 (+1), last page exactly full → `has_next false` | 200 | 0 | PASS |
| P-C1b | A1 `skipped`, 7 / 1 | 400 | 58 / 400 (+1) | 1 / 1 | 0 / 0 | PASS |
| P-C1c | A1 `completed`, 100 / 200 | 49,500 | 495 / 248 (+1) | 100 / 100 | 0 / 0 | PASS |
| P-C1d | A1 no filter, 200 / 50 | 49,900 | 250 / 998 (+1) | 100 / 50 | 0 / 0 | PASS |
| P-C1e | A1 `pending`, 50 (none) | 0 | page 1 `[]`, `has_next false, has_previous false` | 0 | 0 | PASS |
| P-C2a | Main job stopped by SIGTERM mid-run (6,500 done, 13,501 pending, 30 manual moves on pending deals): `pending` 200 / 33 | 13,501 | 68 / 410 (+1) | 101 / 4 | 0 / 0 | PASS |
| P-C2b | same job: `completed` 200; no filter 200; `skipped` 10 (none yet) | 6,500 / 20,001 / 0 | 33 / 101 / 0 (+1) | 100 / 1 / 0 | 0 | PASS |
| P-C2c | after resume (19,971 + 30): `pending` 200; `skipped` 7 / 30; `completed` 200 / 19; no filter 137 | 0 / 30 / 19,971 / 20,001 | 0 / 5, 1 / 100, 1052 / 146 (+1) | 0 / 2, 30 / 171, 2 / 136 | 0 | PASS |
| P-C2d | `limit=500` | 400 | `400` | — | — | PASS |

Total 4,386 page requests, 0 differences. Resumed job: `RULE violations 0`, `INV … 19971/30 job_hist=50/writes=50 problems=[]`.

### 2d. Large dataset (500k workspace)

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| P-D1 | One ~50k move with full SQL invariant check | completes, invariants | P-A1 (49,900, 25.38 s) and L1 below (49,950, 25.02 s = 1,996 items/s; selection saved 0.02 s after submit), both `problems=[]` / set = SQL | PASS |
| P-D2 | One ~50k kill and resume with full check | completes, exact | P-A2 (SIGKILL at 30,000 / 49,870, exact 0 mismatches) and L2 (SIGKILL at 30,500 / 49,803, 11/11 rows) | PASS |

---

## 3. Functional regression, report 01 (256 / 256)

Stack 2. Workspaces: Main `915c3ef7…` (db 1), Small 1 `134df8e0…` (2), Small 2 `ff105859…` (3), Small 3 `527e3e9c…` (4), Small 4 `11e0df16…` (5), Small 5 `04ed421a…` (6), Large `121f1206…` (7).

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| T01–T05 | Dataset: 500,000 large; 12 uneven stages; ~18 months; 5 small; varied fields | as round 1 | 500,000; New Lead 109,833 (21.97 %) … Verbal Commit 9,897 (1.98 %); 2025-06-20 → 2026-12-20; small 2,000 / 2,750 / 3,500 / 4,250 / 5,000, 12 stages each; open 409,327 / won 38,656 / lost 33,986 / abandoned 18,031; 50 owners; value 500.00–499,998.82; 500,000 create-history rows | PASS ×5 |
| A01–I05, E30–E33 | `fn/api.mjs` (Small 1, Small 2): /health, headers, /stages, POST/GET/PUT opportunities, POST /jobs (idempotent replay, 10 concurrent same key, key reuse 422, active duplicate 200, all 400s and 422s), GET /jobs/{id}, GET /jobs, run to completion, items | all as in report 01 (C13 = 404 per round 2) | `94` lines `PASS`, `0` FAIL (`grep -c '^PASS' api.out` → 94) | PASS ×94 |
| J1a–i … J6a–k | `fn/bulk.mjs` on Main: 6 filters, each checked by SQL (set = SQL, counters, 1 history row per moved deal, nothing outside moved, statuses unchanged, remarks), late deal, 20 concurrent manual edits | as report 01 | 51 PASS / 0 FAIL. J1 `total=8224`, late deal `in_items=false stage=1`; J2 351; J3 1,486; J4 1,067; J5 3,008; J6 `7706 = 7686 + 20` (10 `stage_changed … found 8`, 10 `already_in_target`, 0 job history rows for edited deals) | PASS ×51 |
| K03 | Resume after worker restart | completed, sum = total | `completed/done 2789+0=2789` | PASS |
| K04 | `stuck` when a person holds a row lock 85 s | stuck after ~60 s, then completes | `stuck polls=12 first=60s:in_progress/stuck:0; final 84s:completed/done:3429` | PASS |
| K05 | After the lock wait | sum = total | `3429+0=3429` | PASS |
| K11 | `slow` at 50 rows/s | slow once the rate is judged | PASS*: slow on 10/20 polls, timeline `queued:0 progressing:250 slow:550 slow:800`. The first ~10 s read `progressing` because of the round-2 10 s guard, so the round-1 "nearly every poll" wording no longer applies. R2-H3 below is the current check | PASS* |
| K12 | `waiting_for_worker` after SIGTERM, counters frozen = DB | as stated | `in_progress/waiting_for_worker processed 1050->1050; db=1050` | PASS |
| K13 | Resume and complete | sum = total | `completed/done 4020+0=4020` | PASS |
| L01 | Filter over the cap (Discovery 50,049) | failed `too_many_matches: more than 50000`, 0 items, 0 history | `failed/failed … items\|history=0\|0` | PASS |
| L1a–h, x, y, z | ~50k move, Large New Lead → Demo Scheduled; latency probe | completes, set = SQL, all checks; no slow; 0 errors | PASS*, 11/11 on `large_l1.mjs`: `value<=11501.25`, 49,950 items, set equal, history `49950\|49950\|0`, 0 outside moved, 0 status changed, wall 25.02 s = 1,996 items/s, health never `slow`. Latency during the job: same ws p50/p95/p99 1.0/1.3/2.0 ms (n=24,002), other ws 0.5/0.8/1.0 ms (n=43,941), errors 0. The first run used the literal `value<=11669.24`, which matches **50,182** deals in this seed, and the job correctly failed `too_many_matches` (4 rows FAIL, product correct) | PASS ×11* |
| L2a–h, x, y, z | ~50k, Qualified `value<=98346.33` → Negotiation, SIGKILL at ~60 % | all checks; waiting_for_worker; attempts 0 | 11/11 PASS: 49,803 items; killed at 30,500; 6 samples `in_progress/waiting_for_worker c=30500 db_done\|hist=30500\|30500`; restart → done ~10.1 s; wall 34.04 s; attempts 0 | PASS ×11 |
| M01 | Two worker containers: B (same ws) queued until A completes; C (other ws) runs in parallel | as stated | PASS* (DB proof, as round 1): API saw `B queued while A in_progress=true; B in_progress only after A completed=t`. C (212 items) ran 18:08:40.352–.366, inside A's 18:08:40.340–18:08:57.117, with history ids 639–644 interleaved with A's 635–720. B's first write 18:08:57.126. The 300 ms API poll missed C. Literal filters needed changes, see section 8 | PASS* |
| M02 | All 3 complete, counters add up, no duplicate history | all ok | `…:completed:34000:34000:0:34000:0 \| …:10029:10029:0:10029:0 \| …:212:212:0:212:0` | PASS |
| R2-C13–C19 | Another ws's stage → 404; non-existent 404; bigint edges 400; page past end; limit 3 ids | as report 01 round 2 | 7/7 PASS (`404 NOT_FOUND` ×3, `400 VALIDATION_FAILED` ×2, `200 n=0`, ids `20017,20023,20025`) | PASS ×7 |
| R2-H1 | Main `value_min 0.00` → 9, poll 250 ms | no slow | `completed/done total=19866; polls=39; slow polls=0; other=0` | PASS |
| R2-H2 | Main `{stage_id:9}` → 8 at 500 rows/s | no slow | `total=20001; polls=166; slow=0`; progressing 0.56–41.22 s | PASS |
| R2-H3 | Small 3 `{status:"open"}` → 37 at 50 rows/s, BATCH 50 | slow on every poll ≥ 11 s after first batch | `judged polls=76, slow among them=76`; progressing 0.30–10.08 s, slow 10.33–30.16 s (target changed from 48 to 37: K01 had moved those deals into 48) | PASS |
| R2-J1a–J6k | `fn/r2filters.mjs` Small 5: 6 filters + late deal + 20 manual edits at 100 rows/s | as round 2 | 51 PASS / 0 FAIL; J1 2,426, late deal `stage=61` not in items; J6 `1793 = 1773 + 20`, `found 68` / `already_in_target`, 0 job history rows for edited deals | PASS ×51 |
| R2-Ka–h, Kx, Ky | `fn/r2kill.mjs` Main 20,001, SIGKILL at ≥ 60 % | as round 2 | 10/10: killed at 12,500 / 20,001 (`Exited (137)`), samples `c=12500 db_done\|hist=12500\|12500`, restart → done ~4.1 s, attempts 0 | PASS ×10 |
| N01–N04 | Global data invariants | 0 | see section 6 (all three stacks) | PASS ×4 |

Not counted: X01/X02 (README/BENCHMARKS, out of scope this phase); R2-D3 is in section 7. Old rows K01/K02 in `health.mjs` (100 rows/s variant, not in report 01's table) failed here only because that 2,789-item job finished before the script's SIGTERM. Their replacements K11/K12 pass.

---

## 4. Accuracy regression, report 02 round 1 (204 / 204)

| Group | Rows | Result | Notes (raw output in `acc1/*.out`) |
|---|---|---|---|
| G1 Happy paths (`g1.py`) | 16 | 16 PASS | all 7 filter fields alone and combined, first/last stage target, 0 and 1 match, Part 1 flow; `status changed count: 0` |
| G2 Boundaries (`g2.py` 57 + `g2cap.py` 6) | 63 | 60 PASS + 3 PASS* | **G2-04/06/07** return `['t_exact','t_micro']`. That is correct under the round-2 fix (`created_to` covers its whole millisecond, R2-F1a). The scripts still assert round-1 values, and G2-07 asserts `== ['t_micro']`, a harness bug. Cap rows with a `MAX_JOB_ITEMS=100 BATCH_SIZE=50 SLICE_BATCHES=1` worker: C01 100 completed (job_hist 11 = writes 11), C02 101 → `failed too_many_matches: more than 100`, 0 moved; C03 49; C04 51; C05 narrowed 100; C06 cap again, 2 turns |
| G3 Invalid input (`g3.py` + `g3b.py`) | 85 | 83 PASS + 2 PASS* | G3-48 and G3-71b fail in `g3.py` for the same harness reasons as round 1 (header override; a concurrent job). The `g3b.py` recheck gives `400 "body must be a JSON object"` and `same-stage: 200 … hist before 1 after 1`. G3-53 NUL → `400 VALIDATION_FAILED`. API log: 0 `INTERNAL_ERROR` |
| G4 Concurrency (`g4.py` + `g4b.py`) | 18 | 18 PASS | G4-01 `{202:1,200:19}` refs 1; G4-03 `{422:19,202:1}`; G4-04 `{202:1,200:9,422:10}`; G4-06 10 PUTs → +10 history, final = last; G4-07 +1; G4-08..13 exactly as round 1; **G4-14** 200 racing PUTs `{200:200}`, racers 51 completed / 108 stage_changed / 41 already_in_target, `rule_violations=0`; G4-15 `2841+159=3000`; G4-16 max in_progress 1, FIFO; G4-17 6 ws concurrent, all done 16.2 s; G4-18 B done at first poll |
| G5 Failure and retry (`g5.py`, `f09b.py`, `killhealth.py`, `lockrel.py`), stack 3 | 22 | 20 PASS + 2 PASS* | see below |

G5 detail (literal totals in `g5.py` replaced by an SQL count at submit time; F-06 filter narrowed to ≤ 50,000, see section 8):

| ID | Scenario | Actual | Result |
|---|---|---|---|
| F-01a | SIGKILL during a blocked selection | API `created/queued`; after kill `['created','1','-1','0','0','0','0']` | PASS |
| F-01b | Restart | `completed 14952`, attempts 0, job_hist 38 = writes 38 | PASS |
| F-02 @20/40/60 % | 3 SIGKILLs | counters = non-pending = history: 8,500 / 16,500 / 24,500, health `waiting_for_worker` each | PASS ×3 |
| F-02 | Finish | `completed 40067`, attempts 0, job_hist 91 = writes 91, wall 26.7 s | PASS |
| F-02c | 7 SIGKILLs each after progress (10–70 %) | kills at 4,500 / 8,500 / 13,000 / 17,000 / 21,500 / 25,500 / 30,000, attempts `0` after each; final `completed 42488`, job_hist 99 = writes 99, `problems=[]` (round 1 FAIL, fixed in round 2, still fixed) | PASS |
| F-02d | Health right after SIGKILL | `waiting_for_worker` at 0.04 s after the container was gone, in 7 of 7 kills (round 1 saw up to 1.73 s of `progressing`). `lockrel.py`: lock released 0.15 s and 0.14 s after the kill returned (2 runs; see section 8) | PASS |
| F-03 | 5 SIGKILLs in a row | PASS*: the job completed (`10057`, `problems=[]`). Every killed turn committed batches: job_history attempts never above 1, completed 1,100 → 7,400 → … Under the round-2 rule a committed batch resets `attempts`, so completing is correct. The no-progress path still fails as designed: **R2-F3** (`attempts_exceeded: 5`, 0 moved) passes in section 5 | PASS* |
| F-03b | Resubmit after F-03 | `202 total=0 … left=0` | PASS |
| F-04a | SIGTERM mid-job | exit 0, stop 0.1 s, `worker_stopped`, `['in_progress','0','24983','10000',…,'10000','10000']`, waiting_for_worker | PASS |
| F-04b | Restart | `completed 24983`, job_hist 61 = writes 61 | PASS |
| F-05 / F-05b | Replay after completion / same filter, new key | `200 same_ref=True completed`, 1 job with key / `202 total=0` | PASS ×2 |
| F-06a | `docker compose restart db` at 30 % | `completed 49600` (Discovery `value<=473309.89`), job_hist 114 = writes 114, `problems=[]` | PASS |
| F-06b | API across DB restart | `/health` 200 ×5 at end, `running exit=0 restarts=0`, `/stages` 200 | PASS |
| F-06c | (round 1: after a manual restart) | No manual restart needed any more; covered by F-06a | PASS |
| F-07a | Cap: New Lead 109,839 | `failed too_many_matches: more than 50000`, 0 items, 0 moved | PASS |
| F-07b | Narrowed resubmit | `202 completed total=45001`, job_hist 104 = writes 104 | PASS |
| F-07c | PUT during selection INSERT | 10 PUTs during selection, max 9 ms | PASS |
| F-08 | 2 workers × SLICE 2, 7 jobs in 7 ws | all completed (1,372 … 35,171), no duplicate history, invariants | PASS |
| F-09 | queued → slow → stuck → waiting_for_worker → done (`f09b.py`, fresh 3,000-deal ws, API `STUCK_AFTER_SEC=10`) | PASS*: `g5.py F09` used a stage F-08 had nearly emptied (265 deals, done before any state could show), the same as round 1. `f09b.py`: queued 0–0.8 s, progressing 1.6–10.9 s, slow 11.6–21.6 s, paused slow → stuck 32.4–39.6 s, killed `waiting_for_worker` 43.1–45.3 s, done 3000, `problems=[]` | PASS* |

---

## 5. Accuracy regression, report 02 round 2 (53 / 53)

| Group | Rows | Result | Key raw output (`acc2/*.out`) |
|---|---|---|---|
| A: round-1 fixes + poison | 18 | 18 PASS | R2-F1a/e from=to=`.123Z` (and `+05:30`) → `['t_edge','t_exact','t_micro']`; F1b 4; F1c `['t_after']`; F1d `['t_before']`; F1f `[]`. F2a–c NUL name → 400 ×3; F2d `\u0001` → 201; F2e–h NUL in filter → 400 ×4. **F3 poison** (`BEFORE UPDATE ON opportunities` RAISE) → `failed attempts_exceeded: 5` after 16.6 s, 0 moved, 300 pending. **F4** 7 SIGKILLs → `completed 40000`, job_hist 94 = writes 94, max attempts 1. **F5a** DB restart at 30 % → `completed 40000`, attempts 0. **F5b** api/worker `restarts=0`, /health 200 |
| Happy paths (`r2_reg.py H`) | 5 | 5 PASS | items = SQL each, `problems=[]` |
| Boundaries (`B`) | 7 | 7 PASS | B1 1,000; B2 1,001; B3 1; **B4 50,001 → `too_many_matches`, 0 items**; **B5 exactly 50,000 completed**, job_hist 115 = writes 115, set_equal; B6 `[400,200,200,400]`; B7 page 250 `has_next=False`, page 251 empty |
| Invalid input (`I`) | 14 | 14 PASS | all codes as round 2; rejected POSTs wrote 0 jobs |
| Concurrency (`C` + `r2_C6b.py`) | 6 | 6 PASS | C1 / C2 `{200:19, 202:1}` refs 1; C3 2,000 and 1,001; C4 `PUT {200:10}`, 5 + 5 skipped, stage kept; C5 4 ws (8,000 / 5,000 / 3,000 / 12,000) all completed. **C6** (`r2_C6b.py`, 2 containers × 1 slot): all ok, dup 0, both containers claimed. `r2_reg.py C` also prints an older C6 variant (4 slots each) as FAIL: `worker-2: {}` claims, dup 0. Round 2 recorded the same behaviour as observation 3 and reported C6 from `r2_C6b.py` |
| Failure and retry (`R`) | 3 | 3 PASS | R1 SIGKILL both at 40 %: `12000/12000/12000`, final 30,000; R2 replay 200 same ref; R3 SIGTERM both: `attempts 0, 9000 = 9000`, final 30,000 |

Observations re-run (round 2 B/C, not failures, unchanged):
- DB stopped 10 s (`r2_outage.py`): during the outage `/health` 503 and the other calls 500 `INTERNAL_ERROR`, each answered in 3–115 ms. The first `/health` 200 came 0.28 s after `start db`. The running job completed 20,000, job_hist 48 = writes 48. api/worker `restarts=0`.
- DB paused 10 s (`r2_pause.py`): POST /opportunities, /health and /jobs each waited **10.17 s**, then succeeded. There is still no API connect or statement timeout.

---

## 6. Final invariant sweeps (3 / 3)

`sweep.sql` over the whole `bulk` database at the end of each stack:

| Check | Stack 1 (targeted) | Stack 2 (functional + acc 1–4 + acc r2) | Stack 3 (acc G5) |
|---|---|---|---|
| jobs by status | completed=6 | completed=123, failed=7 | completed=19, failed=1 |
| completed jobs: sum≠total, total≠items, pending>0 | 0 | 0 | 0 |
| counters ≠ item status counts (all jobs) | 0 | 0 | 0 |
| completed items without exactly 1 job history row | 0 | 0 | 0 |
| job history rows for non-completed items | 0 | 0 | 0 |
| job history rows outside the job snapshot | 0 | 0 | 0 |
| job history rows with stage ≠ job target | 0 | 0 | 0 |
| job_history rows / jobs writes | 358 / 358 | 3,082 / 3,082 | 1,500 / 1,500 |
| jobs whose job_history count ≠ writes | 0 | 0 | 0 |
| jobs whose last job_history row ≠ jobs row | 0 | 0 | 0 |
| deal status changed vs baseline | 0 | 0 | 0 |
| deals whose stage ≠ newest history row | 0 | 2,061 (all in QA workspaces, 0 in seeded ws 1–7) | 0 |
| deals without any history row | 0 | 202 (all in QA workspaces G2, G2cap) | 0 |
| deals whose stage differs from the stage baseline with no history row after it | 0 | 0 | 0 |
| job-moved history rows total | 145,950 | 630,732 | 292,576 |
| leftover QA triggers | 0 | 0 | 0 |

Stack 2's 2,061 and 202 come from the round-1/2 harnesses: those QA workspaces insert deals and reset stages with direct SQL (`acc1/g2.py:43`, `acc2/r2_reg.py:25,46,48,50,59,172`, `acc2/r2_fail.py:35`; workspaces `G2, R2-B, R2-H, R2-cap, R2-ct`). The same artifact was noted in reports 01/02. Failed jobs, all intentional: stack 2 ids 30, 31, 34, 38, 217 (`too_many_matches: more than 50000`), 90 (`… more than 100`), 278 (`attempts_exceeded: 5`, poison). Stack 3 id 9 (`too_many_matches`, F-07a).

---

## 7. Contract documents vs code (0 / 4)

Each item is a documentation drift. The code behaves correctly, as shown above. README/BENCHMARKS are excluded as instructed. LLD is the API/worker contract, so these are listed.

| ID | Where | Code | Document | Result |
|---|---|---|---|---|
| D1 | LLD 3.5 | `migrations/002_speed_indexes.sql` adds 4 indexes, and its header cites "LLD 3.5" | "No speed indexes yet." | FAIL (low, docs) |
| D2 | LLD 5.3 step 6 | `UPDATE job_items SET status = CASE WHEN id = ANY($2) …, remark = ($3)[array_position($2, id)] WHERE id = ANY($1) AND status NOT IN ('completed','skipped')`, with `enable_seqscan` off around it | Still shows the `FROM unnest(…) … AND ji.status = 'pending'` statement. Same rows under the status CHECK, but the text differs | FAIL (low, docs) |
| D3 | LLD 5.1 step 6, 5.4; DESIGN.md:34 | `batch.ts`: every committed batch sets `attempts = 0` ("A committed batch is progress") | "reset at every clean end" / "counts only claims in a row that ended badly". This is why F-03 now completes | FAIL (low, docs) |
| D4 | LLD 6 (= R2-D3, still open) | `job-health.ts`: base row and `min(10 s, RATE_WINDOW_SEC)` guard | "newest `job_history` row that is at least `RATE_WINDOW_SEC` old … If no row is that old yet, the `in_progress` row is used" | FAIL (low, docs) |

---

## 8. Harness notes (what changed in reused scripts, and why)

- All scripts: project `bsmacc`/`bsmacc2`/`bsmqa`/`bsmqa2` → `bsmfinalqa`; paths → `qa-final/`. `acc1/qa.py` `mkws` now also adds new workspaces to `qa_status_snap`, as `acc2/qa.py` already did.
- The seed is random per run, so literal counts from earlier stacks no longer hold.
  - `g5.py`: totals 14935 / 39907 / 10045 / 24953 / 49636 are now SQL counts at submit. F-06's `{stage_id: Discovery}` (50,079 here, over the cap) became `Discovery AND value <= <50k-th value>` (49,600 items).
  - `large_l1.mjs` (L1): `value_max` taken from this seed (11501.25).
  - `multi2/3.mjs` (M01/M02): A = Contacted `value <= 160926.53` (34,000); B = On Hold → Verbal Commit; C = Small 2 `status won` → 35. In `multi.mjs`'s first run, A's literal `value<=60000` matched 58,780 → correct `too_many_matches`, which tripped the script's "B must wait for A completed" assertion. `multi2.mjs` picked a B stage that had grown past the cap. Both were harness errors.
- `health2.mjs` must be run with Small 5 as the first argument (its target stage 72 belongs to Small 5). The first launch with Small 3 crashed on a 422 submit.
- `lockrel.py` was stopped after 2 of its 6 kill runs. Its 837-item job finished in run 1, and run 2 then loops forever waiting for an advisory lock. The 2 measured runs released the lock in 0.15 s / 0.14 s. F-02d is also covered by `killhealth.py` (7 kills).
- The first `rule_check` SQL was correlated per item. There is no index on `opportunity_history.opportunity_id`, so it was cancelled and rewritten set-based (window `lag`). Results come from the rewritten version.
- `paging.py` spec `["completed", 500]` was my error (max limit 200). The API correctly answered 400 (P-C2d), and the walk was redone with 200 and 19.

## Failures by severity

- High: none.
- Medium: none.
- Low (documentation, no runtime effect):
  1. **D3**: LLD 5.1/5.4 and DESIGN describe `attempts` reset only at a clean turn end, but the code resets it on every committed batch. It changes what a reviewer expects from "5 crashes": F-03 now completes.
  2. **D2**: LLD 5.3 step 6 shows the old item UPDATE statement.
  3. **D1**: LLD 3.5 says there are no speed indexes; migration 002 adds 4.
  4. **D4** (= R2-D3, open since round 2): the LLD 6 health rate rule does not match `job-health.ts`.
- Observations (unchanged from report 02, not contract failures): DB down → `500` (503 would be clearer); a hung DB makes API calls wait (10.17 s here, no timeouts); a second worker container idles while jobs ≤ the first container's slots.

Teardown after this report: `docker compose -p bsmfinalqa down -v`.
