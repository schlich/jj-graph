// Carrying out a row's action from a front end: ask for each of its inputs,
// confirm it when it asks to be, run it through the `act` RPC, and say what
// happened. The TUI (tui.tsx) and the desktop app (gui.tsx) share this and
// supply their own dialogs and toasts.
import type { ActResult, Watch } from "./client";
import type { ActionInput, RowAction } from "./core";

export interface Dialogs {
  /** One line of text; undefined when the person cancels. */
  readonly prompt: (
    input: ActionInput,
    action: RowAction,
  ) => Promise<string | undefined>;
  /** One of the input's choices; undefined when the person cancels. */
  readonly choose: (
    input: ActionInput,
    choices: readonly { readonly value: string; readonly title: string }[],
    action: RowAction,
  ) => Promise<string | undefined>;
  readonly confirm: (action: RowAction) => Promise<boolean>;
  readonly started: (action: RowAction, log: string) => void;
  readonly show: (action: RowAction, output: string) => void;
  readonly failed: (action: RowAction, reason: string) => void;
}

/** Ask for every input, in order; undefined when the person cancels or skips a required one. */
async function answers(
  action: RowAction,
  dialogs: Dialogs,
): Promise<Record<string, string> | undefined> {
  const values: Record<string, string> = {};
  for (const input of action.inputs ?? []) {
    let value: string | undefined;
    if (input.type === "choice") {
      const choices = input.optional
        ? [{ value: "", title: "luvus's default" }, ...(input.choices ?? [])]
        : (input.choices ?? []);
      value = await dialogs.choose(input, choices, action);
    } else value = await dialogs.prompt(input, action);
    if (value === undefined) return undefined;
    value = value.trim();
    if (!value && !input.optional) {
      dialogs.failed(action, `${input.title}: an answer is needed.`);
      return undefined;
    }
    if (value) values[input.name] = value;
  }
  return values;
}

export async function perform(
  action: RowAction,
  watch: Watch | undefined,
  dialogs: Dialogs,
): Promise<void> {
  if (!watch) return;
  const values = await answers(action, dialogs);
  if (!values) return;
  if (action.confirm && !(await dialogs.confirm(action))) return;
  let result: ActResult;
  try {
    result = await watch.act(action, values);
  } catch (failure) {
    dialogs.failed(
      action,
      failure instanceof Error ? failure.message : String(failure),
    );
    return;
  }
  if ("output" in result) dialogs.show(action, result.output);
  else dialogs.started(action, result.log);
}
