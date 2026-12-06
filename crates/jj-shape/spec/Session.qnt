// A steppable normalization session: jj-graph walks a repository through
// seven stages, one at a time, and the user decides at every gate.
//
// docs/jj-norm-strategy.md (sections 2 and 3) asks for normalization the
// user steps through instead of a batch script. Every stage k in 0..6 has the
// same four beats: Observe the repository read-only, Propose a pure plan
// (previewed on a detached operation), let the user Decide, and then apply
// the plan, record a decision and re-propose, skip the stage, go back one
// stage, or abort. Here `propose` is Observe and Propose together, since
// both only read; it leaves the session in the Decide beat. The stages, and
// the defect markers each one clears:
//
//   0 Preflight & fences      snapshot working copies with unsnapshotted
//                             edits on disk ("unsnapshotted")
//   1 Hygiene & convergence   converge divergent changes, abandon empty
//                             ones, and abandon or keep each near-match of a
//                             landed commit ("divergent", "empty", "landed")
//   2 Special-node hygiene    absorb the edits a megamerge holds into the
//                             change they belong to ("dirtyMerge")
//   3 Targeted decomposition  split a tangled change, only once the user
//                             confirms, into a precursor below it ("tangled")
//   4 Exact DAG normal form   give every change exactly the parents it
//                             requires, intent-ordered (S < B < A)
//   5 Verification & fixups   format every layer, and fix a red one only
//                             when the user confirms ("unformatted", "red")
//   6 Polish & publish plan   describe every change, as the user approves
//                             ("undescribed")
//
// Once stage k is applied its invariant I_k holds until the user undoes it:
// every later stage preserves I_0..I_k, so stopping after any stage leaves a
// valid repository. A skipped stage locks nothing, and later stages honor
// its unmet precondition safely: stage 1 refuses to abandon an empty change
// whose working copy still has unsnapshotted edits.
//
// The repository is abstract. Each of our changes has an intent (S, B or A),
// parents, and defect markers; the hard requirements between changes (v
// needs u: code dependencies) are an input. Changes of foreign live
// workspaces are fences: no stage ever rewrites or re-parents one. Other
// actors' operations may land at any time; each either touches nothing of
// ours (such as another workspace's working-copy snapshot) or rewrites a
// fence.
//
// Gates. A stage applies only when its proposal has no open question and no
// refusal. With --auto-safe the session applies, on its own and without
// stopping, every stage that has no question, no refusal and no conflict,
// and pauses at the first gate; applying a stage that would leave a
// conflict needs the user. Answers go into a decision log that outlives
// `back` and every re-proposal. Stage 4 sinks a structural change below (or
// beside) a behavioral one only when it does not require it. When it does,
// the stage refuses and asks: reclassify the change, pin the edge, or go
// back to stage 3 to extract a seam (a structural precursor split off the
// behavioral change, which the structural one then needs instead). It never
// relabels a change on its own, and it never linearizes parallel arms: every
// edge it leaves is a requirement. Stage 3 splits only what the user
// confirmed, keeping the split change's id and tree; stage 4 never splits,
// and nothing ever merges pieces back, so splitting and merging cannot
// oscillate.
//
// Undo is surgical. Each applied stage is one operation (none when it changes
// nothing), recorded in a checkpoint with the operation it was merged onto.
// `back` takes only the newest checkpoint's operation back out: jj-graph
// restores the operation the stage was merged onto as a new operation on top
// of the stage's (`jj --at-op STAGE --no-integrate-operation op restore
// BASE`) and integrates that, so jj merges the undo with everything that
// landed since and other actors' operations stay. `abort` does that for
// every checkpoint, newest first. Neither ever runs `jj op restore` at the
// head, which would rewind the whole repository, foreign operations
// included, nor `jj op revert` of the stage's operations, which can leave a
// change divergent when another actor rewrote it too. Apply.qnt models how
// one stage's operation is integrated and taken out; here each is atomic.
module Session {
  // ---------------------------------------------------------------------
  // Parameters
  // ---------------------------------------------------------------------

  // Our changes, in a topological order of the original graph.
  const CHANGES: List[str]
  // The change id a split gives each change's precursor. A change without an
  // entry is never split.
  const PIECE: str -> str
  // The changes of foreign live workspaces: fences.
  const FENCED: Set[str]
  // The repositories a session may start on: each change's original parents
  // (earlier changes, or trunk), intent, and defect markers, and the pairs
  // (u, v) that may be hard requirements, v needing u.
  const SHAPES: Set[str -> Set[str]]
  const INTENTS: Set[str -> int]
  const MESSES: Set[str -> Set[str]]
  const NEEDS: Set[(str, str)]
  // Whether a session runs with --auto-safe.
  const AUTO: Set[bool]
  // How many foreign operations may land, how often the user may go back,
  // and how many stages a session may have skipped at once: bounds that
  // keep the state space small.
  const FOREIGN: int
  const BACKS: int
  const SKIPS: int

  pure val TRUNK = "trunk"
  pure val STRUCTURAL = 0
  pure val BEHAVIORAL = 1
  pure val ACTIVATION = 2
  pure val STAGES: Set[int] = 0.to(6)

  pure val ORIGINAL: Set[str] = CHANGES.foldl(Set(), (s, c) => s.union(Set(c)))
  pure val PIECES: Set[str] = PIECE.keys().map(c => PIECE.get(c))
  // The change each precursor is split from.
  pure val OWNER: str -> str =
    PIECES.mapBy(p => PIECE.keys().fold("", (acc, c) => if (PIECE.get(c) == p) c else acc))
  pure val OURS: Set[str] = ORIGINAL.union(PIECES)
  pure val IDS: Set[str] = OURS.union(FENCED)

  // ---------------------------------------------------------------------
  // The repository
  // ---------------------------------------------------------------------

  // A change: whether it is live (not abandoned, or for a precursor, created),
  // its intent, its parents (changes or trunk), its defect markers, and how
  // many times foreign operations rewrote it (only fences ever are).
  type Change = {
    live: bool,
    intent: int,
    parents: Set[str],
    marks: Set[str],
    rewrites: int
  }

  // Every change by id: ours, the precursors splits may create, and the
  // fences. `reqs` holds the hard requirements (u, v): v needs u.
  type Repo = { changes: str -> Change, reqs: Set[(str, str)] }

  // The user's answers, by gate and change.
  type Decisions = (str, str) -> str

  // A stage's plan: the commands it would run, as (command, change); the
  // questions only the user can answer, as (gate, change); why it refuses,
  // as (reason, change); and the changes it would leave conflicted.
  type Proposal = {
    acts: Set[(str, str)],
    questions: Set[(str, str)],
    refusals: Set[(str, str)],
    conflicts: Set[str]
  }

  // Transitive closure of a relation over the given nodes (Warshall).
  pure def closure(rel: Set[(str, str)], nodes: Set[str]): Set[(str, str)] =
    nodes.fold(rel, (acc, k) => {
      val into = acc.filter(e => e._2 == k).map(e => e._1)
      val outOf = acc.filter(e => e._1 == k).map(e => e._2)
      acc.union(into.map(i => outOf.map(j => (i, j))).flatten())
    })

  // The changes a session may rewrite: our live ones. Never a fence.
  pure def scope(r: Repo): Set[str] = OURS.filter(c => r.changes.get(c).live)
  pure def marked(r: Repo, m: str): Set[str] = scope(r).filter(c => r.changes.get(c).marks.contains(m))
  pure def clean(r: Repo, m: str): bool = marked(r, m) == Set()

  // (x, y) when x is a proper ancestor of y.
  pure def ancestry(r: Repo): Set[(str, str)] =
    closure(
      IDS.filter(c => r.changes.get(c).live).map(c => r.changes.get(c).parents.map(p => (p, c))).flatten(),
      IDS.union(Set(TRUNK)),
    )

  // Every requirement among the changes in scope, transitively.
  pure def need(r: Repo): Set[(str, str)] = {
    val s = scope(r)
    closure(r.reqs.filter(e => s.contains(e._1) and s.contains(e._2)), s)
  }

  // A change's parents in the normal form: the changes it requires that no
  // other change it requires already descends from (Normalize.qnt's
  // transitive reduction); trunk when it requires none.
  pure def normalParents(n: Set[(str, str)], v: str): Set[str] = {
    val below = n.filter(e => e._2 == v).map(e => e._1)
    val heads = below.filter(x => not(below.exists(y => n.contains((x, y)))))
    if (heads == Set()) Set(TRUNK) else heads
  }

  // Requirements against the intent order: v needs u, and u has the higher
  // intent (a structural change that needs a behavioral one, say). The
  // normal form must keep v above u.
  pure def couplings(r: Repo, n: Set[(str, str)]): Set[(str, str)] =
    n.filter(e => r.changes.get(e._1).intent > r.changes.get(e._2).intent)

  // The highest intent among what v requires, and v's own.
  pure def highest(r: Repo, n: Set[(str, str)], v: str): int =
    n.filter(e => e._2 == v).fold(r.changes.get(v).intent, (m, e) => {
      val i = r.changes.get(e._1).intent
      if (i > m) i else m
    })

  pure def unmark(r: Repo, cs: Set[str], ms: Set[str]): Repo = {
    ...r,
    changes: r.changes.keys().mapBy(x => {
      val c = r.changes.get(x)
      if (cs.contains(x)) { ...c, marks: c.marks.exclude(ms) } else c
    }),
  }

  pure def decided(d: Decisions, key: (str, str)): bool = d.keys().contains(key)
  pure def choice(d: Decisions, key: (str, str)): str = if (decided(d, key)) d.get(key) else ""

  pure def splittable(c: str): bool = PIECE.keys().contains(c)
  pure def isSplit(r: Repo, c: str): bool = if (splittable(c)) r.changes.get(PIECE.get(c)).live else false

  // Abandoning: each child of an abandoned change takes that change's
  // parents, as jj rebases it; requirements on an abandoned change go with
  // it (an empty change defines nothing, a landed one is on trunk).
  pure def abandon(r: Repo, gone: Set[str]): Repo = {
    val ps = IDS.fold(r.changes.keys().mapBy(x => r.changes.get(x).parents), (acc, _round) =>
      acc.keys().mapBy(w => acc.get(w).map(p => if (gone.contains(p)) acc.get(p) else Set(p)).flatten()))
    {
      changes: r.changes.keys().mapBy(x => {
        val c = r.changes.get(x)
        if (gone.contains(x)) { ...c, live: false }
        else if (c.live) { ...c, parents: ps.get(x) }
        else c
      }),
      reqs: r.reqs.filter(e => not(gone.contains(e._1) or gone.contains(e._2))),
    }
  }

  // Splitting (`jj squash --from v --insert-before v`): each change in `cs`
  // gets its precursor below it, which takes the change's parents and its
  // structural part; the change keeps its id, intent and tree, and needs the
  // precursor. A change that chose a seam at stage 4 stops needing the split
  // change and needs its structural precursor instead.
  pure def splitChanges(r: Repo, cs: Set[str], d: Decisions): Repo = {
    val seams = scope(r).filter(v => choice(d, ("couple", v)) == "seam")
    val moved = r.reqs.filter(e => and {
      cs.contains(e._1),
      seams.contains(e._2),
      r.changes.get(e._1).intent > r.changes.get(e._2).intent,
    })
    {
      changes: r.changes.keys().mapBy(x => {
        val c = r.changes.get(x)
        if (cs.contains(x)) { ...c, parents: Set(PIECE.get(x)), marks: c.marks.exclude(Set("tangled")) }
        else if (not(PIECES.contains(x))) c
        else if (cs.contains(OWNER.get(x))) {
          live: true,
          intent: STRUCTURAL,
          parents: r.changes.get(OWNER.get(x)).parents,
          marks: Set("undescribed"),
          rewrites: 0,
        }
        else c
      }),
      reqs: r.reqs.exclude(moved)
        .union(moved.map(e => (PIECE.get(e._1), e._2)))
        .union(cs.map(c => (PIECE.get(c), c))),
    }
  }

  // The changes of higher intent that v requires directly: where a seam
  // would be extracted.
  pure def seamTargets(r: Repo, v: str): Set[str] =
    r.reqs.filter(e => e._2 == v and r.changes.get(e._1).intent > r.changes.get(v).intent).map(e => e._1)

  // A seam is offered when every such change can still be split, the user
  // has not ruled on splitting it, and the split resolves every coupling of v.
  pure def seamable(r: Repo, d: Decisions, v: str): bool = {
    val ts = seamTargets(r, v)
    if (ts == Set()) false
    else if (not(ts.forall(u => splittable(u)))) false
    else if (ts.exists(u => decided(d, ("split", u)) or r.changes.get(PIECE.get(u)).live)) false
    else {
      val after = splitChanges(r, ts, d.put(("couple", v), "seam"))
      couplings(after, need(after)).forall(e => e._2 != v)
    }
  }

  // The choices each gate offers.
  pure def choices(r: Repo, d: Decisions, key: (str, str)): Set[str] = {
    val gate = key._1
    if (gate == "landed") Set("abandon", "keep")
    else if (gate == "split") (if (splittable(key._2)) Set("split", "keep") else Set("keep"))
    else if (gate == "couple") Set("reclassify", "pin").union(if (seamable(r, d, key._2)) Set("seam") else Set())
    else if (gate == "fixup") Set("fixup", "report")
    else if (gate == "describe") Set("approve")
    else Set()
  }

  // ---------------------------------------------------------------------
  // The stages: a pure proposal, and what applying it does
  // ---------------------------------------------------------------------

  pure val NOTHING: Proposal = { acts: Set(), questions: Set(), refusals: Set(), conflicts: Set() }

  pure def tag(name: str, cs: Set[str]): Set[(str, str)] = cs.map(c => (name, c))
  pure def actsOf(p: Proposal, name: str): Set[str] = p.acts.filter(a => a._1 == name).map(a => a._2)
  // What the user may apply, and what --auto-safe may.
  pure def ready(p: Proposal): bool = p.questions == Set() and p.refusals == Set()
  pure def safe(p: Proposal): bool = ready(p) and p.conflicts == Set()

  // Stage 0: snapshot each working copy with edits on disk; its change then
  // holds them, so it is no longer empty.
  pure def propose0(r: Repo): Proposal = { ...NOTHING, acts: tag("snapshot", marked(r, "unsnapshotted")) }
  pure def apply0(r: Repo): Repo = unmark(r, marked(r, "unsnapshotted"), Set("unsnapshotted", "empty"))

  // Stage 1: converge divergent changes, abandon empty ones and the landed
  // copies the user confirms, and keep those the user says are not copies.
  // It checks the disk before emptiness: it refuses to abandon a change whose
  // working copy has unsnapshotted edits (stage 0 skipped).
  pure def propose1(r: Repo, d: Decisions): Proposal = {
    val landed = marked(r, "landed")
    val dead = marked(r, "empty").union(landed.filter(c => choice(d, ("landed", c)) == "abandon"))
    val unsafe = dead.intersect(marked(r, "unsnapshotted"))
    {
      acts: tag("converge", marked(r, "divergent"))
        .union(tag("abandon", dead.exclude(unsafe)))
        .union(tag("keep", landed.filter(c => choice(d, ("landed", c)) == "keep").exclude(dead))),
      questions: tag("landed", landed.filter(c => not(decided(d, ("landed", c))))),
      refusals: tag("unsnapshotted", unsafe),
      conflicts: Set(),
    }
  }
  pure def apply1(r: Repo, d: Decisions): Repo = {
    val p = propose1(r, d)
    val converged = unmark(r, actsOf(p, "converge"), Set("divergent"))
    abandon(unmark(converged, actsOf(p, "keep"), Set("landed")), actsOf(p, "abandon"))
  }

  // Stage 2: absorb a megamerge's edits into the changes they belong to.
  pure def propose2(r: Repo): Proposal = { ...NOTHING, acts: tag("absorb", marked(r, "dirtyMerge")) }
  pure def apply2(r: Repo): Repo = unmark(r, marked(r, "dirtyMerge"), Set("dirtyMerge"))

  // Stage 3: ask about each tangled change; split those the user chose to
  // split (or to extract a seam from, at stage 4), and keep the rest as
  // they are. Clean changes are never split.
  pure def propose3(r: Repo, d: Decisions): Proposal = {
    val tangled = marked(r, "tangled")
    val splits = scope(r).filter(c => choice(d, ("split", c)) == "split" and not(isSplit(r, c)))
    {
      ...NOTHING,
      acts: tag("split", splits).union(tag("keep", tangled.filter(c => choice(d, ("split", c)) == "keep"))),
      questions: tag("split", tangled.filter(c => not(decided(d, ("split", c))))),
    }
  }
  pure def apply3(r: Repo, d: Decisions): Repo = {
    val p = propose3(r, d)
    splitChanges(unmark(r, actsOf(p, "keep"), Set("tangled")), actsOf(p, "split"), d)
  }

  // Stage 4: rebase every change onto its normal-form parents, so a change
  // that does not require one of higher intent ends up below or beside it.
  // A coupling (v requires u of higher intent) is refused until the user
  // reclassifies v, pins it, or extracts a seam; reclassifying raises v's
  // intent to the highest it requires. A seam still to be extracted at
  // stage 3 is refused too. Rebasing a change marked "conflict" conflicts.
  pure def propose4(r: Repo, d: Decisions): Proposal = {
    val n = need(r)
    val coupled = couplings(r, n).map(e => e._2)
    val open = coupled.filter(v => not(decided(d, ("couple", v))))
    val moves = scope(r).filter(v => r.changes.get(v).parents != normalParents(n, v))
    {
      acts: tag("rebase", moves).union(tag("relabel", coupled.filter(v => choice(d, ("couple", v)) == "reclassify"))),
      questions: tag("couple", open),
      refusals: tag("coupled", open).union(tag("seam", coupled.filter(v => choice(d, ("couple", v)) == "seam"))),
      conflicts: moves.filter(v => r.changes.get(v).marks.contains("conflict")),
    }
  }
  // Applying with a conflict (which only the user may) leaves the layer red
  // for stage 5 to fix.
  pure def apply4(r: Repo, d: Decisions): Repo = {
    val n = need(r)
    val p = propose4(r, d)
    val moves = actsOf(p, "rebase")
    val relabel = actsOf(p, "relabel")
    {
      ...r,
      changes: r.changes.keys().mapBy(x => {
        val c = r.changes.get(x)
        {
          ...c,
          parents: if (moves.contains(x)) normalParents(n, x) else c.parents,
          intent: if (relabel.contains(x)) highest(r, n, x) else c.intent,
          marks: if (p.conflicts.contains(x)) c.marks.exclude(Set("conflict")).union(Set("red")) else c.marks,
        }
      }),
    }
  }

  // Stage 5: format every layer; fix a red one only when the user confirms
  // the fixup, and refuse (stop and report) when the user says it is a
  // genuine failure. It never loops.
  pure def propose5(r: Repo, d: Decisions): Proposal = {
    val red = marked(r, "red")
    {
      ...NOTHING,
      acts: tag("fix", marked(r, "unformatted")).union(tag("fixup", red.filter(c => choice(d, ("fixup", c)) == "fixup"))),
      questions: tag("fixup", red.filter(c => not(decided(d, ("fixup", c))))),
      refusals: tag("failing", red.filter(c => choice(d, ("fixup", c)) == "report")),
    }
  }
  pure def apply5(r: Repo, d: Decisions): Repo = {
    val p = propose5(r, d)
    unmark(unmark(r, actsOf(p, "fix"), Set("unformatted")), actsOf(p, "fixup"), Set("red"))
  }

  // Stage 6: describe each change once the user approves its description.
  pure def propose6(r: Repo, d: Decisions): Proposal = {
    val bare = marked(r, "undescribed")
    {
      ...NOTHING,
      acts: tag("describe", bare.filter(c => choice(d, ("describe", c)) == "approve")),
      questions: tag("describe", bare.filter(c => not(decided(d, ("describe", c))))),
    }
  }
  pure def apply6(r: Repo, d: Decisions): Repo = unmark(r, actsOf(propose6(r, d), "describe"), Set("undescribed"))

  pure def proposal(k: int, r: Repo, d: Decisions): Proposal =
    if (k == 0) propose0(r)
    else if (k == 1) propose1(r, d)
    else if (k == 2) propose2(r)
    else if (k == 3) propose3(r, d)
    else if (k == 4) propose4(r, d)
    else if (k == 5) propose5(r, d)
    else if (k == 6) propose6(r, d)
    else NOTHING

  pure def applyStage(k: int, r: Repo, d: Decisions): Repo =
    if (k == 0) apply0(r)
    else if (k == 1) apply1(r, d)
    else if (k == 2) apply2(r)
    else if (k == 3) apply3(r, d)
    else if (k == 4) apply4(r, d)
    else if (k == 5) apply5(r, d)
    else if (k == 6) apply6(r, d)
    else r

  // I_k, the invariant applying stage k locks.
  pure def holds(k: int, r: Repo, d: Decisions): bool =
    if (k == 0) clean(r, "unsnapshotted")
    else if (k == 1) and { clean(r, "divergent"), clean(r, "empty"), clean(r, "landed") }
    else if (k == 2) clean(r, "dirtyMerge")
    else if (k == 3) and {
      clean(r, "tangled"),
      scope(r).forall(c => choice(d, ("split", c)) == "split" implies isSplit(r, c)),
    }
    else if (k == 4) {
      val n = need(r)
      and {
        scope(r).forall(v => r.changes.get(v).parents == normalParents(n, v)),
        couplings(r, n).forall(e => choice(d, ("couple", e._2)) == "pin"),
      }
    }
    else if (k == 5) and { clean(r, "unformatted"), clean(r, "red") }
    else clean(r, "undescribed")

  // The starting repository: our changes as given, the precursors not yet
  // created, the fences on trunk. A requirement holds only where the
  // original graph already has u below v (the code builds), and an empty
  // change requires nothing and is required by nothing.
  pure def build(shape: str -> Set[str], intents: str -> int, mess: str -> Set[str], needs: Set[(str, str)]): Repo = {
    val orig = closure(ORIGINAL.map(c => shape.get(c).map(p => (p, c))).flatten(), ORIGINAL.union(Set(TRUNK)))
    val empties = ORIGINAL.filter(c => mess.get(c).contains("empty"))
    {
      changes: IDS.mapBy(x =>
        if (ORIGINAL.contains(x)) { live: true, intent: intents.get(x), parents: shape.get(x), marks: mess.get(x), rewrites: 0 }
        else if (FENCED.contains(x)) { live: true, intent: BEHAVIORAL, parents: Set(TRUNK), marks: Set(), rewrites: 0 }
        else { live: false, intent: STRUCTURAL, parents: Set(), marks: Set(), rewrites: 0 }),
      reqs: needs.filter(e => orig.contains(e) and not(empties.contains(e._1) or empties.contains(e._2))),
    }
  }

  // ---------------------------------------------------------------------
  // The session
  // ---------------------------------------------------------------------

  type Beat =
    | Observe
    | Decide

  type Status =
    | Running
    | Finished
    | Aborted

  // An applied stage: the repository before and after it, the operation it
  // was merged onto (its index in the op log; -1 is the operation the
  // session started on), and its own operation (-1 when it changed nothing,
  // so jj recorded none). `auto` when --auto-safe applied it.
  type Checkpoint = {
    stage: int,
    before: Repo,
    after: Repo,
    base: int,
    op: int,
    auto: bool
  }

  // An operation in the repository's log: "stage" is a stage's integrated
  // operation, "revert" the session taking the operation at `target` back
  // out (the relative restore above), and "foreign" another actor's, which
  // rewrites the fence `fence` or, when that is "", touches nothing of ours.
  type Op = { kind: str, stage: int, target: int, fence: str }

  // The session (jjr's NormalizeSession): the stage and its beat, whether
  // it runs, finished (completed or stopped early) or aborted, the
  // checkpoints of the stages applied and not undone, oldest first, the
  // decision log and how many answers went into it, the stages skipped, and
  // how often the user went back.
  type Session = {
    stage: int,
    beat: Beat,
    status: Status,
    autoSafe: bool,
    checkpoints: List[Checkpoint],
    decisions: Decisions,
    decided: int,
    skipped: Set[int],
    backs: int
  }

  var session: Session
  // The repository as its head operation shows it, and as it was when the
  // session started.
  var repo: Repo
  var start: Repo
  // Every operation since the session started, oldest first, and how many
  // other actors ran.
  var oplog: List[Op]
  var foreignCount: int

  type World = { session: Session, repo: Repo, oplog: List[Op] }

  // Apply the current stage: run its plan as one operation (none when it
  // changes nothing), record the checkpoint, and observe the next stage.
  // Applying stage 6 completes the session.
  pure def commit(w: World, auto: bool): World = {
    val k = w.session.stage
    val after = applyStage(k, w.repo, w.session.decisions)
    val changed = after != w.repo
    val n = w.oplog.length()
    {
      session: {
        ...w.session,
        stage: k + 1,
        beat: Observe,
        status: if (k == 6) Finished else Running,
        checkpoints: w.session.checkpoints.append({
          stage: k,
          before: w.repo,
          after: after,
          base: n - 1,
          op: if (changed) n else -1,
          auto: auto,
        }),
      },
      repo: after,
      oplog: if (changed) w.oplog.append({ kind: "stage", stage: k, target: -1, fence: "" }) else w.oplog,
    }
  }

  // Taking one of the session's operations back out, by the relative
  // restore: our changes go back to what they were before it, and fences
  // keep what foreign operations made of them since. (`jj op restore` at the
  // head would hand back `before` whole.)
  pure def restore(r: Repo, before: Repo): Repo = {
    changes: r.changes.keys().mapBy(x => if (FENCED.contains(x)) r.changes.get(x) else before.changes.get(x)),
    reqs: before.reqs,
  }

  // Undo the newest checkpoint and return to its stage. A stage that
  // changed nothing has no operation to revert. Needs a checkpoint.
  pure def revertNewest(w: World): World = {
    val cps = w.session.checkpoints
    val n = cps.length()
    val cp = cps[n - 1]
    {
      session: {
        ...w.session,
        checkpoints: cps.slice(0, n - 1),
        stage: cp.stage,
        beat: Observe,
        skipped: w.session.skipped.filter(k => k < cp.stage),
      },
      repo: restore(w.repo, cp.before),
      oplog: if (cp.op >= 0) w.oplog.append({ kind: "revert", stage: cp.stage, target: cp.op, fence: "" }) else w.oplog,
    }
  }

  // Undo every checkpoint, newest first.
  pure def abortAll(w: World): World = {
    val undone = w.session.checkpoints.foldl(w, (acc, _cp) => revertNewest(acc))
    { ...undone, session: { ...undone.session, status: Aborted } }
  }

  // --auto-safe: apply stages one after another while each has no question,
  // no refusal and no conflict.
  pure def autoLoop(w: World): World =
    STAGES.fold(w, (acc, _round) =>
      if (acc.session.status != Running) acc
      else if (safe(proposal(acc.session.stage, acc.repo, acc.session.decisions))) commit(acc, true)
      else acc)

  // Extracting a seam for v: record the choice, and that each change v
  // requires of higher intent is to be split, then go back to stage 3,
  // undoing its checkpoint when it is the newest.
  pure def seamBack(w: World, v: str): World = {
    val s = w.session
    val ts = seamTargets(w.repo, v)
    val d = ts.fold(s.decisions.put(("couple", v), "seam"), (acc, u) => acc.put(("split", u), "split"))
    val w1 = { ...w, session: { ...s, decisions: d, decided: s.decided + 1 + ts.size() } }
    val n = s.checkpoints.length()
    val w2 = if (n == 0) w1 else if (s.checkpoints[n - 1].stage == 3) revertNewest(w1) else w1
    { ...w2, session: { ...w2.session, stage: 3, beat: Observe, skipped: w2.session.skipped.filter(k => k < 3) } }
  }

  val now: World = { session: session, repo: repo, oplog: oplog }

  action become(w: World): bool = all {
    session' = w.session,
    repo' = w.repo,
    oplog' = w.oplog,
    start' = start,
    foreignCount' = foreignCount,
  }

  // Start a session on a repository, observing stage 0.
  action begin(r: Repo, auto: bool): bool = all {
    session' = {
      stage: 0,
      beat: Observe,
      status: Running,
      autoSafe: auto,
      checkpoints: [],
      decisions: Map(),
      decided: 0,
      skipped: Set(),
      backs: 0,
    },
    repo' = r,
    start' = r,
    oplog' = [],
    foreignCount' = 0,
  }

  action init = {
    nondet shape = SHAPES.oneOf()
    nondet intents = INTENTS.oneOf()
    nondet mess = MESSES.oneOf()
    nondet needs = NEEDS.powerset().oneOf()
    nondet auto = AUTO.oneOf()
    begin(build(shape, intents, mess, needs), auto)
  }

  // Observe and Propose: read the repository and show the plan. With
  // --auto-safe the session never stops at a safe stage; it applies it.
  action propose = all {
    session.status == Running,
    session.beat == Observe,
    not(session.autoSafe and safe(proposal(session.stage, repo, session.decisions))),
    become({ ...now, session: { ...session, beat: Decide } }),
  }

  // Apply the plan the user reviewed, which must have every question
  // answered and no refusal. Conflicts the user has seen are opted into.
  action apply = all {
    session.status == Running,
    session.beat == Decide,
    ready(proposal(session.stage, repo, session.decisions)),
    become(commit(now, false)),
  }

  // --auto-safe applies what it can, then shows the gate it stopped at.
  action autoRun = all {
    session.status == Running,
    session.autoSafe,
    session.beat == Observe,
    safe(proposal(session.stage, repo, session.decisions)),
    val w = autoLoop(now)
    become(if (w.session.status == Running) { ...w, session: { ...w.session, beat: Decide } } else w),
  }

  // Answer an open question and re-propose; a seam goes back to stage 3.
  action decide(key: (str, str), pick: str): bool = all {
    session.status == Running,
    session.beat == Decide,
    proposal(session.stage, repo, session.decisions).questions.contains(key),
    choices(repo, session.decisions, key).contains(pick),
    become(
      if (key._1 == "couple" and pick == "seam") seamBack(now, key._2)
      else { ...now, session: { ...session, decisions: session.decisions.put(key, pick), decided: session.decided + 1 } }
    ),
  }

  // Defer the stage; it locks nothing.
  action skipStage = all {
    session.status == Running,
    session.skipped.size() < SKIPS,
    become({
      ...now,
      session: {
        ...session,
        skipped: session.skipped.union(Set(session.stage)),
        stage: session.stage + 1,
        beat: Observe,
        status: if (session.stage == 6) Finished else Running,
      },
    }),
  }

  action back = all {
    session.status == Running,
    session.checkpoints.length() > 0,
    session.backs < BACKS,
    val w = revertNewest(now)
    become({ ...w, session: { ...w.session, backs: session.backs + 1 } }),
  }

  action abort = all {
    session.status == Running,
    become(abortAll(now)),
  }

  // Stop early: the repository is as valid as the stages applied make it.
  action stop = all {
    session.status == Running,
    become({ ...now, session: { ...session, status: Finished } }),
  }

  // Another actor's operation, at any time.
  action foreign(f: str): bool = all {
    foreignCount < FOREIGN,
    oplog' = oplog.append({ kind: "foreign", stage: -1, target: -1, fence: f }),
    repo' = if (FENCED.contains(f)) {
      ...repo,
      changes: repo.changes.set(f, { ...repo.changes.get(f), rewrites: repo.changes.get(f).rewrites + 1 }),
    } else repo,
    foreignCount' = foreignCount + 1,
    session' = session,
    start' = start,
  }

  action idle = all {
    session.status != Running,
    become(now),
  }

  action decideAny = {
    nondet key = proposal(session.stage, repo, session.decisions).questions.oneOf()
    nondet pick = choices(repo, session.decisions, key).oneOf()
    decide(key, pick)
  }

  action outside = {
    nondet f = FENCED.union(Set("")).oneOf()
    foreign(f)
  }

  // Grouped so that random simulation moves forward more often than it
  // leaves: each group is equally likely, whatever its size.
  action advance = any { propose, apply, autoRun }
  action steer = any { decideAny, skipStage, back, any { abort, stop } }
  action step = any { advance, steer, outside, idle }

  // ---------------------------------------------------------------------
  // Invariants
  // ---------------------------------------------------------------------

  pure def appliedStages(cps: List[Checkpoint]): Set[int] = cps.foldl(Set(), (s, cp) => s.union(Set(cp.stage)))
  pure def countKind(log: List[Op], kind: str): int = log.foldl(0, (n, op) => if (op.kind == kind) n + 1 else n)
  pure def rewritesBy(log: List[Op], f: str): int =
    log.foldl(0, (n, op) => if (op.kind == "foreign" and op.fence == f) n + 1 else n)
  pure def revertsOf(log: List[Op], i: int): int =
    log.foldl(0, (n, op) => if (op.kind == "revert" and op.target == i) n + 1 else n)
  // Equal in everything the session owns: our changes and the requirements.
  pure def sameOurs(r1: Repo, r2: Repo): bool = and {
    r1.reqs == r2.reqs,
    OURS.forall(c => r1.changes.get(c) == r2.changes.get(c)),
  }
  // The changes that hold content of their own.
  pure def content(r: Repo): Set[str] =
    scope(r).filter(c => r.changes.get(c).marks.intersect(Set("empty", "landed")) == Set())

  // Monotonicity: every stage applied and not undone still holds its
  // invariant, whatever ran since, so later stages preserve I_0..I_k and
  // stopping after any stage leaves a valid repository.
  val AppliedStagesHold = session.checkpoints.indices().forall(i =>
    holds(session.checkpoints[i].stage, repo, session.decisions))

  // Each stage below the current one was applied or skipped, never both,
  // and the checkpoints are in stage order.
  val StagesAccountedFor = session.status != Aborted implies {
    val cps = session.checkpoints
    and {
      appliedStages(cps).union(session.skipped) == 0.to(session.stage - 1),
      appliedStages(cps).intersect(session.skipped) == Set(),
      1.to(cps.length() - 1).forall(i => cps[i - 1].stage < cps[i].stage),
    }
  }

  // Idempotence: applying any stage the user could apply now leaves nothing
  // for that stage to propose.
  val ReproposingAfterApplyIsEmpty = STAGES.forall(k => {
    val p = proposal(k, repo, session.decisions)
    ready(p) implies proposal(k, applyStage(k, repo, session.decisions), session.decisions).acts == Set()
  })

  // Each checkpoint starts where the previous one ended (the first where the
  // session started), and the repository is where the last one ended. So
  // `back` restores exactly the state before the newest stage, and `abort`
  // the state the session started from.
  val CheckpointsChain = {
    val cps = session.checkpoints
    val n = cps.length()
    and {
      0.to(n - 1).forall(i => sameOurs(cps[i].before, if (i == 0) start else cps[i - 1].after)),
      sameOurs(repo, if (n == 0) start else cps[n - 1].after),
    }
  }

  // Abort leaves no effect of the session behind.
  val AbortUndoesEverything = session.status == Aborted implies and {
    session.checkpoints.length() == 0,
    sameOurs(repo, start),
  }

  // No stage touches a fence; only foreign operations rewrite fences, and
  // every one of their effects stays, through back and abort too. Every
  // foreign operation stays in the log.
  val FencesUntouched = session.checkpoints.indices().forall(i => {
    val cp = session.checkpoints[i]
    FENCED.forall(f => cp.after.changes.get(f) == cp.before.changes.get(f))
  })
  val ForeignEffectsKept = and {
    FENCED.forall(f => repo.changes.get(f) == { ...start.changes.get(f), rewrites: rewritesBy(oplog, f) }),
    countKind(oplog, "foreign") == foreignCount,
  }

  // Undo is surgical: a revert undoes an earlier operation of the session's
  // own, at most once, and the checkpoints name exactly the stage operations
  // not reverted. So `back` pops exactly one checkpoint.
  val UndoIsSurgical = {
    val cps = session.checkpoints
    val named = cps.foldl(Set(), (s, cp) => if (cp.op >= 0) s.union(Set(cp.op)) else s)
    and {
      oplog.indices().forall(j => if (oplog[j].kind == "revert") and {
        oplog[j].target < j,
        oplog[oplog[j].target].kind == "stage",
      } else true),
      oplog.indices().forall(i => revertsOf(oplog, i) <= 1),
      oplog.indices().forall(i => oplog[i].kind == "stage" implies (named.contains(i) iff revertsOf(oplog, i) == 0)),
      cps.indices().forall(i => if (cps[i].op >= 0) and {
        oplog[cps[i].op].kind == "stage",
        oplog[cps[i].op].stage == cps[i].stage,
        cps[i].base < cps[i].op,
      } else true),
    }
  }

  // The decision log only grows: back, seams and abort keep every answer.
  val DecisionsPersist = session.decisions.keys().size() == session.decided

  // No silent relabeling: a change's intent differs from its original only
  // when the user chose to reclassify it; precursors are structural.
  val NoSilentRelabel = and {
    ORIGINAL.forall(c => repo.changes.get(c).intent != start.changes.get(c).intent
      implies choice(session.decisions, ("couple", c)) == "reclassify"),
    PIECES.forall(p => repo.changes.get(p).live implies repo.changes.get(p).intent == STRUCTURAL),
  }

  // Splitting is defect-driven and confirmed: a precursor exists only for a
  // change the user chose to split, which stays live with its id and needs
  // the precursor below it.
  val SplitsAreConfirmed = PIECE.keys().forall(c => {
    val p = PIECE.get(c)
    repo.changes.get(p).live implies and {
      choice(session.decisions, ("split", c)) == "split",
      repo.changes.get(c).live,
      repo.reqs.contains((p, c)),
      ancestry(repo).contains((p, c)),
    }
  })

  // No oscillation: no applied stage removes a change that holds content
  // (only empty changes and landed copies go), so pieces are never merged
  // back, and the number of changes with content never drops.
  val NoOscillation = session.checkpoints.indices().forall(i => {
    val cp = session.checkpoints[i]
    and {
      content(cp.before).subseteq(scope(cp.after)),
      content(cp.after).size() >= content(cp.before).size(),
    }
  })

  // Unsnapshotted work is never abandoned.
  val UnsnapshottedWorkKept = session.checkpoints.indices().forall(i => {
    val cp = session.checkpoints[i]
    marked(cp.before, "unsnapshotted").subseteq(scope(cp.after))
  })

  // Stage 4 never invents an edge (so it never linearizes parallel arms),
  // and every requirement holds after it.
  val Stage4KeepsOnlyRequiredEdges = session.checkpoints.indices().forall(i => {
    val cp = session.checkpoints[i]
    cp.stage == 4 implies {
      val n = need(cp.after)
      and {
        scope(cp.after).forall(v => cp.after.changes.get(v).parents.forall(p => p == TRUNK or n.contains((p, v)))),
        n.subseteq(ancestry(cp.after)),
      }
    }
  })

  // Every applied stage had every question answered and no refusal, and
  // --auto-safe applied only stages that also had no conflict.
  val AppliedOnlyWhenReady = session.checkpoints.indices().forall(i => {
    val cp = session.checkpoints[i]
    val p = proposal(cp.stage, cp.before, session.decisions)
    and {
      ready(p),
      cp.auto implies (session.autoSafe and p.conflicts == Set()),
    }
  })

  val Invariants = and {
    AppliedStagesHold,
    StagesAccountedFor,
    ReproposingAfterApplyIsEmpty,
    CheckpointsChain,
    AbortUndoesEverything,
    FencesUntouched,
    ForeignEffectsKept,
    UndoIsSurgical,
    DecisionsPersist,
    NoSilentRelabel,
    SplitsAreConfirmed,
    NoOscillation,
    UnsnapshottedWorkKept,
    Stage4KeepsOnlyRequiredEdges,
    AppliedOnlyWhenReady,
  }

  // Witnesses. Each is false in some reachable state, which shows the
  // invariants above are not vacuous; the checks expect simulation to find a
  // state that violates every one of them.
  // Some session applies all seven stages.
  val WitnessNeverAppliesAll = session.checkpoints.length() < 7
  // Some session goes back.
  val WitnessNeverGoesBack = session.backs == 0
  // Some session aborts after a stage that changed the repository.
  val WitnessNeverAbortsWork = not(session.status == Aborted and countKind(oplog, "revert") > 0)
  // Some session reaches stage 4 and it refuses a coupled change.
  val WitnessNeverRefusesCoupling = not(and {
    session.status == Running,
    session.stage == 4,
    session.beat == Decide,
    proposal(4, repo, session.decisions).refusals.exists(e => e._1 == "coupled"),
  })
  // With --auto-safe, some session applies a stage on its own and then
  // pauses at a gate.
  val WitnessAutoNeverPauses = not(and {
    session.autoSafe,
    session.status == Running,
    session.beat == Decide,
    session.checkpoints.indices().exists(i => session.checkpoints[i].auto),
    not(safe(proposal(session.stage, repo, session.decisions))),
  })
  // A foreign operation rewrites a fence after one of the session's
  // operations, which back or abort then reverts.
  val WitnessForeignNeverOutlivesUndo = not(oplog.indices().exists(k =>
    if (oplog[k].kind == "revert") oplog.indices().exists(j => and {
      oplog[k].target < j,
      j < k,
      oplog[j].kind == "foreign",
      oplog[j].fence != "",
    }) else false))
  // Some session splits a tangled change, and some extracts a seam.
  val WitnessNeverSplits = PIECES.forall(p => not(repo.changes.get(p).live))
  val WitnessNeverSeams = not(repo.reqs.exists(e =>
    if (PIECES.contains(e._1)) and {
      OWNER.get(e._1) != e._2,
      choice(session.decisions, ("couple", e._2)) == "seam",
    } else false))
  // Some session reclassifies a change, and some pins a coupling in an
  // applied stage 4.
  val WitnessNeverReclassifies = ORIGINAL.forall(c => repo.changes.get(c).intent == start.changes.get(c).intent)
  val WitnessNeverPins = not(and {
    appliedStages(session.checkpoints).contains(4),
    couplings(repo, need(repo)) != Set(),
  })
  // Some session skips a stage and applies a later one.
  val WitnessNeverSkipsAhead = not(session.skipped.exists(k =>
    session.checkpoints.indices().exists(i => session.checkpoints[i].stage > k)))
  // Some session abandons a change, and some refuses to abandon a change
  // whose working copy has unsnapshotted edits.
  val WitnessNeverAbandons = ORIGINAL.forall(c => repo.changes.get(c).live)
  val WitnessNeverProtectsUnsnapshotted = not(and {
    session.status == Running,
    session.beat == Decide,
    proposal(session.stage, repo, session.decisions).refusals.exists(e => e._1 == "unsnapshotted"),
  })
  // Some user applies stage 4 knowing it conflicts.
  val WitnessNeverOptsIntoConflicts = not(session.checkpoints.indices().exists(i => {
    val cp = session.checkpoints[i]
    cp.stage == 4 and proposal(4, cp.before, session.decisions).conflicts != Set()
  }))
}

// Deterministic sessions on three changes: a (behavioral) on trunk, b
// (structural) on a, and c (activation) on b, beside f, the change of a
// foreign live workspace.
module SessionExamples {
  import Session(
    CHANGES = ["a", "b", "c"],
    PIECE = Map("a" -> "a~p", "b" -> "b~p", "c" -> "c~p"),
    FENCED = Set("f"),
    SHAPES = Set(Map("a" -> Set("trunk"), "b" -> Set("a"), "c" -> Set("b"))),
    INTENTS = Set(Map("a" -> 1, "b" -> 0, "c" -> 2)),
    MESSES = Set(Map("a" -> Set(), "b" -> Set(), "c" -> Set())),
    NEEDS = Set(("a", "b"), ("b", "c")),
    AUTO = Set(false),
    FOREIGN = 2,
    BACKS = 2,
    SKIPS = 7
  ).*

  pure val stack: str -> Set[str] = Map("a" -> Set(TRUNK), "b" -> Set("a"), "c" -> Set("b"))
  pure val intents: str -> int = Map("a" -> BEHAVIORAL, "b" -> STRUCTURAL, "c" -> ACTIVATION)
  pure def mess(a: Set[str], b: Set[str], c: Set[str]): str -> Set[str] = Map("a" -> a, "b" -> b, "c" -> c)
  pure val tidy: str -> Set[str] = mess(Set(), Set(), Set())

  def plan(k: int): Proposal = proposal(k, repo, session.decisions)

  // b, structural, does not need a, behavioral: stage 4 moves b beside a,
  // onto trunk, and c, which needs both, becomes their join. No question.
  pure val independent: Repo = build(stack, intents, tidy, Set(("a", "c"), ("b", "c")))

  run independentStructureSinksTest =
    begin(independent, false)
      .then(4.reps(_i => propose.then(apply)))
      .then(propose)
      .expect(and {
        session.stage == 4,
        plan(4).questions == Set(),
        plan(4).acts == Set(("rebase", "b"), ("rebase", "c")),
      })
      .then(apply)
      .expect(and {
        repo.changes.get("a").parents == Set(TRUNK),
        repo.changes.get("b").parents == Set(TRUNK),
        repo.changes.get("c").parents == Set("a", "b"),
        repo.changes.get("b").intent == STRUCTURAL,
        Invariants,
      })

  // b, structural, needs a, behavioral: stage 4 refuses and asks; apply
  // stays disabled until the user answers, and b becomes behavioral only
  // because the user said so.
  pure val coupled: Repo = build(stack, intents, tidy, Set(("a", "b"), ("b", "c")))

  run coupledStructureIsRefusedTest =
    begin(coupled, false)
      .then(4.reps(_i => propose.then(apply)))
      .then(propose)
      .expect(and {
        plan(4).refusals == Set(("coupled", "b")),
        plan(4).questions == Set(("couple", "b")),
        not(ready(plan(4))),
        choices(repo, session.decisions, ("couple", "b")) == Set("reclassify", "pin", "seam"),
        repo.changes.get("b").intent == STRUCTURAL,
      })
      .then(decide(("couple", "b"), "reclassify"))
      .expect(and { ready(plan(4)), plan(4).acts == Set(("relabel", "b")) })
      .then(apply)
      .expect(and {
        repo.changes.get("b").intent == BEHAVIORAL,
        repo.changes.get("b").parents == Set("a"),
        Invariants,
      })

  // Pinning keeps b structural above a; stage 4's invariant excuses it.
  run pinnedCouplingStaysTest =
    begin(coupled, false)
      .then(4.reps(_i => propose.then(apply)))
      .then(propose)
      .then(decide(("couple", "b"), "pin"))
      .then(apply)
      .expect(and {
        repo.changes.get("b").intent == STRUCTURAL,
        repo.changes.get("b").parents == Set("a"),
        holds(4, repo, session.decisions),
        Invariants,
      })

  // Extracting a seam goes back to stage 3, undoing its checkpoint; stage
  // 3 then splits a structural precursor off a without asking again, b
  // needs that precursor instead of a, and stage 4 moves b onto it.
  run seamGoesBackToStage3Test =
    begin(coupled, false)
      .then(4.reps(_i => propose.then(apply)))
      .then(propose)
      .then(decide(("couple", "b"), "seam"))
      .expect(and {
        session.stage == 3,
        session.beat == Observe,
        session.checkpoints.length() == 3,
        session.decisions.get(("split", "a")) == "split",
        plan(3).questions == Set(),
        plan(3).acts == Set(("split", "a")),
      })
      .then(propose)
      .then(apply)
      .then(propose)
      .expect(and {
        repo.changes.get("a~p").live,
        repo.changes.get("a").parents == Set("a~p"),
        repo.reqs.contains(("a~p", "b")),
        not(repo.reqs.contains(("a", "b"))),
        plan(4).refusals == Set(),
        plan(4).questions == Set(),
      })
      .then(apply)
      .expect(and {
        repo.changes.get("b").parents == Set("a~p"),
        repo.changes.get("b").intent == STRUCTURAL,
        repo.changes.get("a").intent == BEHAVIORAL,
        Invariants,
      })

  // a is tangled. The user splits it; back undoes only that stage, keeps
  // the answer, and re-applying splits it again without asking.
  pure val tangledRepo: Repo = build(stack, intents, mess(Set("tangled"), Set(), Set()), Set(("b", "c")))

  run backKeepsDecisionsTest =
    begin(tangledRepo, false)
      .then(3.reps(_i => propose.then(apply)))
      .then(propose)
      .expect(plan(3).questions == Set(("split", "a")))
      .then(decide(("split", "a"), "split"))
      .then(apply)
      .expect(and {
        session.stage == 4,
        repo.changes.get("a~p").live,
        repo.changes.get("a").parents == Set("a~p"),
        repo.changes.get("a~p").parents == Set(TRUNK),
        oplog.length() == 1,
      })
      .then(back)
      .expect(and {
        session.stage == 3,
        session.checkpoints.length() == 3,
        not(repo.changes.get("a~p").live),
        session.decisions.get(("split", "a")) == "split",
        oplog == [
          { kind: "stage", stage: 3, target: -1, fence: "" },
          { kind: "revert", stage: 3, target: 0, fence: "" },
        ],
        plan(3).questions == Set(),
        Invariants,
      })
      .then(propose)
      .then(apply)
      .expect(and { repo.changes.get("a~p").live, Invariants })

  // Three stages change the repository; another workspace rewrites f and
  // snapshots its working copy; abort reverts the three stages, newest
  // first, and both foreign operations keep their effect.
  pure val messy: Repo =
    build(stack, intents, mess(Set("divergent"), Set("dirtyMerge"), Set("unsnapshotted")), Set(("a", "b")))

  run abortKeepsForeignWorkTest =
    begin(messy, false)
      .then(3.reps(_i => propose.then(apply)))
      .then(foreign("f"))
      .then(foreign(""))
      .then(abort)
      .expect(and {
        session.status == Aborted,
        sameOurs(repo, start),
        repo.changes.get("f").rewrites == 1,
        oplog.length() == 8,
        oplog.slice(5, 8).foldl([], (l, op) => l.append(op.target)) == [2, 1, 0],
        countKind(oplog, "foreign") == 2,
        Invariants,
      })

  // --auto-safe applies stages 0 to 2 on its own and pauses at stage 3's
  // question.
  run autoSafeStopsAtFirstGateTest =
    begin(tangledRepo, true)
      .then(autoRun)
      .expect(and {
        session.stage == 3,
        session.beat == Decide,
        session.checkpoints.length() == 3,
        session.checkpoints.indices().forall(i => session.checkpoints[i].auto),
        plan(3).questions == Set(("split", "a")),
        Invariants,
      })

  // c is empty in its commit, but its working copy has edits on disk. With
  // stage 0 skipped, stage 1 refuses to abandon it; with stage 0 applied,
  // the snapshot gives c content and stage 1 leaves it alone.
  pure val dirtyEmpty: Repo = build(stack, intents, mess(Set(), Set(), Set("unsnapshotted", "empty")), Set(("a", "b")))

  run unsnapshottedWorkIsNeverAbandonedTest =
    begin(dirtyEmpty, false)
      .then(skipStage)
      .then(propose)
      .expect(and {
        session.stage == 1,
        plan(1).refusals == Set(("unsnapshotted", "c")),
        not(ready(plan(1))),
      })

  run snapshotComesBeforeEmptinessTest =
    begin(dirtyEmpty, false)
      .then(propose)
      .then(apply)
      .then(propose)
      .expect(and {
        plan(1).acts == Set(),
        repo.changes.get("c").live,
        repo.changes.get("c").marks == Set(),
        Invariants,
      })

  // Rebasing c would conflict: --auto-safe stops at stage 4, the user
  // applies it anyway, and stage 5 asks to fix the red layer.
  pure val conflicting: Repo = build(stack, intents, mess(Set(), Set(), Set("conflict")), Set(("a", "c")))

  run autoSafeLeavesConflictsToTheUserTest =
    begin(conflicting, true)
      .then(autoRun)
      .expect(and {
        session.stage == 4,
        session.beat == Decide,
        plan(4).conflicts == Set("c"),
        ready(plan(4)),
        not(safe(plan(4))),
      })
      .then(apply)
      .then(propose)
      .expect(and {
        repo.changes.get("c").parents == Set("a"),
        repo.changes.get("c").marks == Set("red"),
        plan(5).questions == Set(("fixup", "c")),
      })
      .then(decide(("fixup", "c"), "fixup"))
      .then(apply)
      .expect(and { repo.changes.get("c").marks == Set(), Invariants })
}

// A small instance TLC explores exhaustively: a behavioral change a under a
// tangled, undescribed structural change b that may need it, beside one
// fence; one foreign operation, one back, at most one stage skipped at a
// time, with and without --auto-safe. About 173,000 distinct states.
module SessionBounded {
  import Session(
    CHANGES = ["a", "b"],
    PIECE = Map("a" -> "a~p", "b" -> "b~p"),
    FENCED = Set("f"),
    SHAPES = Set(Map("a" -> Set("trunk"), "b" -> Set("a"))),
    INTENTS = Set(Map("a" -> 1, "b" -> 0)),
    MESSES = Set(Map("a" -> Set("divergent"), "b" -> Set("tangled", "undescribed"))),
    NEEDS = Set(("a", "b")),
    AUTO = Set(false, true),
    FOREIGN = 1,
    BACKS = 1,
    SKIPS = 1
  ).*
}

// A wider instance for random simulation: three changes in five shapes, any
// intents, any requirements the shape allows, and one defect (or a dirty
// empty working copy, or none) per change.
module SessionWide {
  import Session(
    CHANGES = ["a", "b", "c"],
    PIECE = Map("a" -> "a~p", "b" -> "b~p", "c" -> "c~p"),
    FENCED = Set("f"),
    SHAPES = Set(
      Map("a" -> Set("trunk"), "b" -> Set("a"), "c" -> Set("b")),
      Map("a" -> Set("trunk"), "b" -> Set("trunk"), "c" -> Set("a", "b")),
      Map("a" -> Set("trunk"), "b" -> Set("a"), "c" -> Set("a")),
      Map("a" -> Set("trunk"), "b" -> Set("trunk"), "c" -> Set("b")),
      Map("a" -> Set("trunk"), "b" -> Set("a"), "c" -> Set("a", "b"))
    ),
    INTENTS = Set("a", "b", "c").setOfMaps(Set(0, 1, 2)),
    MESSES = Set("a", "b", "c").setOfMaps(Set(
      Set(),
      Set("unsnapshotted"),
      Set("unsnapshotted", "empty"),
      Set("divergent"),
      Set("empty"),
      Set("landed"),
      Set("dirtyMerge"),
      Set("tangled"),
      Set("conflict"),
      Set("unformatted"),
      Set("red"),
      Set("undescribed")
    )),
    NEEDS = Set(("a", "b"), ("a", "c"), ("b", "c")),
    AUTO = Set(false, true),
    FOREIGN = 2,
    BACKS = 2,
    SKIPS = 7
  ).*
}
