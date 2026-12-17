# Workbox redesign architecture spec

Operationalizes [redesign-brief.md](redesign-brief.md) for implementation.
Status: **Phases 1-4 merged into main** (consumer contract, issues native
fidelity, artifacts read surface, `WORKBOX_MODE=local|region` with the
Region127-backed driver and scheduler loop, verified live against the
emulator); Phase 5 residue items and the later adapter surfaces are tracked
here and in the brief. Nothing here departs from the brief; it constrains the
brief to concrete modules, interfaces, and test gates.

## 1. Current → target module map

| Today | Target | Change |
| --- | --- | --- |
| `db.ts`, plus ~30 modules with direct SQL | `dataplane.ts` (interface) + `dataplane-local.ts` (extraction) + `dataplane-region.ts` (Phase 3) | Call sites move to the seam; projection logic stays in shared projection modules |
| `hn/runner.ts` spawn + dual envelope parsing, repeated ad hoc | `hn/consumer.ts` — the single negotiation point | Runner keeps process mechanics only; `/tmp/hn` fallback removed, resolution is fail-closed |
| `verify.ts` parallel chain walking | Demoted to consistency check inside adapters | `hn log --visible --json` becomes the enumeration set; local verification asserts tip/event-id agreement, fail-closed |
| `settings-read.ts` Zod-hardcoded policy shape | `families/policy.ts` data-driven renderer | Renders sections of the real `hn.policy/0` schema; unknown sections list, never parse-fail |
| `issues.ts`, `discussions.ts`, `memories.ts`, `proposals/*` | `families/<name>.ts` adapters | Same behavior first (Phase 1 keeps reads byte-compatible), new families join as adapters |
| `index.ts` reconciliation | Split: `projection/` (family-agnostic walk + apply) and the driver write path | The wipe-and-reapply doctrine survives in both drivers |
| `scripts/index.ts`, API routes, MCP tools | Consumers of the seam | No direct driver access outside the seam |

New surface is additive; no tracked interface changes shape the UI contract
in Phase 1 except what adapters already cover.

## 2. The data-plane interface

Deliberately small; grows only when a call site exists. TypeScript sketch:

```ts
export interface DataPlane {
  // Discovery
  listProjects(): Promise<ProjectRef[]>;
  upsertProjectMeta(id: string, meta: ProjectMeta): Promise<void>;

  // Projection (the rebuildable index)
  reindexProject(id: string, source: GitSource): Promise<ReindexReport>;
  readProjection<F extends FamilyName>(
    family: F, id: string, query: ProjectionQuery<F>
  ): Promise<ProjectionPage<F>>;

  // Settings curation (workbox-owned)
  readSettings(id: string): Promise<LocalSettings>;
  writeSettings(id: string, next: LocalSettings): Promise<void>;

  // Migration sessions (workbox-owned scratch + lease state)
  openMigrationSession(input: MigrationInput): Promise<SessionRef>;
  readMigrationSession(ref: SessionRef): Promise<SessionState>;
  resolveMigrationStep(ref: SessionRef, step: StepRef): Promise<void>;
}

export function openDataPlane(mode: "local" | "region", env: Env): DataPlane;
```

Rules:

1. `local` is the extracted current behavior. Phase 2's acceptance gate is
   the existing suites passing **unmodified** through the seam.
2. `region` implements the same interface against Region127 services; it
   never widens the interface for its own convenience.
3. Drivers do not call each other. Shared projection logic (event → family
   projections) lives in `projection/` and is driver-agnostic.
4. Every projection read returns data plus the source refs it was built
   from, so the consistency check (hubnot tips vs cached tips) is part of
   the contract, not an aside.

## 3. Family adapter contract

```ts
export interface FamilyAdapter<F extends FamilyName> {
  name: F;
  // Native read surface (capability-gated)
  requires(): Capability[];
  fetch(consumer: HnConsumer, id: string, query: Query<F>): Promise<FamilyPage<F>>;
  // Consistency: the tips this adapter's page depends on (fail-closed check)
  tipsOf(page: FamilyPage<F>, git: GitSource): Promise<TipSet>;
  // UI + MCP exposure
  page(): PageSpec;      // route + components
  mcp(): McpSpec;        // tools/resources added by this family
}
```

Reference adapter: `families/issues.ts` (port of current native reads first;
criteria, relations, and metadata restored in Phase 1 — the ingest
flatten-then-store pattern is retired in favor of projecting the native
payload as-is, with the index as a rebuildable mirror).

Phase 1 adds, in order: `issues` (restorations), `artifacts`,
`project-items` (with `projects`), `memory` authoring/search affordances stay
read-only, `automerge` read-only preview, `audit` and `contribution`
read-only. Each adapter lands with its MCP half in the same commit.

## 4. Consumer contract (`hn/consumer.ts`)

1. One spawn path: timeouts, byte caps, `GIT_TERMINAL_PROMPT=0`, env hygiene
   stay in `runner.ts`; envelope parsing (JSON-first, prose-fallback),
   capability lookup, and the busy-retry ladder move to `consumer.ts`.
2. `hn capabilities --json` is parsed once per server lifetime into a typed
   registry. Adapters consult it; no module greps stderr.
3. Version negotiation: an envelope's unknown command family raises one
   structured capability-missing event (logged once), not a per-module
   heuristic.

## 5. Region driver data model (Phase 3)

Multi-table first (schema parity with the SQLite projection), single-table
revisit only when a proven access pattern demands it.

| Table | Key shape | Holds |
| --- | --- | --- |
| `wb_projects` | PK `id` | Project registry, curation metadata, indexed tips |
| `wb_events` | PK `project`, SK `eventId` | Event mirror (payloads verified at read time, same doctrine) |
| `wb_issues` | PK `project`, SK `number` | Issue projection incl. criteria/relations/metadata |
| `wb_comments` | PK `project+issue`, SK `eventId` | Issue comments |
| `wb_discussions` | PK `project`, SK `id` | Discussions, replies, accepted-answer pins |
| `wb_memories` | PK `project`, SK `stream,seq` | Memory projections |
| `wb_activity` | PK `project`, SK reversed timestamp | Activity feed (Query-descending) |
| `wb_queues_lease` | PK `queue`, SK `leaseId` | Migration session and daemon lease rows |

- Consistent reads on projections; the index is durable but still
  rebuildable (wipe tables, re-run `reindexProject`).
- S3 layout: `migration/<session>/...` payloads, `artifacts/cache/...`;
  bodies > in-memory thresholds spill per Region127 defaults, and the
  region driver treats S3 as cache (re-derivable), never as a record.
- CloudWatch Logs: one log group per project, streams per daemon run and
  queue; the log tier is observability, not evidence (signed evidence stays
  under Hubnot refs).

## 6. The daemon (region mode)

1. One Node process; loop: long-poll each workbox-owned queue
   (`ReceiveMessage` with wait; `visibilityTimeout` 30s), run idempotent
   handlers, delete on success or let visibility lapse for retry.
2. Handlers are keyed by natural idempotency ids (event ids, session
   steps); re-delivery is safe by construction, matching Region127's
   at-most-once-per-bucket scheduled delivery.
3. Workbox-owned EventBridge rules (cron) target the queues for scheduled
   maintenance (re-index cadence); the daemon's polls keep the scheduler
   alive.
4. Migration sessions: lease rows + per-step intents in
   `wb_queues_lease`/`wb_projects`; the session flow keeps its existing
   plan/inspect/apply semantics on the new backing store.
5. Failure policy: nothing in the queue plane is authoritative; a dead
   daemon loses at most transient queue state. The hubnot scheduling
   authority (`runner automatic-watch`) is untouched — the daemon consumes,
   it does not govern.

## 7. Environment contract

| Variable | Phase | Meaning |
| --- | --- | --- |
| `WORKBOX_MODE` | 3 | `local` (default) / `region`; fail-closed, unknown values rejected |
| `WORKBOX_ENDPOINTS_S3`, `..._DDB`, `..._SQS`, `..._EVENTS`, `..._LOGS`, `..._VECTORS` | 3 | Region127 (or AWS) endpoints; missing endpoint = driver init error naming it |
| `WORKBOX_REGION_CREDENTIALS` | 3 | Fixture credential pair name for Region127; real AWS later swaps this alone |
| `WORKBOX_HN_BIN` | now | Required; the `/tmp/hn` fallback is removed in Phase 1 with the resolution error naming the contract section |

File-based configuration remains prohibited until a module reads it
(standing rule from the registry's death).

## 8. Test gates per phase

1. **Phase 1**: existing parity suites pass per family unchanged; new
   families ship adapter + MCP halves with a visible-history fixture
   captured from `hn log --visible --json`; zero stderr sniffing (proved by
   a lint rule on `console`/regex-over-stderr in family modules).
2. **Phase 2**: the full suite passes with `dataplane-local` under the seam,
   byte-identical behavior; diff of call sites shows no direct driver
   access outside the seam (grep gate).
3. **Phase 3**: wipe-and-rebuild e2e on a scratch Region127 data dir;
   SDK-compat runs against region127 (boto3); soak for the daemon loop;
   region mode shares the parity suites through the seam.
4. **Phase 4**: queue replay/idempotency torture tests; scheduler-alive test
   (long-poll cadence); EventBridge rule round-trip delivered exactly once
   per bucket, no redelivery across restart.
5. **Phase 5**: Part C items close per existing evidence rules
   (procedures vs recorded runs; recorded runs name environment and result).

## 9. Explicitly unchanged

- The authority contract, governance flow, GitHub-as-migration-source, and
  the parity discipline between browser and MCP.
- Hubnot merge/decide/write semantics; workbox stays a read-and-review layer
  with today's governed writes.
- Region127's service surface; a genuine gap becomes a Region127 change
  with its own parity work, decided then.

## 10. Open questions (carried to the implementation spec review)

1. `S3 Vectors` embedding source for the semantic search adapter: which
   local model, and when — deferred behind a separate proposal; the adapter
   seam exists in Phase 1, the vectors driver stays Phase 4+.
2. Single-table vs multi-table above: multi-table now; revisit only if a
   measured access pattern justifies the consolidation.
3. Whether the region daemon gains a thin HTTP admin surface later (e.g.,
   for the macOS address helper's loopback probe) — deferred; today's
   probe path is unchanged.
