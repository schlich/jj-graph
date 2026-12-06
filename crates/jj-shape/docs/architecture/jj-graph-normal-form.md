---
type: architecture
description: The normal form is computed directly and applied as one verified operation beside other workspaces; a repository is brought to it in seven steppable stages, with jjr planning, jj-shape solving and jj-graph running each stage.
generated:
  by: claude-code/opus-5
  at: 2026-10-19T21:40:00Z
updated:
  by: claude-code/opus-5.5
  at: 2026-12-06T07:00:00Z
sources:
- id: spec
  resource: spec/Normalize.qnt
  title: Normal form specification
- id: apply-spec
  resource: spec/Apply.qnt
  title: Integration protocol specification
- id: session-spec
  resource: spec/Session.qnt
  title: Steppable session specification
---

# jj-graph normal form

jj-shape began as `jj-graph` in the author's dotfiles; "jj-graph" in this
record's title is that old name. Today jj-graph is the web UI and MCP
server beside it, and the steppable normalizer below spans both.

## Decision

The normal form is a function, not a process: the transitive reduction of the
closure of the requirements (references, same-symbol and same-file order,
anchors) and the base each change was built on. jj-shape computes it, then
places changes with `jj rebase -s` in a topological order of it.
`spec/Normalize.qnt` states it, checks soundness, minimality, idempotence,
uniqueness, and the plan by simulation and TLC, and `tests/conformance.rs`
replays its traces against the Rust core.

The plan runs on a detached chain of operations and is checked before anyone
sees it: the planned parents, no new conflict, unchanged anchor and
working-copy trees, and unchanged per-change diffs. It is then integrated
beside whatever other workspaces did meanwhile (`spec/Apply.qnt`,
`src/integrate.rs`): operations that left the plan's cone alone (the commits
it rewrites, their parents and children, the parents of what it makes,
`trunk()`, the bookmarks on any of them) are merged with it by
`jj op integrate`; one that touched the cone stops the plan; one that raced
the integration and changed how the merge came out has the plan taken back
out by restoring that operation on top of the merge, which keeps its work.
jj-graph's apply follows the same protocol through jj-lib.

Splits (Pass 2 and the refactor precursor) are planned from a change's diff
before jj runs: the plan holds each file's text in the new change, assembled
from whole top-level syntax units and checked to parse and to hold exactly what
it moves. jj-shape's diff editor only lays the plan out, and the change's
symbols come from the same plan, so the graph hoists exactly what the split
moves. Pass 2 moves only new contracts.

A whole repository reaches the normal form in seven stages a person steps
through: preflight and fences, hygiene, special nodes, decomposition, the
normal form, verification, polish. Each stage locks in an invariant the later
ones keep, and stopping after any stage leaves a valid repository. The work
is split three ways, none linking another:

- **jjr plans.** `jjr::normalize` turns the graph, the facts read for a
  stage, and the decisions made so far into the stage's actions, its
  questions for a person, and its refusals, as a pure function.
- **jj-shape solves.** Stage 4's normal form and stage 3's precise splits
  come from `jj-shape analyze` (a versioned JSON document,
  `jj-shape.analysis/1`) and `jj-shape split`, run as programs.
- **jj-graph runs.** Each stage is previewed on a detached chain, checked
  (the checks above, plus fenced changes untouched), and integrated with the
  cone checks. `back` and `abort` take stages out by the same relative
  restore that undoes an apply. A session and its decisions live in the
  repository, so the web UI, the MCP tools and a later process share it.

`spec/Session.qnt` models the session: stages advance only by apply or
skip, `back` takes out exactly the last stage, `abort` takes out all, a
fenced change is never rewritten, and nothing a stage locked in is undone by
a later one.

## Boundaries

- Only mutable changes are rewritten; trunk commits are bases a change keeps.
- A hoisted precursor holds new contracts only: one that changed or removed a
  contract would break the code still written against the old one.
- Anchors (working copies, changes with children outside the scope, and in
  the normalizer, megamerges) keep their trees; growth that soundness forces
  is refused unless allowed.
- Requirements over-approximate dependencies by simple names and per-file order,
  so a normalization is safe and may be less parallel than possible.
- Another workspace's working copy and the changes below it are fenced: no
  stage rewrites them unless a person includes that workspace, which is then
  snapshotted first.
- A question only a person can settle (including a workspace, splitting a
  change, dropping work that only looks landed, a structural change that needs
  the behavior below it) is never answered by the normalizer or by an agent
  driving it.
- The normalizer never pushes.

## Alternatives considered

- **The guide's four-pass crawler.** Its Pass 3
  (`jj rebase -r v -d "parents(u)"`) strips a dependency from `v`'s descendants,
  and a crawler of safe local moves can stop short of the normal form (both
  shown by tests in the specification).
- **Rebasing with `-r`.** It re-parents descendants on every move, so a change
  placed earlier can move again; `-s` keeps placed changes put.
- **Applying commands one by one with rollback.** Other workspaces would see
  half a plan, and rolling back with `jj op restore` would also undo their
  operations.
- **Integrating only when the head operation has not moved.** It stops the
  plan for every snapshot any workspace takes. Checking only the commits the
  plan touched misses one whose parent or child moved under it, so the cone
  includes those.
- **Undoing with `jj op revert` of the plan's operations.** When someone else
  rewrote a change the plan rewrote too, reverting leaves it divergent;
  restoring the operation before the plan on top of everything since, and
  integrating that, keeps their work and takes out only the plan.
- **One-shot normalization of a whole repository.** One rewrite of everything
  leaves nothing to review between steps and no point to stop at; the stages
  each keep the repository valid, and a person settles each real ambiguity
  where it arises.
- **Relabelling a structural change that needs the behavior below it.** The
  intent order would then hold by fiat; asking (reclassify, keep as an
  intentional refactor, pin, or extract the seam first) keeps the label the
  author's.
- **Splitting whatever triage flags, by every area.** A split piece of only
  tests sits beside its behavior, and the rule that folds tests into their
  behavior would squash it back: an oscillation. A split happens only on a
  confirmed defect, keeps the change its tests and its largest area, and
  moves only the other areas below it.
- **Line-level contract hoisting.** A line diff can align lines of different
  items (closing braces), which leaves the contract part malformed; hoisting
  assembles whole items.
- **Hoisting every contract change, and matching items by name and occurrence.**
  An adversarial review found precursors that did not parse (multi-line imports
  split by line), did not compile (an edited import next to the old one, a
  changed trait over its old implementations), or lost items (overloads, items
  sharing a line). Unit-level assembly of new contracts, with one import per
  name they use, fixes each; the property tests in `tests/split_properties.rs`
  cover every language.
