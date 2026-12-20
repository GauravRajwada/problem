# 02 — Accuracy QA (independent)

Tester: QA agent, fresh context. Did not read anything else in `reports/`.
Contract used: `problem.pdf`, `LLD.md`, `DESIGN.md`, `README.md` (README/BENCHMARKS doc gaps ignored as instructed).
Scripts (not in the repo): `/Users/gaurav/.claude/jobs/5ea64245/tmp/qa-acc/` (`qa.py` harness, `g1.py` … `g5.py`, `killhealth.py`, `f09b.py`; raw output in `*.out`).

## Environment

| Item | Value |
|---|---|
| Commit | `33ec0b2` |
| Host | Apple M3 Pro, 11 cores, 18 GB RAM (`sysctl`) |
| Docker | Docker Desktop, server 29.10.2, VM 11 CPUs / 7.7 GiB |
| Stack | `docker compose -p bsmacc up -d --build` (Postgres 16-alpine, node 24-alpine) |
| Bundled tests | `ℹ tests 18 / pass 18 / fail 0` (from `docker compose -p bsmacc logs test`) |
| Data | small seed (Main 20,000 + 5 small) then `seed --size large` (Large 500,000) + per-scenario workspaces inserted by SQL (12 stages each) |
| Default settings | BATCH_SIZE 500, SLICE_BATCHES 20, WORKER_SLOTS 4, BULK_ROWS_PER_SEC 2000, MAX_JOB_ITEMS 50000, MAX_ATTEMPTS 5. Overrides per scenario are stated in the row. |

### How invariants were checked

Before any job, an audit trigger was added to the DB (not the repo) so "one `job_history` row per `jobs` write" is measurable:

```sql
CREATE TABLE qa_job_writes (id bigserial primary key, job_id bigint, op text, status text, at timestamptz default clock_timestamp());
CREATE TRIGGER qa_job_write AFTER INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION qa_job_write();
CREATE TABLE qa_status_snap AS SELECT id, status FROM opportunities;   -- deal status baseline
```

For every job, `qa.py:inv()` runs one SQL query and flags a problem if any of these fail:
completed + skipped = total_items = count(job_items) (when completed); 0 pending (when completed);
counters = item status counts; exactly 1 `opportunity_history` row per completed item and 0 for skipped;
history rows count = completed items; completed item's deal is in the target (unless a person moved it later);
no history row for a deal outside the job's items; history row status = deal status and stage = target;
no item from another workspace; `count(job_history) = count(qa_job_writes)`; last `job_history` row equals the `jobs` row.
Every row below that ran a job printed `problems=[]` unless stated.

Final sweep over all jobs in the DB: see "Global sweep" at the end.

---

## Group 1 — Happy paths (16 / 16 PASS)

Workspace G1: 600 deals spread over 12 stages, 4 statuses, 6 owners, values 0–22,200, created hourly from 2026-01-01 with `.123456` µs. Expected set = same filter run as SQL right before submit; actual = job's `job_items`.

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| G1-01 | filter stage_id only | completed, set = SQL | total 50, completed 50, set_equal True, health done | PASS |
| G1-02 | created_by only | same | 100/100 | PASS |
| G1-03 | status only (lost) | same | 100/100 | PASS |
| G1-04 | value_min only ("90000", no deal that big) | completed, 0 | total 0 | PASS |
| G1-05 | value_max only ("5000.50") | same | 135/135 | PASS |
| G1-06 | created_from only | same | 133/133 | PASS |
| G1-07 | created_to only | same | 95/95 | PASS |
| G1-08 | all 7 fields AND | same | 0 (= SQL 0) | PASS |
| G1-09 | status + created_by | same | 50/50 | PASS |
| G1-10 | target = first stage (sort 1) | same | 150/150 | PASS |
| G1-11 | target = last stage (sort 12) | same | 176/176 | PASS |
| G1-12 | 0 matches | completed, total 0, health done | completed total=0 | PASS |
| G1-13 | exactly 1 match (value_min = value_max = 37.01) | total 1 | total 1, completed 1 | PASS |
| G1-14 | GET /jobs lists all 13 jobs | 13 | 13, has_next False | PASS |
| G1-15 | items?status=completed / pending on a completed job | list / empty | 50 / 0 | PASS |
| G1-16 | Part 1: create → move → history | 201 (first stage, "10.00"), 200, 2 history rows | as expected | PASS |

Value-range matches were confirmed with real matches in G2-01..03.

## Group 2 — Boundary values (62 / 63 PASS, 1 FAIL)

Workspace G2 with hand-placed deals: values 999.99 / 1000.00 / 1000.01 / 5000.00 / 5000.01 / 999999999999.99; created_at `10:00:00.122999Z`, `.123Z` (exact), `.123456Z`, `.124Z`. Deals were moved back after each job.

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| G2-01 | value_min = value_max = "1000" | [v1000] | [v1000] | PASS |
| G2-02 | [1000.00, 5000.00] inclusive both ends | v1000, v1000.01, v5000 | same | PASS |
| G2-03 | value_min "999999999999.99" (max of numeric(14,2)) | [big] | [big] | PASS |
| G2-04 | created_from = created_to = `.123Z`, deal stored `.123000` | [t_exact] | [t_exact] | PASS |
| G2-05 | [`.123Z`, `.124Z`] | t_exact, t_micro, t_after | same | PASS |
| G2-06 | same instant as `15:30:00.123+05:30` | [t_exact] | [t_exact] | PASS |
| **G2-07** | created_from = created_to = the deal's `created_at` exactly as the API returns it (`2026-03-01T10:00:00.123Z`; DB holds `.123456`) | deal included (range is inclusive) | **t_micro not selected** (only t_exact) | **FAIL** |
| G2-08 | same key: `"1000"`+`+05:30` vs `"1000.00"`+`Z` vs `"1000.0"`+no seconds; then `"1000.01"` | 202, 200 same, 200 same, 422 | 202, 200 same, 200 same, 422 IDEMPOTENCY_KEY_REUSED | PASS |
| G2-09..14 | value "1000.001", "-1", "1e3", JSON number 1000, "1000000000000" (13 digits), "99999999999999999999.99" | 400 | 400 VALIDATION_FAILED each | PASS ×6 |
| G2-15 | value_max "999999999999.99" | 202 | 202 | PASS |
| G2-16 | value_min "0" | 202 | 202 | PASS |
| G2-17..21 | "1000.", ".5", " 1000", min > max, "NaN" | 400 | 400 each | PASS ×5 |
| G2-22 | created_from > created_to | 400 | 400 | PASS |
| G2-23 | created_from = created_to | 202 | 202 | PASS |
| G2-24..28 | no offset, date only, Feb 30, µs precision, +15:00 | 400 | 400 each | PASS ×5 |
| G2-29 | +14:00 | 202 | 202 | PASS |
| G2-30, 31, 33 | `24:00:00Z`, epoch number, year 0999 | 400 | 400 | PASS ×3 |
| G2-32 | 2028-02-29 | 202 | 202 | PASS |
| G2-P01..P14 | `/opportunities` limit 0 / 1 / 200 / 201, page_no 0 / 1 / 45035996273704 / 45035996273705 / 20 digits, limit -1 / abc / 1.5 / empty / repeated | 400 / 200 / 200 / 400 / 400 / 200 / 200 (empty) / 400 / 400 / 400 ×5 | identical | PASS ×14 |
| G2-P15..P19 | 201 deals in a stage: page 1 (200, has_next T), page 2 (1, has_next F, has_previous T), page 3 empty; ids ascending, no duplicate | as stated | as stated | PASS ×5 |
| G2-P20..P24 | `/jobs?limit=201` 400; `/jobs` order = `id DESC` (13 jobs, equal to SQL); items limit 0 → 400, status=failed → 400, huge page → 200 empty | as stated | as stated | PASS ×5 |
| G2-C01 | MAX_JOB_ITEMS=100, exactly 100 matches, BATCH_SIZE 50 (exact multiple) | completed 100 | completed 100, moved 100, job_hist 11 = writes 11 | PASS |
| G2-C02 | cap + 1 (101) | failed `too_many_matches: more than 100`, 0 items, 0 moved | exactly that, health failed | PASS |
| G2-C03 | 49 matches (< 1 batch) | completed 49 | completed 49 | PASS |
| G2-C04 | 51 matches (batch + 1) | completed 51 | completed 51 | PASS |
| G2-C05 | narrowed resubmit after too_many_matches | 202, 100 | 202, completed 100 | PASS |
| G2-C06 | exactly cap again with SLICE_BATCHES=1 (job hops turns) | completed 100 | completed 100 | PASS |

Cap rows ran with: `docker compose -p bsmacc run -d --rm --name bsmacc-wcap -e MAX_JOB_ITEMS=100 -e BATCH_SIZE=50 -e SLICE_BATCHES=1 worker` (default worker stopped).

### FAIL G2-07 — `created_to` boundary drops deals with sub-millisecond `created_at`

Deals store `created_at` with microseconds (`now()` for API-created deals; the seed also produces µs). The API prints times as JS `Date` (ms), and the filter accepts at most ms. So `created_to` set to the value the API shows for a deal **excludes that deal**, although the contract says ranges are inclusive at both ends. (`created_from` is not affected: `.123 ≤ .123456`.)

Reproduce:

```sql
-- in workspace W, stage S2:
INSERT INTO opportunities (workspace_id, stage_id, name, value, status, created_by, updated_by, created_at)
VALUES (W, S2, 't_micro', 1, 'open', 2, 2, '2026-03-01T10:00:00.123456Z');
```

```bash
curl -s "localhost:3000/opportunities?stage_id=S2" -H 'X-Workspace-Id: <W ref>'   # shows "created_at":"2026-03-01T10:00:00.123Z"
curl -s -X POST localhost:3000/jobs -H 'X-Workspace-Id: <W ref>' -H 'X-User-Id: 7' -H "Idempotency-Key: $(uuidgen)" \
  -H 'Content-Type: application/json' \
  -d '{"filter":{"created_from":"2026-03-01T10:00:00.123Z","created_to":"2026-03-01T10:00:00.123Z"},"target_stage_id":S6}'
```

Raw: `completed total=1 selected=['t_exact']` — `t_micro` (whose shown `created_at` equals both bounds) is not selected. Fix options: truncate `created_at` to ms on write, or compare `date_trunc('milliseconds', created_at) <= $to`, or document that `created_to` is exclusive of the sub-ms part.

## Group 3 — Invalid input (84 / 85 PASS, 1 FAIL)

Workspace G3 (stage sort 12 set inactive) and a second workspace G3other.

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| G3-01 / 02 | no / empty `X-Workspace-Id` | 400 MISSING_WORKSPACE_HEADER | same | PASS |
| G3-03 / 04 / 05 | ws header not UUID / unknown UUID / `' OR 1=1 --` | 404 WORKSPACE_NOT_FOUND | same | PASS |
| G3-06 | ws header uppercase | 200 | 200 | PASS |
| G3-07 | no `X-User-Id` | 400 MISSING_USER_HEADER | same | PASS |
| G3-08..11 | user "abc", "0", "-5", 20 digits | 400 VALIDATION_FAILED | same | PASS ×4 |
| G3-12 | no Idempotency-Key | 400 MISSING_IDEMPOTENCY_KEY | same | PASS |
| G3-13 / 14 | key not UUID / SQL-injection text | 400 VALIDATION_FAILED | same | PASS |
| G3-15..19 | malformed JSON, empty body, array, `null`, string | 400 | 400 each | PASS ×5 |
| G3-20..23 | filter missing / `{}` / null / array | 400 | 400 | PASS ×4 |
| G3-24 / 25 / 26 | unknown filter field, unknown top-level field, `__proto__` key | 400 | 400 | PASS ×3 |
| G3-27 / 28 | target missing / target as string | 400 | 400 | PASS |
| G3-29..33 | filter.stage_id "3", 1.5, 0, -1, null | 400 | 400 | PASS ×5 |
| G3-34..37 | created_by "3"; status "OPEN"; status SQLi; status `true` | 400 | 400 | PASS ×4 |
| G3-38 | filter.stage_id == target | 400 | 400 VALIDATION_FAILED | PASS |
| G3-39 | inactive target | 422 STAGE_INACTIVE | same | PASS |
| G3-40 / 41 / 42 | target from other ws / filter stage from other ws / target 999999 | 422 STAGE_NOT_IN_WORKSPACE | same | PASS ×3 |
| G3-43 / 44 / 45 | target 9223372036854775808, stage 1e20, created_by 9007199254740993 | 400 | 400 | PASS ×3 |
| G3-46 | created_by 9007199254740991 | 202 | 202 | PASS |
| G3-47 | filter.stage_id = inactive stage | 202 (deals can sit there) | 202 | PASS |
| G3-48 | `Content-Type: text/plain` with JSON text | 400 | 400 "body must be a JSON object" (rechecked in `g3b.py`; first run had a harness header bug) | PASS |
| G3-49 | 2 MB body | 4xx, not 500 | 413 VALIDATION_FAILED | PASS |
| G3-50 / 51 | name 201 / 200 chars | 400 / 201 | same | PASS |
| G3-52 / 52b | name `x'); DROP TABLE opportunities; --` | 201, stored literally | same | PASS |
| **G3-53** | name containing `\u0000` | 400 | **500 INTERNAL_ERROR** | **FAIL** |
| G3-54..59 | name blank, value number, "-1", missing, unknown field, no user | 400 (codes per contract) | same | PASS ×6 |
| G3-60 | name 100 emoji | 201 | 201 | PASS |
| G3-61..64 | PUT other ws deal / id > bigint / "abc" / `1 OR 1=1` | 404 NOT_FOUND | same | PASS ×4 |
| G3-65 / 66 / 70 | PUT to other ws stage / inactive / unknown stage | 422 | 422 with right code | PASS ×3 |
| G3-67 / 68 / 69 | PUT stage_id missing / string / > bigint | 400 | 400 | PASS ×3 |
| G3-71 / 71b | PUT to current stage | 200, no history row | 200, history 1 → 1 (rechecked in `g3b.py`; first run raced a job I had started) | PASS |
| G3-72 / 73 / 74 | list without stage_id; other ws stage; stage_id SQLi | 400 / 404 / 400 | same | PASS ×3 |
| G3-75..80 | job / items of other ws, non-UUID, unknown UUID, SQLi ref, unknown route | 404 NOT_FOUND | same | PASS ×6 |
| G3-81 | same key in two workspaces | 202 + 202, different jobs | same | PASS |
| G3-82 | key uppercase replay | 200 | 200 | PASS |
| G3-83 | /health after all of the above | 200 | 200 | PASS |

### FAIL G3-53 — NUL byte in a deal name returns 500

```bash
curl -s -X POST localhost:3000/opportunities -H 'X-Workspace-Id: <ref>' -H 'X-User-Id: 7' \
  -H 'Content-Type: application/json' -d '{"name":"a\u0000b","value":"1"}'
# {"error":{"code":"INTERNAL_ERROR","message":"internal error"}}   HTTP 500
```

API log: `error: invalid byte sequence for encoding "UTF8": 0x00 … at opportunities.service.js:38`. The name check in `opportunities.controller.ts` only checks length. Reject `\u0000` (400) or map PG `22021` to 400. Part 1 only; job filters have no free text.

## Group 4 — Concurrent requests (18 / 18 PASS)

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| G4-01 | same key ×20 in parallel (worker stopped) | 1×202, 19×200, 1 ref, 1 row | `{202: 1, 200: 19}`, refs 1, jobs 1 | PASS |
| G4-02 | different keys, same filter+target ×20 (worker stopped) | same | `{202: 1, 200: 19}`, refs 1, jobs 1 | PASS |
| G4-03 | same key, 20 different bodies | 1×202, 19×422 | `{202: 1, 422: 19}` all IDEMPOTENCY_KEY_REUSED, 1 job | PASS |
| G4-04 | same key, 10× body A + 10× body B | 1×202, 9×200, 10×422 | `{202: 1, 200: 9, 422: 10}` | PASS |
| G4-05 | different keys same filter ×20, worker running | no 5xx, invariants | `{202: 1, 200: 19}`, 1 job, completed, problems [] | PASS |
| G4-06 | 10 parallel PUTs of one deal to 10 different stages | all 200, +10 history, final = last history | 200 ×10, +10 rows, 10 distinct stages, final `['153','107']` = last history | PASS |
| G4-07 | 10 parallel PUTs of one deal to the same stage | +1 history | 200 ×10, +1 row | PASS |
| G4-08 | job of 3,000 deals at 200 rows/s, BATCH 50; person moves 5 un-processed deals into target | skipped `already_in_target`, stay in target | 5 × (skipped, already_in_target, 162) | PASS |
| G4-09 | person moves 5 to another stage | skipped `stage_changed: expected 157, found 160`, stays 160 | exactly that ×5 | PASS |
| G4-10 | person moves 5 A → B → A | completed, moved (documented gap) | 5 × (completed, 162) | PASS |
| G4-11 | person moves 5 after their batch | item completed, deal stays at person's stage | 5 × (completed, 160) | PASS |
| G4-12 | 5 deals moved into from-stage after selection | not items, stay | items 0, all in 157 | PASS |
| G4-13 | deal created after submit | not selected | items 0, stage 157 | PASS |
| G4-14 | 200 random PUTs racing batches (8 parallel) + rule check of all 3,000 items against each deal's history | each item matches LLD 5.3 step 4; no 5xx | PUT `{200: 200}`; racers: 51 completed, 108 stage_changed, 41 already_in_target; rule violations 0; problems [] | PASS |
| G4-15 | counters after collisions | completed + skipped = 3000 | 2841 + 159 = 3000; job_hist 71 = writes 71 | PASS |
| G4-16 | 3 jobs in one workspace J1, J2, J3 (rate 200) | ≤ 1 in_progress; J2/J3 `queued`; FIFO; Jn starts after Jn-1 completes | max in_progress 1; queued seen; starts 12:42:47.54 / :49.81 / :52.10, ends :49.80 / :52.09 / :54.38 | PASS |
| G4-17 | 6 jobs in 6 workspaces at once (2,000 each, 4 slots) | several run concurrently, all correct | max concurrent in_progress 6; all completed in 15.4 s; problems [] | PASS |
| G4-18 | WORKER_SLOTS=2: 4 queued jobs in ws A + 1 job in ws B | B not blocked by A's queue | B done at first poll; A's 4 all completed | PASS |

G4-14 rule check: for each item, final stage = last history row; a completed item has exactly one job history row and the row before it is in `from_stage_id`; a skipped item has no job row and its remark matches a manual history row (`g4.py`, lines after "racing moves").

Other workspace interactive GETs during G4-16: 22 requests, max 9 ms.

## Group 5 — Failure and retry (19 / 22 PASS, 3 FAIL)

Large workspace (500,000 deals). Kill = `docker kill -s KILL <worker container>`; restart = new `docker compose -p bsmacc run -d --rm --name bsmacc-w1 worker`.

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| F-01a | SIGKILL during selection (selection held on `LOCK TABLE job_items IN EXCLUSIVE MODE` from psql, confirmed waiting in `pg_stat_activity`) | job `created`, attempts 1, 0 items, 0 moves | API showed created/queued; after kill `['created','1',-1,0,0,0,0]` | PASS |
| F-01b | restart worker | completes 14,935 | completed 14935/14935, attempts 0, job_hist 38 = writes 38 | PASS |
| F-02 @20/40/60% | 3 SIGKILLs during batches (Demo Scheduled, 39,907) | in_progress; counters = non-pending = history rows | 8000/8000/8000, 17500/…, 24000/… all equal | PASS ×3 |
| F-02 | then finish | completed 39,907, attempts 0 | completed 39907, attempts 0, job_hist 90 = writes 90, wall 63.1 s incl. pauses | PASS |
| F-02d | health right after SIGKILL | `waiting_for_worker` | `progressing` for up to 1.73 s after the container was gone, then `waiting_for_worker` (lock is released when Postgres notices the dead backend; 2 of 5 kills in `killhealth.py`, 0.15 s in 3 of 3 in `lockrel.py`) | PASS (observation) |
| **F-02c** | 5 SIGKILLs, each after progress (10/20/30/40/50 %), then restart | job resumes and finishes (brief: "finishes correctly when work resumes") | **job `failed`, `attempts_exceeded: 5` at 21,000 / 41,845** although every crashed turn committed 2,500–6,000 rows | **FAIL** (design; matches LLD 5.1) |
| F-03 | 5 SIGKILLs with little progress, 6th claim (rate 200, BATCH 50) | failed `attempts_exceeded: 5`, work kept, rest pending | failed, 1500 done, pending listed, problems [] | PASS |
| F-03b | resubmit with new key | selects only the rest | 202, total 8545 = 10045 − 1500, completed, 0 left in On Hold | PASS |
| F-04a | SIGTERM (`docker stop`) mid-job | exit 0, `worker_stopped`, attempts 0, counters = items, health waiting_for_worker | exit 0, stop took 0.1 s, `['in_progress','0',24953,10000,0,10000,10000]`, waiting_for_worker | PASS |
| F-04b | restart | completed 24,953 | completed, job_hist 61 = writes 61 | PASS |
| **F-06a** | `docker compose -p bsmacc restart db` at ~30 % of a 49,636 job | worker reconnects; job completes | **worker process exits (unhandled `'error'` event), stays down**; job stuck in_progress at 15000 | **FAIL** |
| **F-06b** | same: API | API stays up, /health 200 after DB is back | **API exits code 1, `restarts=0`**; 40 / 40 `/health` probes refused over 20 s | **FAIL** |
| F-06c | after manual `docker compose -p bsmacc up -d api worker` | job ends correct | completed 49636 in 5.8 s, job_hist 113 = writes 113, problems [] | PASS |
| F-05 | replay exact POST after completion (same key) | 200, original ref, status completed | 200, same ref, completed, 1 job with key | PASS |
| F-05b | same filter, new key, after completion | 202, total 0 | 202, completed, total 0 | PASS |
| F-07a | default cap: New Lead (109,691 matches) | failed `too_many_matches: more than 50000`, 0 items, 0 moves | exactly that | PASS |
| F-07b | narrowed resubmit (created_from) | ≤ 50,000, completes | total 45001: 45000 completed + 1 skipped (the deal I toggled in F-07c) | PASS |
| F-07c | PUT on an in-filter deal while the selection INSERT runs | not blocked | 11 PUTs during active selection, max 8 ms | PASS |
| F-08 | `SLICE_BATCHES=2 BATCH_SIZE=200 BULK_ROWS_PER_SEC=3000 docker compose -p bsmacc up -d --scale worker=2 worker`, 7 jobs in 7 workspaces (1,375 … 35,242 items) | all complete, no double move | all completed in 14.1 s; duplicate `(job_id, opportunity_id)` history 0; problems [] for all 7; job 174 claimed by both workers (4 + 6 claims) | PASS |
| F-09 | health over time, API with `STUCK_AFTER_SEC=10`, worker at 50 rows/s, then `docker pause`, unpause, SIGKILL, fast worker | queued, slow, stuck, waiting_for_worker, done | queued 0–0.9 s → progressing 1.6–11.0 s → slow 11.7–31.9 s → stuck 32.6–39.8 s → slow → waiting_for_worker 43.3–45.5 s → done; problems [] | PASS |

(First F-09 attempt used a stage that F-08 had nearly emptied, 258 deals, so it finished before any state could show; rerun on a fresh 3,000-deal workspace in `f09b.py` is the row above.)

### FAIL F-06a / F-06b — API and worker crash when the database restarts, and stay down

Reproduce (default stack, a job running):

```bash
docker compose -p bsmacc restart db
sleep 15
docker inspect -f '{{.State.Status}} exit={{.State.ExitCode}} restarts={{.RestartCount}}' bsmacc-api-1
# exited exit=1 restarts=0
curl -s localhost:3000/health     # connection refused
```

Both API and worker log the same crash:

```
node:events:505
    throw er; // Unhandled 'error' event
error: terminating connection due to administrator command
  … severity: 'FATAL', code: '57P01', routine: 'ProcessInterrupts'
```

Worker log right before the crash (job 167): `slice_end … completed 10000`, `claim … attempts 1`, `progress … batches 10, completed 5000`; then the process dies. Job 167 stayed `in_progress` at 15,000 / 49,636 (later 31,000 in the repro) until I restarted both containers by hand.

Causes seen in the code: the API pool (`src/common/db.service.ts` → `createPool`) has no `pool.on('error')` listener, so an idle pooled client's `57P01` is thrown as an unhandled `'error'` event. The worker has `pool.on('error')`, but a client that a slot has checked out (held across batches and token-bucket waits) emits `'error'` on the client itself, with no listener. Also, `docker-compose.yml` gives `api` and `worker` no `restart:` policy, so nothing brings them back. The data stays correct (F-06c), but the brief's "finishes correctly when work resumes" needs a person to restart both processes. A DB failover or restart takes the whole service down.

### FAIL F-02c — a job that is making progress is failed after 5 crashes

`jobs.attempts` is reset only on a clean turn end (slice of 20 batches, SIGTERM, completion). At the defaults a slice is 10,000 rows (about 5 s), so crashes less than one slice apart add up even when each turn committed thousands of rows.

```bash
# job: {"stage_id": <Contacted>, "value_min": "15811"} -> Closed Won, 41,845 items, default worker
# kill at 10 %, 20 %, 30 %, 40 %, 50 % (python3 killhealth.py), restarting between kills
```

Raw (`job_history`, tail): `['in_progress','5','21000', …12:51:49.21]`, `['in_progress','6','21000', …12:51:52.72]`, `['failed','6','21000', …12:51:52.72]`; job: `failed attempts_exceeded: 5 41845 21000`. Invariants hold (problems []). The user must resubmit, which works (F-03b). This matches LLD 5.1 step 4 / 6, so it is a design gap, not a code bug. Resetting `attempts` when a turn commits at least one batch would keep the poison-job guard and stop this.

---

## Global sweep (all jobs in the DB at the end)

Set-based SQL over the whole `bulk` database after all scenarios (query in the session log; same checks as `inv()`):

```
jobs by status: failed=4, completed=74
jobs breaking a counter/history invariant: 0
job history rows for non-completed items: 0
job history rows outside the job snapshot: 0
total job_history rows / jobs writes: 2215 / 2215
deal status changed vs baseline: 0
deals whose stage != last history row: 10
job-moved history rows total: 293107
```

All 10 "stage ≠ last history row" deals are in workspace G2 (`8|G2|10`). My G2 harness moved those deals back between runs with a direct `UPDATE` (no history row). That is a test artifact, not a product defect. The 4 failed jobs are G2-C02 (too_many_matches), F-07a (too_many_matches), F-03 and F-02c (attempts_exceeded). All are expected failures, and their work done so far is consistent.

## Failures by severity

1. **High — F-06a/F-06b: API and worker processes crash on a database restart (`57P01`, unhandled `'error'` event), and compose has no restart policy.** The service is down until someone restarts it by hand. Data stays correct after a manual restart (F-06c).
2. **Medium — F-02c: a job that keeps making progress is failed with `attempts_exceeded` after 5 crashes less than one slice apart** (21,000 / 41,845 done). As designed in LLD 5.1, but it goes against the brief's resumability; the user must resubmit.
3. **Low — G2-07: `created_to` is not inclusive for deals with sub-millisecond `created_at`.** The API shows ms-truncated times, so `created_to = <shown created_at>` leaves that deal out.
4. **Low — G3-53: `POST /opportunities` with a NUL byte in `name` returns 500** instead of 400 (Part 1 only).

Observation (not counted as a failure): F-02d — for up to ~1.7 s after a SIGKILL, `health` can still say `progressing`, until Postgres drops the dead backend and its advisory lock.

## Totals

| Group | Rows | PASS | FAIL |
|---|---|---|---|
| 1 Happy paths | 16 | 16 | 0 |
| 2 Boundaries | 63 | 62 | 1 |
| 3 Invalid input | 85 | 84 | 1 |
| 4 Concurrency | 18 | 18 | 0 |
| 5 Failure and retry | 22 | 19 | 3 |
| **All** | **204** | **199** | **5** (4 distinct defects) |

---

# Round 2 (re-test after fixes)

Tester: QA agent, fresh context. Read `problem.pdf`, `LLD.md`, `DESIGN.md`, the code, and Round 1 above; no other report.
Scripts and raw output: `/Users/gaurav/.claude/jobs/5ea64245/tmp/qa-acc2/` (`qa.py` = Round 1 harness with project `bsmacc2`, snapshot of new deals, kill/start helpers; `r2_fail.py`, `r2_outage.py`, `r2_pause.py`, `r2_reg.py`, `r2_C6b.py`; `*.out`, `suite-1..5.out`).

## Environment

| Item | Value |
|---|---|
| Commit | `d11e3e1` (fixes `30b432b`, `a26aec0`, `7afef48`, `d740e82`) |
| Stack | `docker compose -p bsmacc2 up -d --build` → exit 0; Docker server 29.10.2 |
| Bundled test container | `bsmacc2-test-1` exit 0: `tests 21 / pass 21 / fail 0`, duration_ms 18802.5 |
| Data | small seed (37,500 deals) + per-scenario workspaces made by SQL (12 stages each, 50 … 50,001 deals) |
| Settings | defaults (BATCH_SIZE 500, SLICE_BATCHES 20, WORKER_SLOTS 4, BULK_ROWS_PER_SEC 2000, MAX_JOB_ITEMS 50000, MAX_ATTEMPTS 5) unless the row says otherwise |
| Audit | same `qa_job_writes` trigger and `qa_status_snap` baseline as Round 1; every new workspace's deals added to the baseline at creation |

## A. Round 1 failures, re-run with the original reproduction

| ID | R1 ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|---|
| R2-F5a | F-06a | `docker compose -p bsmacc2 restart db` at 30 % (12,000 / 40,000) of a running job, no manual action | job completes, invariants hold | completed 40000/40000, skipped 0, pending 0, opp_hist 40000, job_hist 92 = writes 92, attempts 0, problems [] | PASS |
| R2-F5b | F-06b | API and worker across the same restart | both stay up, /health back to 200 | api and worker `running restarts=0`, same `StartedAt` before and after; /health 503 once at t+0.0 s, 200 from t+0.5 s to t+20 s (40 samples, 2–20 ms each); GET /stages 200 | PASS |
| R2-F4 | F-02c | 7 SIGKILLs of the worker (`docker kill -s KILL`), each after committed progress, new worker after each | job completes | kills at 2,000 / 5,000 / 8,000 / 11,500 / 14,500 / 18,000 / 21,000 of 40,000; `attempts` read 0 after every kill, max `attempts` in job_history 1; final completed 40000, job_hist 94 = writes 94, problems [] | PASS |
| R2-F1a | G2-07 | created_from = created_to = `10:00:00.123Z`; deals at .122999 / .123 / .123456 / .123999 / .124 | t_exact, t_micro, t_edge | `['t_edge','t_exact','t_micro']`, total 3, problems [] | PASS |
| R2-F1b | G2-07 | created_to `.123Z` only | .122999, .123, .123456, .123999 | 4 selected, as expected | PASS |
| R2-F1c | — | created_from `.124Z` | t_after | `['t_after']` | PASS |
| R2-F1d | — | created_to `.122Z` (API shows t_before .122999 as `.122Z`) | t_before | `['t_before']` | PASS |
| R2-F1f | — | created_to `.121Z` | none | total 0 | PASS |
| R2-F1e | — | from = to = same instant written `15:30:00.123+05:30` | 3 deals as F1a | same 3 | PASS |
| R2-F2a/b/c | G3-53 | POST /opportunities name `"a\u0000b"`, `"\u0000"`, `"ok\u0000"` | 400 | 400 VALIDATION_FAILED ×3, no row stored (deal count 0 → 1, the 1 is F2d) | PASS |
| R2-F2d | — | name with `\u0001` (allowed) | 201 | 201 | PASS |
| R2-F2e..h | — | NUL inside job filter status / value_min / created_from / a key | 400 | 400 VALIDATION_FAILED ×4 | PASS |
| R2-F3 | F-03 (kept) | batch never commits: `BEFORE UPDATE` trigger on `opportunities` that RAISEs for that workspace only (dropped afterwards, `pg_trigger` count 0) | failed `attempts_exceeded: 5`, 0 moved | failed `attempts_exceeded: 5` after 17.5 s; job_history attempts `0,1,1,0(selection),1,2,3,4,5,6,failed 6`; completed 0, pending 300, opp_hist 0, problems [] | PASS |

The poison guard still works: a committed selection resets `attempts` to 0 once, then 6 claims without a committed batch fail the job. Worker log: `claim … attempts 6` → `job_failed remark attempts_exceeded`, each earlier claim followed by `job_error "qa poison" code P0001`.

DB restart worker log (raw): `listener_error "terminating connection due to administrator command" retry_in_ms 1000`, `job_error slot 0 job 9 "Client has encountered a connection error and is not queryable"`, `connect_error` ×1, `pg_connection_error` ×8, then `listener_ready` and the job finishes. API log: 2 × `pg_connection_error pool bulk-api … administrator command`, no crash.

## B. API during a 10 s database outage (`docker compose -p bsmacc2 stop db`, then `start db`)

A 20,000-deal job was running (20 % done). Each call was repeated about once a second for 10 s (10 rounds).

| Call | Before | During outage (all 10 rounds) | Latency during | After `start db` |
|---|---|---|---|---|
| GET /health | 200 | 503 `INTERNAL_ERROR` | 5–19 ms | 200 (first 200 0.29 s after start) |
| GET /jobs | 200 | 500 `INTERNAL_ERROR` | 4–11 ms | 200 |
| POST /opportunities | 201 | 500 `INTERNAL_ERROR` | 5–8 ms | 201 |
| GET /jobs/:ref | 200 | 500 `INTERNAL_ERROR` | 4–7 ms | 200 |
| POST /jobs | 202 | 500 `INTERNAL_ERROR` (no job row written) | 3–8 ms | 200 (job from the "before" call still active) |

API log during outage: `Error: getaddrinfo ENOTFOUND db`. After: api and worker `running restarts=0`; the running job completed 20000/20000, job_hist 48 = writes 48, problems [].

Judgement:
- Acceptable. No hang (every call answered within 19 ms), no crash (RestartCount 0 for both), recovers by itself (200 within 0.29 s of the database coming back; the job finished with no action).
- 500 vs 503 is not a defect against the LLD. LLD 4.1 lists only 4xx codes and 4.2 lists only success and 4xx responses per endpoint; it does not define behaviour when the database is down, so a generic `500 INTERNAL_ERROR` breaks no stated rule. 503 would be the better HTTP signal ("temporary, retry"), and `/health` already uses 503. The one small inconsistency: `/health` sends 503 with code `INTERNAL_ERROR`. Retrying a 500 on `POST /jobs` with the same Idempotency-Key is safe (no row was written). Rating: improvement, not a failure.
- Extra observation (not a failure, LLD sets no timeout): with the database **paused** (`docker compose pause db`: host resolves, nothing answers) for 10 s, GET /health, GET /jobs and POST /opportunities each waited 10.1 s and then succeeded after unpause. The API pool has no `connectionTimeoutMillis` and no `statement_timeout`, so a database that hangs (rather than disappears) makes requests wait as long as it hangs.

## C. Flakiness: `docker compose -p bsmacc2 run --rm test` ×5

| Run | Exit | Result | Duration |
|---|---|---|---|
| 1 | 0 | 21 / 21 pass | 19528 ms |
| 2 | 0 | 21 / 21 pass | 18411 ms |
| 3 | 0 | 21 / 21 pass | 18292 ms |
| 4 | 0 | 21 / 21 pass | 18420 ms |
| 5 | 0 | 21 / 21 pass | 18316 ms |

Plus the `up` run: 21 / 21. 6 of 6 runs green, no random failure, so no race to classify. The 21 tests include the 3 new ones: NUL name 400, created_to covers its millisecond, SIGKILL more than MAX_ATTEMPTS times after committed batches.

## D. Regression by group

All job rows were checked with the Round 1 `inv()` query: completed + skipped = total = count(job_items), no pending when completed, counters = item counts, exactly 1 opportunity_history row per completed item and none for others, completed deals in target, no history row outside the snapshot, history status = deal status, job_history count = jobs writes, last job_history row = jobs row. `problems=[]` below means all held.

### Happy paths (5 / 5 PASS), 1 worker

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| R2-H1 | filter stage_id only (2,000 deals over 3 stages, 4 statuses) | items = SQL | 666/666, job_hist 7 = writes 7, set_equal, problems [] | PASS |
| R2-H2 | status won + created_by 3 | items = SQL | 99/99, problems [] | PASS |
| R2-H3 | stage + value ["3000","12000.50"] + created_from | items = SQL | 221/221, problems [] | PASS |
| R2-H4 | 0 matches | completed, 0 | completed total 0, job_hist 4 = writes 4 | PASS |
| R2-H5 | GET /jobs | 4 jobs | 200, 4 items | PASS |

### Boundaries (7 / 7 PASS), 1 worker

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| R2-B1 | 1,000 items = 2 × BATCH_SIZE | completed 1000 | 1000/1000, job_hist 7 = writes 7, problems [] | PASS |
| R2-B2 | 1,001 items | completed 1001 | 1001/1001, problems [] | PASS |
| R2-B3 | value_min "7770" = value_max "7770.00" | 1 deal | total 1, completed 1 | PASS |
| R2-B4 | 50,001 matches (cap + 1) | failed `too_many_matches: more than 50000`, 0 items, 0 moves | exactly that | PASS |
| R2-B5 | exactly 50,000 matches | completed 50000 | 50000/50000, job_hist 115 = writes 115, set_equal, problems [] | PASS |
| R2-B6 | list limit 0 / 1 / 200 / 201 | 400 / 200 / 200 / 400 | `[400, 200, 200, 400]` | PASS |
| R2-B7 | 50,000 deals, limit 200: page 250, page 251 | 200 items has_next false; empty | 200, has_next False; 0 | PASS |

### Invalid input (14 / 14 PASS)

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| R2-I1 | POST /jobs without X-Workspace-Id | 400 MISSING_WORKSPACE_HEADER | same | PASS |
| R2-I2 | no Idempotency-Key | 400 MISSING_IDEMPOTENCY_KEY | same | PASS |
| R2-I3 | inactive target | 422 STAGE_INACTIVE | same | PASS |
| R2-I4 | target from another workspace | 422 STAGE_NOT_IN_WORKSPACE | same | PASS |
| R2-I5 | filter.stage_id = target | 400 VALIDATION_FAILED | same | PASS |
| R2-I6 | value_min "1000.001" | 400 | 400 VALIDATION_FAILED | PASS |
| R2-I7 | created_from without offset | 400 | 400 VALIDATION_FAILED | PASS |
| R2-I8 | unknown filter field | 400 | 400 VALIDATION_FAILED | PASS |
| R2-I9 | malformed JSON | 400 | 400 VALIDATION_FAILED | PASS |
| R2-I10 | X-User-Id "abc" | 400 | 400 VALIDATION_FAILED | PASS |
| R2-I11 | PUT stage of another workspace's deal | 404 NOT_FOUND | same | PASS |
| R2-I12 | name 201 chars | 400 | 400 VALIDATION_FAILED | PASS |
| R2-I13 | GET another workspace's job / items | 404 / 404 | 404 / 404 | PASS |
| R2-I14 | rejected POSTs write no job | 0 jobs | 0 | PASS |

### Concurrency (6 / 6 PASS), 2 worker containers (`--scale worker=2`)

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| R2-C1 | same key ×20 in parallel (workers stopped) | 1×202, 19×200, 1 ref | `{202: 1, 200: 19}`, refs 1 | PASS |
| R2-C2 | different keys, same filter ×20 | 1×202, 19×200, 1 ref | `{202: 1, 200: 19}`, refs 1 | PASS |
| R2-C3 | those 2 queued jobs in one workspace, then 2 workers started | both completed, FIFO | 2000/2000 and 1001/1001, problems [] | PASS |
| R2-C4 | BULK_ROWS_PER_SEC 300, BATCH 50, 2 workers; person moves 5 pending deals to another stage and 5 into the target | 5 `stage_changed`, 5 `already_in_target`, person's stage kept | PUT `{200: 10}`; exactly 5 + 5 with stage kept; 2990 + 10 = 3000, job_hist 71 = writes 71, problems [] | PASS |
| R2-C5 | 4 workspaces (8,000 / 5,000 / 3,000 / 12,000) at once, SLICE_BATCHES 2, BATCH 200, 2 workers × 4 slots | all completed | all 4 completed in 6.7 s, problems [] | PASS |
| R2-C6 | same 4-job shape, 2 workers × 1 slot (`WORKER_SLOTS=1`) | all completed, 0 duplicate (job, deal) history rows, both containers work | completed in 5.4 s, dup 0; claims worker-1 `{68: 9, 70: 6, 69: 4, 71: 23}`, worker-2 `{69: 9, 71: 8, 70: 2, 68: 12}`; all 4 jobs claimed by both | PASS |

Observation for R2-C5: with 4 slots per container and 4 jobs, worker-2 logged 0 claims in the 6.7 s run. Worker-1's slots claim again right after a slice ends, while worker-2's idle slots wait for NOTIFY or the 5 s poll and then find every job locked. This is correct (no double work, all done) but means a second container adds nothing until jobs outnumber the first container's slots. R2-C6 shows both share work when slots are fewer than jobs.

### Failure and retry (3 / 3 PASS here, plus R2-F3 / R2-F4 / R2-F5 above), 2 worker containers

| ID | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| R2-R1 | SIGKILL both workers at 40 % of a 30,000 job, start again | at kill: counter = non-pending items = history rows; completes | at kill `in_progress 12000 / 12000 / 12000`; final 30000/30000, job_hist 70 = writes 70, problems [] | PASS |
| R2-R2 | replay same key after completion | 200, same ref, completed | 200, same ref, completed | PASS |
| R2-R3 | `docker compose stop worker` (SIGTERM) at 30 %, start again | attempts 0, counters = items at stop; completes | stop 0.2 s; at stop `in_progress attempts 0, 9500 = 9500`; final 30000/30000, job_hist 71 = writes 71, problems [] | PASS |

Note R2-R1: after `docker kill`, both containers stayed `exited restarts=0`. Docker does not apply `restart: unless-stopped` to a container stopped by an explicit `docker kill`, so this is expected; the restart policy matters for crashes, not for this test.

## Global sweep (whole `bulk` database at the end of Round 2)

```
jobs by status: completed=32, failed=2
completed jobs with completed+skipped<>total or total<>count(items) or pending>0: 0
jobs whose counters <> item status counts: 0
completed items without exactly 1 job history row: 0
job history rows for non-completed items: 0
job history rows outside the job snapshot: 0
job history rows with stage <> job target: 0
job_history rows / jobs writes: 1276 / 1276
jobs whose job_history count <> writes: 0
deal status changed vs baseline: 0
job-moved history rows total: 274996
qa_poison trigger present: 0
```

The 2 failed jobs are R2-B4 (`too_many_matches`) and R2-F3 (`attempts_exceeded`), both expected. "Completed deals in target" was checked per job right after each job; it is not in the global sweep because the harness moved deals back with direct `UPDATE`s between some runs (R2-F1, R2-B, R2-R), which would show as false hits.

## Round 2 totals

| Group | Rows | PASS | FAIL |
|---|---|---|---|
| A Round 1 failures re-run (+ poison guard) | 18 | 18 | 0 |
| Happy paths | 5 | 5 | 0 |
| Boundaries | 7 | 7 | 0 |
| Invalid input | 14 | 14 | 0 |
| Concurrency | 6 | 6 | 0 |
| Failure and retry | 3 | 3 | 0 |
| **All** | **53** | **53** | **0** |

All 4 Round 1 defects are fixed: DB restart (F-06a/b), attempts after progress (F-02c), created_to milliseconds (G2-07), NUL name (G3-53). Suite: 6 / 6 runs green.

Open observations, none a contract failure:
1. DB down → data endpoints return `500 INTERNAL_ERROR`; `503` would be clearer. `/health` returns 503 but with code `INTERNAL_ERROR`.
2. A hung (paused) database makes API calls wait as long as it hangs; no pool connect timeout or statement timeout in the API.
3. A second worker container with 4 slots may do no work when jobs ≤ the first container's slots (R2-C5); correct, but no load spreading.

Teardown: `docker compose -p bsmacc2 down -v`.
