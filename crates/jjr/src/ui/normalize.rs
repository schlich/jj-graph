//! The steppable normalizer as front ends show it: one stage at a time, its
//! progress among the seven, its open decisions, what it would run, how its
//! preview fared, and the checkpoints `back` and `abort` take out.

use serde::Deserialize;
use serde::Serialize;

use crate::normalize::Check;
use crate::normalize::Choice;
use crate::normalize::CommandRun;
use crate::normalize::DiffRow;
use crate::normalize::DiffStatus;
use crate::normalize::NormalizeSession;
use crate::normalize::Preview;
use crate::normalize::Proposal;
use crate::normalize::SessionStatus;
use crate::normalize::Stage;
use crate::normalize::StageState;
use crate::types::short;

/// One stage in the progress bar.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageCell {
    pub stage: Stage,
    pub index: usize,
    pub title: String,
    pub state: StageState,
}

/// A question, with the answer in force.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionView {
    pub key: String,
    pub prompt: String,
    pub options: Vec<Choice>,
    pub answer: Option<String>,
    /// The answer stands by default, not by a decision.
    pub defaulted: bool,
    pub open: bool,
}

/// One action of the stage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionView {
    pub label: String,
    pub command: String,
    pub reason: String,
    pub safe: bool,
}

/// One applied stage, for `back` and `abort`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointView {
    pub stage: Stage,
    pub title: String,
    pub changed: bool,
    pub actions: Vec<String>,
}

/// Everything a front end draws for a session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizeViewModel {
    pub session_id: String,
    pub status: SessionStatus,
    pub stage: Stage,
    pub title: String,
    pub invariant: String,
    pub scope: String,
    pub auto_safe: bool,
    pub fences: Vec<String>,
    pub progress: Vec<StageCell>,
    pub questions: Vec<QuestionView>,
    pub actions: Vec<ActionView>,
    pub refusals: Vec<String>,
    pub advisories: Vec<String>,
    pub previewed: bool,
    pub commands: Vec<CommandRun>,
    pub checks: Vec<Check>,
    pub diff: Vec<DiffRow>,
    pub preview_error: Option<String>,
    pub checkpoints: Vec<CheckpointView>,
    /// Every question is settled and nothing refuses (and the preview, when
    /// there is one, passed).
    pub can_apply: bool,
    pub can_back: bool,
}

fn command_line(args: &[String]) -> String {
    let words: Vec<String> = args
        .iter()
        .map(|a| {
            if a.chars()
                .all(|c| c.is_ascii_alphanumeric() || "_@./:=+-()".contains(c))
            {
                a.clone()
            } else {
                format!("{a:?}")
            }
        })
        .collect();
    format!("jj {}", words.join(" "))
}

/// The view model of `session`, with its current stage's proposal and
/// preview when there are some.
pub fn build_normalize_view_model(
    session: &NormalizeSession,
    proposal: Option<&Proposal>,
    preview: Option<&Preview>,
) -> NormalizeViewModel {
    let questions: Vec<QuestionView> = proposal
        .map(|p| {
            p.questions
                .iter()
                .map(|q| QuestionView {
                    key: q.key.clone(),
                    prompt: q.prompt.clone(),
                    options: q.options.clone(),
                    answer: q.resolved().map(ToOwned::to_owned),
                    defaulted: q.answer.is_none() && q.default.is_some(),
                    open: q.is_open(),
                })
                .collect()
        })
        .unwrap_or_default();
    let actions: Vec<ActionView> = proposal
        .map(|p| {
            p.actions
                .iter()
                .map(|a| ActionView {
                    label: a.label.clone(),
                    command: match &a.kind {
                        crate::normalize::ActionKind::Jj => command_line(&a.args),
                        crate::normalize::ActionKind::Snapshot { path, .. } => {
                            format!("jj -R {path} util snapshot")
                        }
                        crate::normalize::ActionKind::ShapeSplit { change, part } => {
                            format!("jj-shape split --change {} --part {part}", short(change))
                        }
                    },
                    reason: a.reason.clone(),
                    safe: a.safe,
                })
                .collect()
        })
        .unwrap_or_default();
    let can_apply = session.is_active()
        && proposal.is_some_and(Proposal::can_apply)
        && preview.is_none_or(Preview::ok);
    NormalizeViewModel {
        session_id: session.session_id.clone(),
        status: session.status,
        stage: session.stage,
        title: format!("{} {}", session.stage.index(), session.stage.title()),
        invariant: session.stage.invariant().to_owned(),
        scope: session.scope.clone(),
        auto_safe: session.auto_safe,
        fences: session.foreign_fences.clone(),
        progress: session
            .progress()
            .into_iter()
            .map(|(stage, state)| StageCell {
                stage,
                index: stage.index(),
                title: stage.title().to_owned(),
                state,
            })
            .collect(),
        questions,
        actions,
        refusals: proposal
            .map(|p| p.refusals.iter().map(|r| r.message.clone()).collect())
            .unwrap_or_default(),
        advisories: proposal.map(|p| p.advisories.clone()).unwrap_or_default(),
        previewed: preview.is_some(),
        commands: preview.map(|p| p.commands.clone()).unwrap_or_default(),
        checks: preview.map(|p| p.checks.clone()).unwrap_or_default(),
        diff: preview.map(|p| p.diff.clone()).unwrap_or_default(),
        preview_error: preview.and_then(|p| p.error.clone()),
        checkpoints: session
            .checkpoints
            .iter()
            .map(|c| CheckpointView {
                stage: c.stage,
                title: c.stage.title().to_owned(),
                changed: c.changed(),
                actions: c.actions.clone(),
            })
            .collect(),
        can_apply,
        can_back: session.last_step().is_some() && session.status != SessionStatus::Aborted,
    }
}

/// The progress bar: `[✓0][✓1][→2][ 3][-4][ 5][ 6]`.
pub fn render_progress(vm: &NormalizeViewModel) -> String {
    vm.progress
        .iter()
        .map(|c| {
            let mark = match c.state {
                StageState::Done => '✓',
                StageState::Skipped => '-',
                StageState::Current => '→',
                StageState::Pending => ' ',
            };
            format!("[{mark}{}]", c.index)
        })
        .collect()
}

/// The session as text, for an agent or a terminal.
pub fn render_normalize_tui(vm: &NormalizeViewModel) -> String {
    let mut out: Vec<String> = Vec::new();
    out.push(format!(
        "Normalization {} · scope {} · auto-safe {}{}",
        vm.session_id,
        vm.scope,
        if vm.auto_safe { "on" } else { "off" },
        if vm.fences.is_empty() {
            String::new()
        } else {
            format!(" · fenced: {}", vm.fences.join(", "))
        }
    ));
    let status = match vm.status {
        SessionStatus::Active => format!("stage {}", vm.title),
        SessionStatus::Finished => "finished: every stage applied or skipped".into(),
        SessionStatus::Aborted => "aborted: every applied stage was taken back out".into(),
    };
    out.push(format!("{}  {status}", render_progress(vm)));
    if vm.status != SessionStatus::Active {
        if !vm.checkpoints.is_empty() {
            out.push(checkpoints_line(vm));
        }
        return out.join("\n");
    }
    out.push(format!("  locks in: {}", vm.invariant));

    if !vm.questions.is_empty() {
        out.push("Questions (answer with normalize_decide key=… choice=…):".into());
        for q in &vm.questions {
            match &q.answer {
                Some(a) if !q.open => out.push(format!(
                    "  ✓ {} = {a}{}  {}",
                    q.key,
                    if q.defaulted { " (default)" } else { "" },
                    q.prompt
                )),
                _ => {
                    out.push(format!("  ? {}  {}", q.key, q.prompt));
                    for o in &q.options {
                        out.push(format!(
                            "      {}: {}{}",
                            o.id,
                            o.label,
                            if o.detail.is_empty() {
                                String::new()
                            } else {
                                format!(" — {}", o.detail)
                            }
                        ));
                    }
                }
            }
        }
    }
    if vm.actions.is_empty() {
        out.push("Actions: none; the stage's invariant already holds.".into());
    } else {
        out.push(
            "Actions (run on detached operations, then integrated beside other workspaces):".into(),
        );
        for (i, a) in vm.actions.iter().enumerate() {
            out.push(format!(
                "  {}. {}{}\n     {}",
                i + 1,
                a.label,
                if a.safe { " [safe]" } else { "" },
                a.command
            ));
        }
    }
    for r in &vm.refusals {
        out.push(format!("✗ refused: {r}"));
    }
    for a in &vm.advisories {
        out.push(format!("· {a}"));
    }
    if vm.previewed {
        let checks: Vec<String> = vm
            .checks
            .iter()
            .map(|c| format!("{} {}", if c.ok { '✓' } else { '✗' }, c.name))
            .collect();
        out.push(format!(
            "Preview: {}{}",
            if checks.is_empty() {
                "nothing to write".to_owned()
            } else {
                checks.join(" · ")
            },
            vm.preview_error
                .as_ref()
                .map(|e| format!(" · ✗ {e}"))
                .unwrap_or_default()
        ));
        for c in vm.checks.iter().filter(|c| !c.ok) {
            out.push(format!("  ✗ {}: {}", c.name, c.detail));
        }
        for c in vm.commands.iter().filter(|c| !c.ok) {
            out.push(format!("  ✗ {}: {}", c.command, c.output));
        }
        for d in &vm.diff {
            let what = match d.status {
                DiffStatus::Moved => "moved    ",
                DiffStatus::Rewritten => "rewritten",
                DiffStatus::New => "new      ",
                DiffStatus::Gone => "gone     ",
            };
            out.push(format!(
                "  {what} {} {}{}",
                short(&d.change),
                if d.title.is_empty() {
                    "(no description)"
                } else {
                    &d.title
                },
                if d.status == DiffStatus::Moved {
                    format!(
                        "  ({} → {})",
                        d.before_parents.join(","),
                        d.after_parents.join(",")
                    )
                } else {
                    String::new()
                }
            ));
        }
    }
    if !vm.checkpoints.is_empty() {
        out.push(checkpoints_line(vm));
    }
    let mut next = Vec::new();
    if vm.questions.iter().any(|q| q.open) {
        next.push("normalize_decide");
    }
    if vm.can_apply {
        next.push("normalize_apply");
    }
    next.push("normalize_skip");
    if vm.can_back {
        next.push("normalize_back");
    }
    next.push("normalize_abort");
    out.push(format!("Next: {}", next.join(", ")));
    out.join("\n")
}

fn checkpoints_line(vm: &NormalizeViewModel) -> String {
    let done: Vec<String> = vm
        .checkpoints
        .iter()
        .map(|c| {
            format!(
                "{} {}{}",
                c.stage.index(),
                c.title,
                if c.changed {
                    format!(
                        " ({} action{})",
                        c.actions.len(),
                        if c.actions.len() == 1 { "" } else { "s" }
                    )
                } else {
                    " (nothing to write)".into()
                }
            )
        })
        .collect();
    format!("Applied: {}", done.join(" · "))
}
