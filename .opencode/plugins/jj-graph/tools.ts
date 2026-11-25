// What jj-graph's MCP tools answer, as data for the views. The tools answer an
// agent in prose followed by the graph; a person clicking in the desktop app
// needs the step a dry run added, its guardrail warnings, the operation an
// apply can be undone with, and a change's versions. Pure, and tested by
// tools.test.ts against the tools' own wording (crates/jj-graph/src/mcp.rs).

/** What adding one command to the plan did. */
export interface StepResult {
  /** The step as the plan lists it; absent when the command changed nothing. */
  readonly step?: string
  /** jj's own output for the step. */
  readonly output: string
  /** jjr guardrail warnings: `[rule] message`. */
  readonly warnings: readonly string[]
  /** One line for the person: the step, or why there is none. */
  readonly message: string
}

/** What undoing, redoing, discarding or applying did. */
export interface PlanResult {
  readonly message: string
  /** After an apply: the operation `restore` takes to undo the whole apply. */
  readonly undo?: string
  /** After an apply: how many steps became real. */
  readonly applied?: number
}

/** One version of a change, newest first. */
export interface Version {
  /** Twelve hex digits of its commit id: enough to name it. */
  readonly commit: string
  readonly time: string
  readonly description: string
  /** The operation that made it, when jj recorded one. */
  readonly operation?: string
}

/** The prose part of a tool's answer, before the graph it ends with. */
export function prose(text: string) {
  const end = text.search(/\n\nrepo /)
  return (end < 0 ? text : text.slice(0, end)).trim()
}

const STEP = /^Step \d+: (.*)$/
const WARNING = /^warning \[([^\]]+)\]: (.*)$/

export function stepResult(text: string): StepResult {
  const lines = prose(text).split("\n")
  const head = lines[0] ?? ""
  const step = STEP.exec(head)?.[1]
  const warnings: string[] = []
  const output: string[] = []
  for (const line of lines.slice(1)) {
    const warning = WARNING.exec(line)
    if (warning) warnings.push(`[${warning[1]}] ${warning[2]}`)
    else output.push(line)
  }
  return {
    ...(step === undefined ? {} : { step }),
    output: output.join("\n").trim(),
    warnings,
    message: step ?? head,
  }
}

const APPLIED = /^Applied (\d+) step\(s\)\. To undo the whole apply, call restore_operation with op "([0-9a-f]+)"\./

export function planResult(text: string): PlanResult {
  const body = prose(text)
  const applied = APPLIED.exec(body)
  if (!applied) return { message: body.split("\n")[0] ?? "" }
  const steps = Number(applied[1])
  return {
    message: `Applied ${steps} step${steps === 1 ? "" : "s"} to the repository.`,
    undo: applied[2],
    applied: steps,
  }
}

const VERSION = /^\d+\. ([0-9a-f]{6,}) (\S+) (.*)$/

export function versions(text: string): Version[] {
  return text.split("\n").flatMap((line) => {
    const match = VERSION.exec(line.trim())
    if (!match) return []
    // The operation follows the last arrow: commit descriptions are first lines and rarely hold one.
    const arrow = match[3].lastIndexOf(" ← ")
    const description = arrow < 0 ? match[3] : match[3].slice(0, arrow)
    const operation = arrow < 0 ? undefined : match[3].slice(arrow + 3)
    return [{ commit: match[1], time: match[2], description, ...(operation ? { operation } : {}) }]
  })
}
