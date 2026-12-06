import { describe, expect, test } from "bun:test"
import { planResult, prose, stepResult, versions } from "./tools"

// The tools' own words, as jj-graph mcp answered them (crates/jj-graph/src/mcp.rs).
const GRAPH = "\n\nrepo /r\nrevset builtin_log()\nDRY RUN: 1 step(s) on operation 1ca94102bf13.\n\n@ working copy"

describe("a dry-run step", () => {
  test("names the step, keeps jj's output, and pulls out the guardrails' warnings", () => {
    const result = stepResult(
      "Step 1: jj bookmark set ship-it -r yqpqwykp --allow-backwards\n" +
        "Created 1 bookmarks pointing to yqpqwykp 87441c68 feature-parser ship-it | Tokenize input before parsing\n" +
        "warning [PublishingGate]: Not verified yet: yyqyuwmz, yqpqwykp. Formatting, build and test results are unknown." +
        GRAPH,
    )
    expect(result.step).toBe("jj bookmark set ship-it -r yqpqwykp --allow-backwards")
    expect(result.message).toBe(result.step!)
    expect(result.output).toBe("Created 1 bookmarks pointing to yqpqwykp 87441c68 feature-parser ship-it | Tokenize input before parsing")
    expect(result.warnings).toEqual(["[PublishingGate] Not verified yet: yyqyuwmz, yqpqwykp. Formatting, build and test results are unknown."])
  })

  test("says when nothing changed", () => {
    const result = stepResult("Nothing changed: the repository or plan already has this effect, so no step was added." + GRAPH)
    expect(result.step).toBeUndefined()
    expect(result.message).toStartWith("Nothing changed")
    expect(result.warnings).toEqual([])
  })

  test("keeps every line of jj's output, not the graph after it", () => {
    const result = stepResult(
      'Step 2: jj split -r ywqukrqx -m scratch "root-file:\\"scratch.txt\\""\n' +
        "Warning: All changes have been selected, so the original revision will become empty.\n" +
        "Selected changes : ywqukrqx 0e05db2a scratch\nRemaining changes: mnmxmlxo 28f33260 (empty) (no description set)" +
        GRAPH,
    )
    expect(result.output.split("\n")).toHaveLength(3)
    expect(result.output).not.toContain("repo /r")
  })
})

describe("the plan", () => {
  test("an apply names the operations that undo it", () => {
    const result = planResult(
      'Applied 2 step(s). To undo the whole apply, call undo_apply with op "7bb5b30fe964528" and before "1ca94102bf13".\n' +
        "Operations other workspaces ran meanwhile were kept: jj merged them with the plan.\n" +
        "Attempted recovery, but the working copy is not stale." +
        GRAPH,
    )
    expect(result).toEqual({
      message: "Applied 2 steps to the repository.",
      undo: { op: "7bb5b30fe964528", before: "1ca94102bf13" },
      applied: 2,
    })
  })

  test("an apply merged with several operations at once cannot be undone on its own", () => {
    const result = planResult(
      "Applied 1 step(s) as operation 7bb5b30fe964528. jj merged it with several concurrent operations at once, so undo_apply cannot take it back out on its own; see op_log." +
        GRAPH,
    )
    expect(result).toEqual({ message: "Applied 1 step to the repository.", applied: 1 })
  })

  test("undo, redo and discard say what they did", () => {
    expect(planResult("Undid 1 step(s)." + GRAPH)).toEqual({ message: "Undid 1 step(s)." })
    expect(planResult("Discarded the plan." + GRAPH).message).toBe("Discarded the plan.")
    expect(prose("Restored the repository to operation 7bb5b30fe964.\n\nrepo /r")).toBe("Restored the repository to operation 7bb5b30fe964.")
  })
})

describe("a change's versions", () => {
  test("one per line, newest first, with the operation that made each", () => {
    expect(
      versions(
        "1. 87441c68a031 2026-11-24T20:36:34.372-06:00 Tokenize input before parsing ← describe commit fbebc14b35eb58ce\n" +
          "2. fbebc14b35eb 2026-11-24T20:36:34.364-06:00 (no description) ← snapshot working copy\n" +
          "3. 65357950c1e6 2026-11-24T20:36:34.329-06:00 Use ← arrows ← new empty commit\n" +
          "4. 0123456789ab 2026-11-24T20:36:34.329-06:00 made outside jj",
      ),
    ).toEqual([
      { commit: "87441c68a031", time: "2026-11-24T20:36:34.372-06:00", description: "Tokenize input before parsing", operation: "describe commit fbebc14b35eb58ce" },
      { commit: "fbebc14b35eb", time: "2026-11-24T20:36:34.364-06:00", description: "(no description)", operation: "snapshot working copy" },
      { commit: "65357950c1e6", time: "2026-11-24T20:36:34.329-06:00", description: "Use ← arrows", operation: "new empty commit" },
      { commit: "0123456789ab", time: "2026-11-24T20:36:34.329-06:00", description: "made outside jj" },
    ])
  })
})
