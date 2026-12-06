// Applying a plan as one operation beside other workspaces, so that no
// workspace ever sees half of it and no one else's work is ever lost.
//
// jj-shape (src/integrate.rs) and jj-graph (crates/jj-graph/src/integrate.rs)
// run each plan command on the operation the previous command produced, with
// `--at-op` and `--no-integrate-operation`, so the commands build a detached
// chain of operations that nothing else sees. They then check the chain's
// last operation (the graph is the plan's target, no change gained a
// conflict, anchors and working copies keep their trees, every change keeps
// its own diff) and only then integrate it with `jj op integrate`.
//
// Other workspaces and agents keep running operations meanwhile. What
// matters is whether one touched the plan's *cone*: the commits the plan
// rewrites or abandons, their parents and children, the parents of the
// commits it makes, trunk(), and the bookmarks on any of them or that it
// moves. Here a foreign operation is "unrelated" (it left the cone alone,
// such as another workspace's snapshot) or "related" (it touched the cone).
//
// - Before integrating, the cone is checked: a related operation since the
//   plan's base makes the plan stale (jj-shape stops, jj-graph replays the
//   plan on the new head); unrelated ones are no reason to stop, and
//   `jj op integrate` merges them with the plan.
// - A foreign operation can still land between the cone check and the
//   integration. When it is related, jj's merge of it with the plan comes
//   out wrong (a change divergent, the racer's new commit rebased by the
//   plan). That is detected after integrating, and the plan is taken back
//   out by restoring the racer's operation on top of the merge, which keeps
//   the racer's work. (Reverting the plan's own operations with
//   `jj op revert`, the earlier protocol, can leave the change divergent;
//   `jj op restore` of the plan's base would also rewind every unrelated
//   operation since.)
// - Later, a person may undo the plan the same way: the operation it was
//   merged onto is restored on top of its integration and merged with
//   everything since. When related work made since would make that merge
//   come out divergent, the undo is itself taken back out.
module Apply {
  // The plan's length, and how many foreign operations may land meanwhile.
  const STEPS: int
  const FOREIGN: int

  type Phase =
    | Running
    | Checked
    | ConeChecked
    | Integrated
    | TakenOut
    | Undone
    | Stale
    | Abandoned

  // The operations the repository shows, oldest first: "plan" is the
  // plan's integration, "takeout" and "undo" restores on top of it, "redo"
  // an undo taken back out, and "related" and "unrelated" anyone else's.
  var visible: List[str]
  // Commands run on the detached chain, and whether every one succeeded.
  var chain: int
  var commandsOk: bool
  // Whether the check of the chain's last operation passed.
  var checkOk: bool
  // The length of `visible` when the cone was checked and when the plan
  // was integrated (-1 before).
  var coneAt: int
  var planAt: int
  // Whether the plan's effect is part of the repository's view.
  var planInView: bool
  // Whether the merge of the plan with a racing operation came out wrong
  // and has not been taken back out yet.
  var wrong: bool
  var phase: Phase
  var foreignCount: int

  pure def count(l: List[str], x: str): int = l.foldl(0, (n, y) => if (y == x) n + 1 else n)

  // Occurrences of `x` in `l` from index `first` (inclusive) to `last` (exclusive).
  pure def countIn(l: List[str], x: str, first: int, last: int): int =
    if (first < 0 or last <= first) 0 else count(l.slice(first, last), x)

  pure def foreignIn(l: List[str]): int = count(l, "related") + count(l, "unrelated")

  // Related operations that raced the integration: after the cone check,
  // before the plan.
  val relatedRaced = countIn(visible, "related", coneAt, planAt)

  // Related operations after the plan was integrated, built on top of it.
  val relatedSince = if (planAt < 0) 0 else countIn(visible, "related", planAt, visible.length())

  action init = all {
    visible' = [],
    chain' = 0,
    commandsOk' = true,
    checkOk' = false,
    coneAt' = -1,
    planAt' = -1,
    planInView' = false,
    wrong' = false,
    phase' = Running,
    foreignCount' = 0,
  }

  // One command on the detached chain; jj may refuse it.
  action runCommand = {
    nondet ok = Set(true, false).oneOf()
    all {
      phase == Running,
      chain < STEPS,
      chain' = chain + 1,
      commandsOk' = ok,
      phase' = if (ok) Running else Abandoned,
      visible' = visible,
      checkOk' = checkOk,
      coneAt' = coneAt,
      planAt' = planAt,
      planInView' = planInView,
      wrong' = wrong,
      foreignCount' = foreignCount,
    }
  }

  // Check the chain's last operation.
  action check = {
    nondet ok = Set(true, false).oneOf()
    all {
      phase == Running,
      chain == STEPS,
      checkOk' = ok,
      phase' = if (ok) Checked else Abandoned,
      visible' = visible,
      chain' = chain,
      commandsOk' = commandsOk,
      coneAt' = coneAt,
      planAt' = planAt,
      planInView' = planInView,
      wrong' = wrong,
      foreignCount' = foreignCount,
    }
  }

  // Integrate only while every operation since the base left the cone alone.
  action checkCone = all {
    phase == Checked,
    coneAt' = visible.length(),
    phase' = if (count(visible, "related") == 0) ConeChecked else Stale,
    visible' = visible,
    chain' = chain,
    commandsOk' = commandsOk,
    checkOk' = checkOk,
    planAt' = planAt,
    planInView' = planInView,
    wrong' = wrong,
    foreignCount' = foreignCount,
  }

  // `jj op integrate`: merges the plan with every operation that landed,
  // which comes out wrong when a related one raced the cone check.
  action integrate = all {
    phase == ConeChecked,
    visible' = visible.append("plan"),
    planAt' = visible.length(),
    planInView' = true,
    wrong' = countIn(visible, "related", coneAt, visible.length()) > 0,
    phase' = Integrated,
    chain' = chain,
    commandsOk' = commandsOk,
    checkOk' = checkOk,
    coneAt' = coneAt,
    foreignCount' = foreignCount,
  }

  // A merge that came out wrong: restore the racing operation on top of it.
  action takeOut = all {
    phase == Integrated,
    wrong,
    visible' = visible.append("takeout"),
    planInView' = false,
    wrong' = false,
    phase' = TakenOut,
    chain' = chain,
    commandsOk' = commandsOk,
    checkOk' = checkOk,
    coneAt' = coneAt,
    planAt' = planAt,
    foreignCount' = foreignCount,
  }

  // A person undoes the plan: restore the operation it was merged onto, on
  // top of it, merged with everything since. Related work made since may
  // make that merge divergent, and then the undo is taken back out.
  action undo = {
    nondet diverges = (if (relatedSince > 0) Set(true, false) else Set(false)).oneOf()
    all {
      phase == Integrated,
      not(wrong),
      // Once is enough to model; a person may try again.
      count(visible, "undo") == 0,
      visible' = if (diverges) visible.concat(["undo", "redo"]) else visible.append("undo"),
      planInView' = diverges,
      phase' = if (diverges) Integrated else Undone,
      wrong' = wrong,
      chain' = chain,
      commandsOk' = commandsOk,
      checkOk' = checkOk,
      coneAt' = coneAt,
      planAt' = planAt,
      foreignCount' = foreignCount,
    }
  }

  // Anyone else may run an operation at any time, related to the plan's
  // cone or not.
  action foreign = {
    nondet kind = Set("related", "unrelated").oneOf()
    all {
      foreignCount < FOREIGN,
      visible' = visible.append(kind),
      foreignCount' = foreignCount + 1,
      chain' = chain,
      commandsOk' = commandsOk,
      checkOk' = checkOk,
      coneAt' = coneAt,
      planAt' = planAt,
      planInView' = planInView,
      wrong' = wrong,
      phase' = phase,
    }
  }

  action idle = all {
    visible' = visible,
    chain' = chain,
    commandsOk' = commandsOk,
    checkOk' = checkOk,
    coneAt' = coneAt,
    planAt' = planAt,
    planInView' = planInView,
    wrong' = wrong,
    phase' = phase,
    foreignCount' = foreignCount,
  }

  action step = any { runCommand, check, checkCone, integrate, takeOut, undo, foreign, idle }

  // The plan shows up at most once, whole, and only after every command and
  // the check passed, and only while no related operation had landed.
  val PlanAppearsWhole = count(visible, "plan") <= 1
  val OnlyCheckedPlansLand = count(visible, "plan") == 1 implies and {
    chain == STEPS,
    commandsOk,
    checkOk,
    coneAt >= 0,
    countIn(visible, "related", 0, coneAt) == 0,
  }
  // A plan that fails, or finds its cone moved, leaves no trace.
  val StopsLeaveNoTrace = (phase == Abandoned or phase == Stale) implies and {
    count(visible, "plan") == 0,
    not(planInView),
  }
  // Foreign operations are never lost: every one stays in the log, and
  // nothing the protocol runs (an integration, a take-out, an undo) is a
  // rewind of the whole repository.
  val ForeignWorkKept = foreignIn(visible) == foreignCount
  // The plan's effect stays only when it was not merged with a related
  // operation that raced it; one that was is pending its take-out.
  val NoWrongMergeKept = (planInView and not(wrong)) implies relatedRaced == 0
  val WrongOnlyFromRace = wrong implies (phase == Integrated and relatedRaced > 0)
  // A take-out or an undo removes the plan, and only the plan.
  val TakeOutsRemoveThePlan = (phase == TakenOut or phase == Undone) implies not(planInView)
  val TakeOutsOnlyOwnPlan = and {
    count(visible, "takeout") <= count(visible, "plan"),
    count(visible, "undo") <= count(visible, "plan") + count(visible, "redo"),
  }

  val Invariants = and {
    PlanAppearsWhole,
    OnlyCheckedPlansLand,
    StopsLeaveNoTrace,
    ForeignWorkKept,
    NoWrongMergeKept,
    WrongOnlyFromRace,
    TakeOutsRemoveThePlan,
    TakeOutsOnlyOwnPlan,
  }

  // Each must be violated by some run, or the invariants that guard those
  // situations would pass vacuously.
  val WitnessNeverStale = phase != Stale
  val WitnessNeverTakesOut = phase != TakenOut
  val WitnessNeverUndoes = phase != Undone
  val WitnessNeverMergesBesideUnrelated =
    not(planInView and not(wrong) and countIn(visible, "unrelated", 0, planAt) > 0)
  val WitnessNeverUndoesOverRelatedWork = not(phase == Undone and relatedSince > 0)

  // Liveness: with fair scheduling of the protocol's own steps, every run
  // settles, and a merge that came out wrong is always taken back out.
  temporal Settles = (
    weakFair(runCommand, (visible, chain, commandsOk, checkOk, coneAt, planAt, planInView, wrong, phase, foreignCount))
    and weakFair(check, (visible, chain, commandsOk, checkOk, coneAt, planAt, planInView, wrong, phase, foreignCount))
    and weakFair(checkCone, (visible, chain, commandsOk, checkOk, coneAt, planAt, planInView, wrong, phase, foreignCount))
    and weakFair(integrate, (visible, chain, commandsOk, checkOk, coneAt, planAt, planInView, wrong, phase, foreignCount))
    and weakFair(takeOut, (visible, chain, commandsOk, checkOk, coneAt, planAt, planInView, wrong, phase, foreignCount))
  ) implies eventually(always(not(wrong)) and (
    phase == Integrated or phase == TakenOut or phase == Undone or phase == Stale or phase == Abandoned
  ))
}

// TLC checks every run of a three-command plan.
module ApplyBounded {
  import Apply(STEPS = 3, FOREIGN = 2).*
}

// Simulation and its witnesses: a one-command plan, so that a run of ten
// steps reaches an undo over work made since the plan landed.
module ApplyWide {
  import Apply(STEPS = 1, FOREIGN = 2).*
}
