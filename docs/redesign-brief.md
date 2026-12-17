# Workbox redesign brief: the Region127 state plane and Hubnot-native structure

Status (2026-12-17): Phases 1-4 of the companion architecture spec are merged
into main and verified live - the consumer contract, issues native fidelity,
the artifacts read surface, the data plane with the Region127-backed region
driver and daemon, and the EventBridge→SQS scheduling loop. Remaining are the
adapter-surface completions (Projects/typed items, memory recall, automerge
and moderation reads, identity and replication surfaces) and the Phase 5
residue items below.

This brief sets the redesign contract for Workbox ahead of implementation. It
adopts the owner decisions recorded 2026-12-17: rebuild the core framework
around the Region127 AWS emulator, make Workbox's structure and customization
surface reflect Hubnot's, and fold the residue of the earlier program into the
redesign instead of polishing the old shape twice.

The brief lands through Workbox's own governance: it is reviewed, accepted, and
merged as a signed Hubnot proposal, like every other change in this repository.

## Why

1. **State.** Workbox's core framework assumes a local PostgreSQL-shaped world
   that does not exist: roughly thirty modules issue raw `node:sqlite` SQL
   directly, there is no data-access seam, indexing, queues, evidence, and
   scratch files all assume the local filesystem, and the Hubnot binary
   resolution falls back to `/tmp/hn`. Region127 (v0.2.0) provides the same
   services a production deployment would use - DynamoDB, S3, SQS,
   EventBridge, CloudWatch - with SDK-verified wire compatibility, so the core
   can be rebuilt once against a data-plane interface and run locally today
   and on real AWS later.
2. **Structure.** Workbox was built "GitHub-shaped over Hubnot signed facts"
   (commit `2fe34bf`). Hubnot's own model is wider than that shape: policy
   sections for proposals, pipelines, memory, protected checks, automerge,
   audits, and contributions; resource families for projects, typed project
   items, discussions with pinned answers, workflows, artifacts, and review
   threads; identity topology with authorize/accept facts and rotation;
   replication selections with budgets. A GitHub-shaped surface cannot render
   that structure and hard-codes the parts it does cover.
3. **Residue.** The 2026-12-05 cutover backlog still tracks four
   native-execution requirements, ten GitHub acceptance records, the deferred
   macOS deep-link verification (DL-002), two stub missions
   (`recently-active-projects`, `workbox-urls`), and the
   `proposal-detail-web.test.ts` signed-event count mismatch. These fold into
   the redesign (Part C) rather than being finished on the old shape.

## Non-negotiables (unchanged from the authority contract)

1. **Git is the authority** for object and ref history.
2. **Hubnot (the `hn` binary) is the authority** for signed collaboration
   facts. Workbox never signs, mutates, or re-derives collaboration state as
   an authority.
3. **The Workbox index is rebuildable and never an authority**, in either
   mode. In `region` mode durability is a convenience, not a promotion: the
   data plane can be wiped and re-projected from Git and Hubnot at any time.
4. **GitHub is a migration source** with explicit provenance.
5. **Workbox stays local-first.** Region127 is loopback-only, unsigned by
   default, single-user; that posture suits this product today. No
   multi-tenant, TLS, or IAM ambition is added by this redesign.
6. **Governance continues through signed proposals**, and acceptance evidence
   rules (procedures vs recorded runs) are unchanged.

## Part A - the Region127 state plane

### The seam that is missing

Today every read module owns its own SQL. The redesign's first structural act
is a **data-plane interface**: a small set of repository operations (projects,
events, family projections, settings, addresses) that the app, MCP server, and
indexer call. Two drivers implement it:

- `local` - the current behavior: SQLite, local Git plumbing, `hn` spawn.
  This driver is an extraction of existing behavior, byte for byte.
- `region` - backed by Region127 services over loopback through unmodified
  SDK clients. Region127's boto3 and AWS-SDK-Go compatibility suites are the
  standing proof that the same driver runs against real AWS with an endpoint
  change.

### `WORKBOX_MODE`

Environment-selected, default `local`. One reason this project's
`workbox.registry.json` died is that nobody read the file; configuration in
this redesign stays environment-only until a reader exists from day one.
`WORKBOX_ENDPOINTS_*` variables carry the Region127 service endpoints for the
region driver (`WORKBOX_HN_BIN` keeps its role; the `/tmp/hn` fallback is
removed in favor of fail-closed resolution).

### Service mapping (verified against Region127 0.2.0)

| Service | Role | Durability class |
| --- | --- | --- |
| DynamoDB | The index projection: projects, actors, events, family projections, activity, curation metadata | Durable under `-data-dir` (snapshot with atomic replace, rollback on failed snapshot). Still re-derivable; never authoritative |
| S3 | Object cache: migration session payloads, large fetched blobs, chart/preview artifacts | Body files durable under `s3-objects/`; index rows in the snapshot. Cache tier |
| EventBridge | Durable rule definitions + scheduled delivery of `Scheduled Event`s to SQS targets | Bus/rule/target/schedule state durable; delivery records consumed buckets in snapshots, no redelivery after restart |
| SQS | Workbox's own work queues: re-index triggers, migration session steps, scheduled jobs | Volatile; at-least-once re-derivable from Git, so volatility is acceptable by design |
| CloudWatch Logs / Metrics | Run evidence trail and activity observability (display cache) | Volatile; signed evidence continues to live under Hubnot refs, so the log tier is never the record |
| S3 Vectors | Additive semantic search over indexed events and memory records | Volatile index over a re-derivable corpus |
| Step Functions | Deferred (interpreter is synchronous); migration sessions use SQS + lease rows instead | Deferred |
| Lambda | Out of scope for the first region plane; compute hooks only if a real need lands later | Deferred |

Scheduled delivery is lazy: at most one scan per minute, inside whichever
exclusive request crosses a minute bucket. Workbox's region-mode daemon
long-polls SQS (`ReceiveMessage` takes the exclusive lock by design), which
keeps the scheduler alive and turns polling into the only runtime primitive
the daemon needs.

### The workbox daemon (region mode)

One foreground process runs the queues: it long-polls SQS, performs
re-indexing, publishes logs/metrics, and drains scheduled jobs. It replaces
**nothing** in Hubnot: the `hn` scheduling authority for automatic proposal
checks (`runner automatic-watch`) is untouched, per the read-reflection-first
decision. Workbox's daemon is the consumer of events, not the producer of
collaboration facts.

## Part B - Hubnot-native structure

### The verified divergences

1. **Parallel trust computation.** Workbox walks `refs/hn/*` chains itself,
   re-implements Ed25519 verification and fingerprint invariants in Node, and
   samples up to 24 events per request through `event show`, where Hubnot
   already exposes `hn log --visible --json` as the visible operative history
   projection plus native admission semantics per event.
2. **Flattened facts.** Issues lose `criteria` (acceptance criteria),
   `relations`, and free `metadata` at ingest.
3. **Missing families.** Artifacts (typed record schemas), projects and typed
   project items (boards, custom fields, saved views), automerge (preview),
   audits, contributions and moderation, memory authoring and search,
   identity lifecycle (authorize/accept/rotate), replication selections -
   all invisible today.
4. **Policy surface too thin.** Settings cover three of Hubnot's eight,
   independently opt-in policy sections; the Zod schemas hard-code the
   `hn.policy/0` shape.
5. **GitHub-isms.** A pull-request-shaped review flow, hard-coded
   `refs/heads/main` in proposal publication and branch candidacy, and a
   fixed approve/accept/merge pipeline that hides Hubnot's policy-computed
   state (policy digest, protected-check evaluations, automerge rule hits).

### The consumer-contract layer and family adapters

A single module owns all Hubnot interaction semantics:

1. **Capability negotiation in one place** - `hn capabilities --json` parsed
   once, versioned, with per-feature availability derived from data rather
   than regex-sniffed stderr.
2. **Native projections as the source.** Enumerate from
   `hn log --visible --json`; render families from their native read
   commands. Local verification becomes a fail-closed consistency check
   (chain tips and event ids must match native envelopes), not a parallel
   derivation.
3. **A family-adapter registry.** Each Hubnot family registers an adapter:
   native read commands, projection shape, verification strategy, web UI
   surface, MCP tool/resource set. The known-late families - artifacts,
   project items and projects, review threads, memory streams, identity,
   replication - arrive as adapters instead of bespoke pages.
4. **Data-driven policy/settings.** `hn.policy/0` is rendered section by
   section from its real schema; settings UIs exist per present section and
   degrade gracefully for future sections. Edits still travel through Hubnot
   proposals - the governance channel is workbox's own feature here, and the
   settings proposal flow stays as it is.
5. **MCP parity by construction.** Every adapter carries its tool/resource
   half, keeping browser and MCP on one projection path (the parity suites
   continue to prove it).

### Write posture

First release: reads everywhere, writes only where they exist today (issues,
discussions, proposals, settings, migration sessions) - all still via `hn`.
Native writes that would turn Workbox into an operator (automerge
`--execute`, contribution decisions, memory record/supersede) stay CLI-first
with explicit handoff affordances, added family by family behind the adapter
seam when the owner opts in.

## Part C - residue folded into the redesign

| Item | Disposition |
| --- | --- |
| DL-002 Safari deep links + native OS protocol handlers | Re-spec as `workbox-urls` on the new addressing layer; the addressing contract is above the data plane and unchanged by the mode switch |
| `recently-active-projects` (stub mission; unmerged branch) | Re-spec onto the projection engine; the branch's attribution-law brief and snapshot-pinning constraint are sound and carry over |
| `workbox-urls` (stub mission; unmerged branch, Windows activation) | Re-spec per the new addressing layer; Windows activation work re-evaluates after the spec |
| `proposal-detail-web.test.ts:112` (2 vs 8 signed events) | Reconcile against native visible-history counts as the source of truth; the parallel-walk count is the artifact |
| Four `native-execution-requirement` backlog rows + ten GitHub acceptance records | Qualify under the new data plane with the existing evidence rules |

The stale branches holding these (`feat/recently-active-projects`,
`feat/workbox-urls`, `codex/workbox-branch-assist` as a live WIP exception)
are resolved during the re-spec: salient content is preserved into the spec,
branches are deleted afterwards.

## Phasing

1. **Phase 1 - consumer contract + family adapters** (current storage):
   single capability/negotiation point, native projections, adapter registry,
   first three late families (artifacts, project items with typed fields,
   memory search). Independently shippable; MCP grows with it.
2. **Phase 2 - data-plane interface + `local` driver extraction**: behavior
   identical, proved by the existing suites.
3. **Phase 3 - `region` driver + daemon**: DynamoDB index, S3 cache,
   CloudWatch evidence, `WORKBOX_MODE=region`, wipe-and-rebuild e2e test.
4. **Phase 4 - queue and schedule flows**: EventBridge rules to SQS for
   indexing and scheduled jobs; migration sessions onto the queue plane.
5. **Phase 5 - residue closure**: the Part C items, re-specced and landed.
6. **Phase 6 (optional horizon)** - a hubnot-zig sidecar embedding Region127
   (both Zig 0.16.0), replacing the ~23 spawn-shaped CLI contracts with one
   HTTP contract. Changes no contract above; pursued only when the owner
   opts in.

## Non-goals

- No TLS, IAM, multi-tenant serving, or background push beyond the daemon's
  own polling.
- No change to Hubnot's signing or scheduling authority.
- No changes to the Region127 service surface are assumed by Workbox. If a
  genuine gap emerges (for example durable SQS, should queues ever become
  authoritative), it is a Region127 change with its own parity work, decided
  then.

## Risks

| Risk | Mitigation |
| --- | --- |
| Volatility classes mis-modeled | The authority doctrine plus a mandatory wipe-and-rebuild e2e test in region mode |
| Capability negotiation fragments again | One consumer module; adapters may not sniff stderr |
| Dead configuration returns | Environment-only configuration; a file-based setting needs an active reader at all times |
| Adapter scope creep into operator territory | Write posture fixed in this brief; changes require a new proposal |
| Governance drift | Every merge continues through signed proposals; evidence rules unchanged |
