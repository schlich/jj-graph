//! The steppable normalizer: seven stages that each take a repository one
//! step closer to its normal form, one stage at a time.
//!
//! A person (or an agent) steps through them: each stage is observed,
//! proposed, previewed on detached operations, decided where something is
//! genuinely ambiguous, and then applied, skipped, or backed out. Stopping
//! after any stage leaves a valid repository, healthier than before, with
//! every applied stage individually undoable. `spec/Session.qnt` in
//! crates/jj-shape models the session.
//!
//! This module is the pure half, with no jj-lib: given what jj-graph read
//! from the repository (a [`JjrGraph`] and the [`Facts`] it gathered), the
//! session and its decisions, it proposes what one stage should do.
//! jj-graph runs the proposal on a detached chain of operations, checks it,
//! and integrates it beside other workspaces (crates/jj-graph/src/app/normalize.rs).
//!
//! What it will not do, by design:
//!
//! - Split a change that no defect flagged, or split one at all without the
//!   person's confirmation; a split moves a precursor below the change
//!   (`jj squash --from v --insert-before v`), so the change keeps its id.
//! - Linearize parallel arms or ban merges: they are canonical shapes.
//! - Relabel a structural change as behavioral on its own: a structural
//!   change that needs the behavioral one below it is a decision gate.
//! - Merge pieces back together: splitting (stage 3) and placing (stage 4)
//!   are separate stages, so nothing can oscillate between them.
//! - Touch a fenced change: another live workspace's working copy and its
//!   mutable ancestors are anchors no stage rewrites.

use std::collections::BTreeMap;
use std::collections::BTreeSet;

use serde::Deserialize;
use serde::Serialize;

use crate::graph::DiagnosticCode;
use crate::graph::GraphDiagnostic;
use crate::graph::JjrChange;
use crate::graph::JjrGraph;
use crate::runner::StackVerification;
use crate::shape::ShapeAnalysis;
use crate::types::ChangeIntent;
use crate::types::VerificationState;
use crate::types::Zone;
use crate::types::is_test_path;
use crate::types::short;

/// What a session normalizes when no scope is given: every mutable change,
/// less the fenced ones.
pub const DEFAULT_SCOPE: &str = "mutable()";

/// A workspace whose last operation is younger than this is taken to be in
/// use by someone.
pub const ACTIVE_SECS: u64 = 15 * 60;

/// How sure Jev (or its offline fallback) must be that a change tangles
/// unrelated work, or carries debug code or secrets, before stage 3 asks.
pub const TRIAGE_THRESHOLD: f64 = 0.6;

// ---------------------------------------------------------------------------
// Stages.

/// The seven stages, in the order a session takes them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Stage {
    /// 0: establish bedrock and fence other actors' work.
    Preflight,
    /// 1: remove dead clutter and resolve divergence.
    Hygiene,
    /// 2: megamerges empty, unbookmarked and not `@`; bookmark tips not edited.
    SpecialNodes,
    /// 3: split only diagnosed defects.
    Decomposition,
    /// 4: the exact DAG normal form on a fresh `trunk()`.
    NormalForm,
    /// 5: every layer formatted and green.
    Verification,
    /// 6: descriptions, and what can be published.
    Polish,
}

impl Stage {
    pub const ALL: [Stage; 7] = [
        Stage::Preflight,
        Stage::Hygiene,
        Stage::SpecialNodes,
        Stage::Decomposition,
        Stage::NormalForm,
        Stage::Verification,
        Stage::Polish,
    ];

    pub fn index(self) -> usize {
        self as usize
    }

    pub fn from_index(i: usize) -> Option<Stage> {
        Self::ALL.get(i).copied()
    }

    pub fn next(self) -> Option<Stage> {
        Self::from_index(self.index() + 1)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Stage::Preflight => "preflight",
            Stage::Hygiene => "hygiene",
            Stage::SpecialNodes => "special-nodes",
            Stage::Decomposition => "decomposition",
            Stage::NormalForm => "normal-form",
            Stage::Verification => "verification",
            Stage::Polish => "polish",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Stage::Preflight => "Preflight & fences",
            Stage::Hygiene => "Hygiene & convergence",
            Stage::SpecialNodes => "Special-node hygiene",
            Stage::Decomposition => "Targeted decomposition",
            Stage::NormalForm => "Exact DAG normal form",
            Stage::Verification => "Verification & fixups",
            Stage::Polish => "Polish & publish plan",
        }
    }

    /// The invariant the stage locks in; every later stage keeps it.
    pub fn invariant(self) -> &'static str {
        match self {
            Stage::Preflight => {
                "trunk() and immutable_heads() resolve; other live workspaces are fenced; nothing in scope is unsnapshotted"
            }
            Stage::Hygiene => {
                "no divergent change, no copy of landed work, no accidental empty change"
            }
            Stage::SpecialNodes => {
                "megamerges are empty, unbookmarked and not @; no redundant merge parents or stray fixups"
            }
            Stage::Decomposition => {
                "every change is cohesive and single-intent, free of debug code and secrets, with its tree kept"
            }
            Stage::NormalForm => {
                "a minimal, conflict-free, intent-ordered DAG on a fresh trunk(), parallel arms kept"
            }
            Stage::Verification => "every layer is formatted and green",
            Stage::Polish => "every change is described; the graph reads clean and publish-ready",
        }
    }
}

impl std::fmt::Display for Stage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.index(), self.title())
    }
}

// ---------------------------------------------------------------------------
// The session.

/// A choice a person made, under its question's key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub key: String,
    pub choice: String,
    pub stage: Stage,
}

/// Every decision of a session. It survives going back and proposing a
/// stage again, so a person answers each question once.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct DecisionLog {
    entries: BTreeMap<String, Decision>,
}

impl DecisionLog {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.entries.get(key).map(|d| d.choice.as_str())
    }

    pub fn set(&mut self, key: impl Into<String>, choice: impl Into<String>, stage: Stage) {
        let key = key.into();
        self.entries.insert(
            key.clone(),
            Decision {
                key,
                choice: choice.into(),
                stage,
            },
        );
    }

    pub fn entries(&self) -> impl Iterator<Item = &Decision> {
        self.entries.values()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SessionStatus {
    Active,
    Finished,
    Aborted,
}

/// One applied stage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageCheckpoint {
    pub stage: Stage,
    /// The head operation the stage was proposed on.
    pub before_op: String,
    /// The operation that made the stage part of the log; `before_op` when
    /// the stage changed nothing.
    pub integrated_op: String,
    /// The operation the stage was merged onto: restoring it on top of
    /// `integrated_op` undoes the stage and nothing else. `None` when the
    /// stage changed nothing.
    pub undo_before: Option<String>,
    /// What the stage did, one line per action.
    pub actions: Vec<String>,
}

impl StageCheckpoint {
    /// Whether the stage wrote anything to undo.
    pub fn changed(&self) -> bool {
        self.integrated_op != self.before_op
    }
}

/// A normalization in progress.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizeSession {
    pub session_id: String,
    /// The workspace that runs it.
    pub workspace: String,
    pub start_op: String,
    pub stage: Stage,
    pub status: SessionStatus,
    pub scope: String,
    /// Other workspaces whose work is left alone.
    pub foreign_fences: Vec<String>,
    /// Their working copies and mutable ancestors: no stage rewrites these.
    pub fenced_changes: Vec<String>,
    pub checkpoints: Vec<StageCheckpoint>,
    pub skipped: Vec<Stage>,
    pub decisions: DecisionLog,
    /// Apply a stage without asking when it has no open question, no
    /// refusal, and a clean preview.
    pub auto_safe: bool,
}

impl NormalizeSession {
    pub fn new(
        session_id: impl Into<String>,
        workspace: impl Into<String>,
        start_op: impl Into<String>,
        scope: Option<&str>,
        auto_safe: bool,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            workspace: workspace.into(),
            start_op: start_op.into(),
            stage: Stage::Preflight,
            status: SessionStatus::Active,
            scope: scope
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_SCOPE)
                .to_owned(),
            foreign_fences: Vec::new(),
            fenced_changes: Vec::new(),
            checkpoints: Vec::new(),
            skipped: Vec::new(),
            decisions: DecisionLog::default(),
            auto_safe,
        }
    }

    pub fn is_active(&self) -> bool {
        self.status == SessionStatus::Active
    }

    /// The changes the session may rewrite: the scope, less the fenced
    /// changes and everything below them.
    pub fn effective_scope(&self) -> String {
        if self.fenced_changes.is_empty() {
            return format!("({})", self.scope);
        }
        let fenced: Vec<String> = self
            .fenced_changes
            .iter()
            .map(|c| format!("change_id({c})"))
            .collect();
        format!("({}) ~ ::({})", self.scope, fenced.join(" | "))
    }

    pub fn is_fenced(&self, change: &str) -> bool {
        self.fenced_changes.iter().any(|c| c == change)
    }

    pub fn is_applied(&self, stage: Stage) -> bool {
        self.checkpoints.iter().any(|c| c.stage == stage)
    }

    fn advance(&mut self) {
        match self.stage.next() {
            Some(next) => self.stage = next,
            None => self.status = SessionStatus::Finished,
        }
    }

    /// Record the current stage as applied and move on.
    pub fn complete(&mut self, checkpoint: StageCheckpoint) {
        self.checkpoints.push(checkpoint);
        self.advance();
    }

    /// Defer the current stage. Later stages still keep every invariant
    /// already locked in.
    pub fn skip(&mut self) {
        self.skipped.push(self.stage);
        self.advance();
    }

    /// What `back` would return to: the newest stage applied or skipped.
    pub fn last_step(&self) -> Option<(Stage, Option<&StageCheckpoint>)> {
        let applied = self.checkpoints.last();
        let skipped = self.skipped.last().copied();
        match (applied, skipped) {
            (Some(c), Some(s)) if s > c.stage => Some((s, None)),
            (Some(c), _) => Some((c.stage, Some(c))),
            (None, Some(s)) => Some((s, None)),
            (None, None) => None,
        }
    }

    /// Return to the newest stage applied or skipped, keeping every
    /// decision. Returns the checkpoint to undo, when that stage was
    /// applied; the caller undoes it before calling this.
    pub fn back(&mut self) -> Option<StageCheckpoint> {
        let (stage, applied) = self.last_step()?;
        let undone = if applied.is_some() {
            self.checkpoints.pop()
        } else {
            self.skipped.pop();
            None
        };
        self.stage = stage;
        self.status = SessionStatus::Active;
        undone
    }

    pub fn decide(&mut self, key: &str, choice: &str) {
        let stage = self.stage;
        self.decisions.set(key, choice, stage);
    }

    /// Where each stage stands: done, skipped, current or pending.
    pub fn progress(&self) -> Vec<(Stage, StageState)> {
        Stage::ALL
            .iter()
            .map(|&s| {
                let state = if self.is_applied(s) {
                    StageState::Done
                } else if self.skipped.contains(&s) {
                    StageState::Skipped
                } else if s == self.stage && self.is_active() {
                    StageState::Current
                } else {
                    StageState::Pending
                };
                (s, state)
            })
            .collect()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StageState {
    Done,
    Skipped,
    Current,
    Pending,
}

// ---------------------------------------------------------------------------
// What jj-graph reads for a stage.

/// A workspace of the repository.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkspaceFact {
    pub name: String,
    pub path: Option<String>,
    /// Its directory is still there.
    pub exists: bool,
    /// The workspace running the session.
    pub ours: bool,
    pub wc_change: Option<String>,
    pub wc_commit: Option<String>,
    /// Seconds since its newest operation, when one is recorded.
    pub idle_secs: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TwinKind {
    /// The same change id is in `::trunk()`: the change landed as itself.
    SameChange,
    /// A commit in `trunk()` since the change forked has the same patch.
    SamePatch,
}

/// A mutable change whose work is already in `trunk()`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TwinFact {
    pub change: String,
    pub commit: String,
    /// The commit in `trunk()` that holds its work.
    pub landed: String,
    pub kind: TwinKind,
    /// Both carry exactly the same patch.
    pub identical: bool,
}

/// What triage read in one change.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TriageFact {
    pub change: String,
    /// The probability that it tangles unrelated work.
    pub entangled: f64,
    /// The probability that it carries debug code or secrets.
    pub debug_or_secrets: f64,
}

/// Sibling heads whose throwaway merge conflicts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompositionFact {
    pub heads: Vec<String>,
    pub conflicted_paths: Vec<String>,
}

/// Everything jj-graph read for one stage's proposal, beyond the graph.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Facts {
    /// The operation the facts were read at.
    pub op: String,
    /// The change ids the session may rewrite now.
    pub scope: Vec<String>,
    pub workspaces: Vec<WorkspaceFact>,
    pub twins: Vec<TwinFact>,
    pub triage: Vec<TriageFact>,
    pub shape: Option<ShapeAnalysis>,
    /// Why there is no jj-shape analysis.
    pub shape_note: Option<String>,
    pub verification: Option<StackVerification>,
    pub composition: Vec<CompositionFact>,
    /// Suggested titles for undescribed changes.
    pub names: BTreeMap<String, String>,
    /// The forge commands that would publish what is ready.
    pub publish: Vec<String>,
}

impl Facts {
    fn in_scope(&self, change: &str) -> bool {
        self.scope.iter().any(|c| c == change)
    }
}

// ---------------------------------------------------------------------------
// Proposals.

/// How an action runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ActionKind {
    /// A jj command, run on the stage's detached chain of operations.
    Jj,
    /// `jj util snapshot` in another workspace, run for real before the
    /// chain: it only records that workspace's edits, never loses any.
    Snapshot { workspace: String, path: String },
    /// jj-shape's split of a change: the `part` of it (`cosmetic` or
    /// `contracts`) moves into a new change below it, on the detached chain.
    ShapeSplit { change: String, part: String },
}

/// One step of a stage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    /// Stable across proposals of the same graph.
    pub key: String,
    pub label: String,
    #[serde(flatten)]
    pub kind: ActionKind,
    /// The jj arguments, for `Jj` actions.
    pub args: Vec<String>,
    pub affected: Vec<String>,
    pub reason: String,
    /// It needs no one's confirmation: it keeps every change's own diff and
    /// work, or the stage's preview checks the rest.
    pub safe: bool,
    /// The parents the affected change must have afterwards (change ids in
    /// scope, commit ids of bases), for a preview to check; empty when the
    /// action plans none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub expect_parents: Vec<String>,
}

/// One answer to a question.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub id: String,
    pub label: String,
    pub detail: String,
}

fn choice(id: &str, label: impl Into<String>, detail: impl Into<String>) -> Choice {
    Choice {
        id: id.to_owned(),
        label: label.into(),
        detail: detail.into(),
    }
}

/// A real ambiguity only a person can settle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub key: String,
    pub prompt: String,
    pub options: Vec<Choice>,
    pub affected: Vec<String>,
    /// The safe answer that stands until someone decides otherwise; a
    /// question with one is not open.
    pub default: Option<String>,
    /// The decision made, if any.
    pub answer: Option<String>,
}

impl Question {
    /// The answer in force: the decision, else the default.
    pub fn resolved(&self) -> Option<&str> {
        self.answer.as_deref().or(self.default.as_deref())
    }

    pub fn is_open(&self) -> bool {
        self.resolved().is_none()
    }
}

/// Something that stops the stage from applying until a person acts
/// outside it: fix the code, go back, or skip the stage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    pub code: String,
    pub message: String,
    pub affected: Vec<String>,
}

/// What a stage proposes to do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub stage: Stage,
    pub actions: Vec<Action>,
    pub questions: Vec<Question>,
    pub refusals: Vec<Refusal>,
    pub advisories: Vec<String>,
    /// For stage 0: the workspaces and changes applying it fences.
    pub fences: Option<Fences>,
}

/// The fences stage 0 sets.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fences {
    pub workspaces: Vec<String>,
    pub changes: Vec<String>,
}

impl Proposal {
    fn new(stage: Stage) -> Self {
        Self {
            stage,
            actions: Vec::new(),
            questions: Vec::new(),
            refusals: Vec::new(),
            advisories: Vec::new(),
            fences: None,
        }
    }

    pub fn open_questions(&self) -> Vec<&Question> {
        self.questions.iter().filter(|q| q.is_open()).collect()
    }

    /// Nothing to do, ask or refuse: the stage's invariant already holds.
    pub fn is_empty(&self) -> bool {
        self.actions.is_empty() && self.open_questions().is_empty() && self.refusals.is_empty()
    }

    /// Every question is settled and nothing refuses.
    pub fn can_apply(&self) -> bool {
        self.open_questions().is_empty() && self.refusals.is_empty()
    }

    /// It may apply without a person: nothing to settle, and every action
    /// is safe.
    pub fn is_safe(&self) -> bool {
        self.can_apply()
            && self.actions.iter().all(|a| a.safe)
            && self
                .questions
                .iter()
                .all(|q| q.answer.is_some() || q.default.is_some())
    }

    /// The question with `key`.
    pub fn question(&self, key: &str) -> Option<&Question> {
        self.questions.iter().find(|q| q.key == key)
    }

    fn ask(&mut self, q: Question) -> Option<String> {
        let resolved = q.resolved().map(ToOwned::to_owned);
        self.questions.push(q);
        resolved
    }

    fn act(&mut self, a: Action) {
        if !self.actions.iter().any(|b| b.key == a.key) {
            self.actions.push(a);
        }
    }

    fn refuse(&mut self, code: &str, message: impl Into<String>, affected: Vec<String>) {
        self.refusals.push(Refusal {
            code: code.to_owned(),
            message: message.into(),
            affected,
        });
    }

    fn advise(&mut self, text: impl Into<String>) {
        self.advisories.push(text.into());
    }
}

fn question(
    session: &NormalizeSession,
    key: String,
    prompt: String,
    options: Vec<Choice>,
    affected: Vec<String>,
    default: Option<&str>,
) -> Question {
    Question {
        answer: session.decisions.get(&key).map(ToOwned::to_owned),
        key,
        prompt,
        options,
        affected,
        default: default.map(ToOwned::to_owned),
    }
}

fn jj_action(
    key: String,
    label: String,
    args: Vec<String>,
    affected: Vec<String>,
    reason: impl Into<String>,
    safe: bool,
) -> Action {
    Action {
        key,
        label,
        kind: ActionKind::Jj,
        args,
        affected,
        reason: reason.into(),
        safe,
        expect_parents: Vec::new(),
    }
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

/// The proposal for `stage` of `session`, from the graph and facts read at
/// the head operation.
pub fn propose(
    stage: Stage,
    graph: &JjrGraph,
    facts: &Facts,
    session: &NormalizeSession,
) -> Proposal {
    let mut p = Proposal::new(stage);
    let diagnostics = graph.diagnose();
    match stage {
        Stage::Preflight => preflight(&mut p, graph, facts, session),
        Stage::Hygiene => hygiene(&mut p, graph, facts, session, &diagnostics),
        Stage::SpecialNodes => special_nodes(&mut p, graph, facts, session, &diagnostics),
        Stage::Decomposition => decomposition(&mut p, graph, facts, session, &diagnostics),
        Stage::NormalForm => normal_form(&mut p, graph, facts, session, &diagnostics),
        Stage::Verification => verification(&mut p, facts),
        Stage::Polish => polish(&mut p, graph, facts, session, &diagnostics),
    }
    // A fenced change is never an action's target, whatever proposed it.
    for a in &p.actions {
        if let Some(f) = a.affected.iter().find(|c| session.is_fenced(c)) {
            let message = format!(
                "{} would rewrite {}, which another workspace's work rests on; nothing in this stage touches it",
                a.label,
                short(f)
            );
            p.refusals.push(Refusal {
                code: "fenced".into(),
                message,
                affected: vec![f.clone()],
            });
        }
    }
    p
}

/// The diagnostics about changes in scope.
fn scoped<'a>(
    diagnostics: &'a [GraphDiagnostic],
    facts: &'a Facts,
    code: DiagnosticCode,
) -> impl Iterator<Item = &'a GraphDiagnostic> + 'a {
    diagnostics.iter().filter(move |d| {
        d.code == code
            && !d.affected_changes.is_empty()
            && d.affected_changes.iter().all(|c| facts.in_scope(c))
    })
}

// ---------------------------------------------------------------------------
// Stage 0: preflight & fences.

fn preflight(p: &mut Proposal, graph: &JjrGraph, facts: &Facts, session: &NormalizeSession) {
    for d in graph.preflight_diagnostics() {
        if d.code == DiagnosticCode::PreflightUnresolved {
            p.refuse("preflight", d.message, Vec::new());
        } else {
            p.advise(d.message);
        }
    }
    let mut fences = Fences::default();
    for w in facts.workspaces.iter().filter(|w| !w.ours) {
        let affected: Vec<String> = w.wc_change.iter().cloned().collect();
        let fence = if w.exists {
            let busy = w
                .idle_secs
                .filter(|s| *s < ACTIVE_SECS)
                .map(|s| format!(", which ran an operation {}m ago", s / 60))
                .unwrap_or_default();
            let path = w.path.clone().unwrap_or_default();
            let answer = p.ask(question(
                session,
                format!("workspace:{}", w.name),
                format!(
                    "Workspace {} ({path}{busy}) may hold edits no one has snapshotted. Leave its work alone, or snapshot it and normalize its changes too?",
                    w.name
                ),
                vec![
                    choice(
                        "fence",
                        "Fence it",
                        "Its working copy and the changes below it are never rewritten.",
                    ),
                    choice(
                        "include",
                        "Snapshot and include it",
                        "jj util snapshot runs in it first, so no edit is lost; its changes join the scope.",
                    ),
                ],
                affected,
                Some("fence"),
            ));
            if answer.as_deref() == Some("include") {
                p.act(Action {
                    key: format!("snapshot:{}", w.name),
                    label: format!("Snapshot workspace {}", w.name),
                    kind: ActionKind::Snapshot {
                        workspace: w.name.clone(),
                        path,
                    },
                    args: Vec::new(),
                    affected: Vec::new(),
                    reason: "Its unsnapshotted edits become part of its working-copy change before anything is rewritten.".into(),
                    safe: true,
                    expect_parents: Vec::new(),
                });
                false
            } else {
                true
            }
        } else {
            let answer = p.ask(question(
                session,
                format!("workspace:{}", w.name),
                format!(
                    "Workspace {} has no directory any more. Forget it, or keep fencing its working copy?",
                    w.name
                ),
                vec![
                    choice(
                        "forget",
                        "Forget it",
                        "jj workspace forget; its working-copy change stays in the repository and joins the scope.",
                    ),
                    choice("keep", "Keep it", "Its working copy stays fenced."),
                ],
                affected,
                Some("keep"),
            ));
            if answer.as_deref() == Some("forget") {
                p.act(jj_action(
                    format!("forget:{}", w.name),
                    format!("Forget workspace {}", w.name),
                    strings(&["workspace", "forget", &w.name]),
                    Vec::new(),
                    "Its directory is gone, so no one can edit through it.",
                    false,
                ));
                false
            } else {
                true
            }
        };
        if fence {
            fences.workspaces.push(w.name.clone());
            if let Some(wc) = &w.wc_change {
                for c in graph.mutable_ancestors_of(wc) {
                    if !fences.changes.contains(&c.change_id) {
                        fences.changes.push(c.change_id.clone());
                    }
                }
                if graph.get(wc).is_some_and(JjrChange::is_mutable) && !fences.changes.contains(wc)
                {
                    fences.changes.push(wc.clone());
                }
            }
        }
    }
    if !fences.workspaces.is_empty() {
        p.advise(format!(
            "Fenced: {} ({} change{} no stage will rewrite).",
            fences.workspaces.join(", "),
            fences.changes.len(),
            if fences.changes.len() == 1 { "" } else { "s" }
        ));
    }
    p.fences = Some(fences);
}

// ---------------------------------------------------------------------------
// Stage 1: hygiene & convergence.

fn hygiene(
    p: &mut Proposal,
    graph: &JjrGraph,
    facts: &Facts,
    session: &NormalizeSession,
    diagnostics: &[GraphDiagnostic],
) {
    // Copies of landed work first, then the other divergence: jjr's
    // divergence guard refuses rebases while any change is divergent, and a
    // mutable copy of a change that landed as itself is divergent with it.
    let twins: BTreeSet<&str> = facts.twins.iter().map(|t| t.change.as_str()).collect();
    let twin_actions = |p: &mut Proposal, kind: TwinKind| {
        for t in facts
            .twins
            .iter()
            .filter(|t| t.kind == kind && facts.in_scope(&t.change))
        {
            let s = short(&t.change);
            let landed = &t.landed[..t.landed.len().min(8)];
            let commit = format!("commit_id({})", t.commit);
            let (how, action) = match kind {
                // Abandoning it moves anything on it onto its parent;
                // stage 4 moves that onto trunk().
                TwinKind::SameChange => (
                    format!("change {s} also landed in trunk() as {landed}"),
                    jj_action(
                        format!("landed:{}", t.commit),
                        format!(
                            "Abandon {s}'s copy {}, which already landed",
                            short(&t.commit)
                        ),
                        strings(&["abandon", commit.as_str()]),
                        vec![t.change.clone()],
                        "Its work is in trunk().",
                        t.identical,
                    ),
                ),
                // Rebased onto trunk(), it empties and is dropped; anything
                // stacked on it follows onto trunk().
                TwinKind::SamePatch => (
                    format!("trunk() already has {s}'s patch, in {landed}"),
                    jj_action(
                        format!("landed:{}", t.commit),
                        format!(
                            "Drop {s}, which already landed, and move what sits on it onto trunk()"
                        ),
                        strings(&[
                            "rebase",
                            "--source",
                            commit.as_str(),
                            "--onto",
                            "trunk()",
                            "--skip-emptied",
                        ]),
                        vec![t.change.clone()],
                        "Its patch is in trunk().",
                        t.identical,
                    ),
                ),
            };
            if t.identical {
                p.act(action);
            } else if p
                .ask(question(
                    session,
                    format!("landed:{}", t.commit),
                    format!("{how}, but the patches differ. Is {s} the same work?"),
                    vec![
                        choice(
                            "landed",
                            "It landed",
                            "Drop it; what differs is lost unless it is in a change of its own.",
                        ),
                        choice("keep", "Keep it", "It is a follow-up of its own."),
                    ],
                    vec![t.change.clone()],
                    None,
                ))
                .as_deref()
                == Some("landed")
            {
                p.act(action);
            }
        }
    };
    twin_actions(p, TwinKind::SameChange);

    for c in graph
        .mutable()
        .into_iter()
        .filter(|c| c.is_divergent && facts.in_scope(&c.change_id))
        .filter(|c| !twins.contains(c.change_id.as_str()))
    {
        let commits = c.divergent_commits.clone().unwrap_or_default();
        let s = short(&c.change_id);
        let mut options: Vec<Choice> = commits
            .iter()
            .map(|commit| {
                let title = graph
                    .get_by_commit(commit)
                    .map_or("(no description)", JjrChange::title);
                choice(
                    &format!("keep:{commit}"),
                    format!("Keep {} ({title})", &commit[..commit.len().min(8)]),
                    "Abandon every other copy.",
                )
            })
            .collect();
        options.push(choice(
            "defer",
            "Leave it divergent",
            "Later stages refuse to stack on it.",
        ));
        let answer = p.ask(question(
            session,
            format!("divergent:{}", c.change_id),
            format!(
                "Change {s} is divergent: {} visible commits share its id. Which one is the change?",
                commits.len()
            ),
            options,
            vec![c.change_id.clone()],
            None,
        ));
        if let Some(keep) = answer.as_deref().and_then(|a| a.strip_prefix("keep:")) {
            for other in commits.iter().filter(|x| *x != keep) {
                p.act(jj_action(
                    format!("abandon-copy:{other}"),
                    format!("Abandon {}'s copy {}", s, &other[..other.len().min(8)]),
                    strings(&["abandon", &format!("commit_id({other})")]),
                    vec![c.change_id.clone()],
                    "The other copy of a divergent change.",
                    false,
                ));
            }
        }
    }

    twin_actions(p, TwinKind::SamePatch);

    for d in scoped(diagnostics, facts, DiagnosticCode::EmptyNonBlueprintChange) {
        let id = &d.affected_changes[0];
        let Some(c) = graph.get(id) else { continue };
        let named = !c.bookmarks.is_empty() || !c.tags.is_empty() || !c.workspaces.is_empty();
        let action = jj_action(
            format!("abandon-empty:{id}"),
            format!("Abandon empty change {}", short(id)),
            strings(&["abandon", id]),
            vec![id.clone()],
            d.message.clone(),
            !named,
        );
        if !named {
            p.act(action);
        } else if p
            .ask(question(
                session,
                format!("empty:{id}"),
                format!(
                    "Empty change {} carries {}. Abandon it anyway?",
                    short(id),
                    [c.bookmarks.join(", "), c.tags.join(", ")]
                        .into_iter()
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
                vec![
                    choice("abandon", "Abandon it", "Its bookmarks move to its parent."),
                    choice("keep", "Keep it", "It marks something on purpose."),
                ],
                vec![id.clone()],
                Some("keep"),
            ))
            .as_deref()
            == Some("abandon")
        {
            p.act(action);
        }
    }
}

// ---------------------------------------------------------------------------
// Stage 2: special-node hygiene.

fn special_nodes(
    p: &mut Proposal,
    graph: &JjrGraph,
    facts: &Facts,
    session: &NormalizeSession,
    diagnostics: &[GraphDiagnostic],
) {
    let suggested = |d: &GraphDiagnostic| d.suggested_args.clone().unwrap_or_default();
    for d in diagnostics
        .iter()
        .filter(|d| d.affected_changes.iter().all(|c| facts.in_scope(c)))
    {
        let Some(id) = d.affected_changes.first() else {
            continue;
        };
        let s = short(id);
        match d.code {
            DiagnosticCode::MegamergeAsWorkingCopy | DiagnosticCode::RedundantMergeParent => {
                if d.suggested_args.is_some() {
                    p.act(jj_action(
                        format!("{}:{id}", d.code),
                        d.suggested_command.clone().unwrap_or_default(),
                        suggested(d),
                        d.affected_changes.clone(),
                        d.message.clone(),
                        true,
                    ));
                }
            }
            DiagnosticCode::MegamergeNotEmpty
            | DiagnosticCode::MegamergeWithBookmark
            | DiagnosticCode::EditingBookmarkTip
            | DiagnosticCode::AbsorbableFixup => {
                let Some(mut args) = d.suggested_args.clone() else {
                    p.advise(d.message.clone());
                    continue;
                };
                let mut command = d
                    .suggested_command
                    .clone()
                    .unwrap_or_else(|| format!("jj {}", args.join(" ")));
                let mut affected = d.affected_changes.clone();
                // `jj absorb` rewrites whichever ancestors own the lines: let
                // it reach only those the session may rewrite, never an arm
                // another workspace's work rests on.
                if args.first().is_some_and(|a| a == "absorb") {
                    let into: Vec<String> = graph
                        .mutable_ancestors_of(id)
                        .into_iter()
                        .map(|c| c.change_id.clone())
                        .filter(|c| c != id && facts.in_scope(c))
                        .collect();
                    if into.is_empty() {
                        p.advise(format!(
                            "{} None of the changes below it may be rewritten here, so nothing can take its edits.",
                            d.message
                        ));
                        continue;
                    }
                    let revset: Vec<String> =
                        into.iter().map(|c| format!("change_id({c})")).collect();
                    args.extend(["--into".to_owned(), revset.join(" | ")]);
                    let shorts: Vec<&str> = into.iter().map(|c| short(c)).collect();
                    command = format!("jj absorb --from {s} --into {}", shorts.join("|"));
                    affected.extend(into);
                }
                let (fix, keep) = match d.code {
                    DiagnosticCode::MegamergeNotEmpty => (
                        "Absorb its edits into the arms",
                        "Keep its edits where they are",
                    ),
                    DiagnosticCode::MegamergeWithBookmark => {
                        ("Delete the bookmark", "Keep the bookmark")
                    }
                    DiagnosticCode::EditingBookmarkTip => (
                        "Start an empty change on top",
                        "Keep editing the bookmark's tip",
                    ),
                    _ => ("Fold it into the change it fixes", "Keep it separate"),
                };
                if p.ask(question(
                    session,
                    format!("{}:{id}", d.code),
                    d.message.clone(),
                    vec![
                        choice("fix", fix, command.clone()),
                        choice("keep", keep, ""),
                    ],
                    affected.clone(),
                    None,
                ))
                .as_deref()
                    == Some("fix")
                {
                    p.act(jj_action(
                        format!("{}:{id}", d.code),
                        command,
                        args,
                        affected,
                        d.message.clone(),
                        false,
                    ));
                }
            }
            DiagnosticCode::InteriorMerge => p.advise(format!("{s}: {}", d.message)),
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Stage 3: targeted decomposition.

/// The groups a tangled change's files split into: tests, then each
/// top-level directory, in the order they first appear.
pub fn path_groups(paths: &[String]) -> Vec<(String, Vec<String>)> {
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for path in paths {
        let name = if is_test_path(path) {
            "tests".to_owned()
        } else {
            match path.split_once('/') {
                Some((dir, _)) => dir.to_owned(),
                None => "top level".to_owned(),
            }
        };
        match groups.iter_mut().find(|(n, _)| *n == name) {
            Some((_, files)) => files.push(path.clone()),
            None => groups.push((name, vec![path.clone()])),
        }
    }
    groups
}

fn decomposition(
    p: &mut Proposal,
    graph: &JjrGraph,
    facts: &Facts,
    session: &NormalizeSession,
    diagnostics: &[GraphDiagnostic],
) {
    for t in facts.triage.iter().filter(|t| facts.in_scope(&t.change)) {
        let Some(c) = graph.get(&t.change) else {
            continue;
        };
        let s = short(&t.change);
        if t.debug_or_secrets >= TRIAGE_THRESHOLD
            && p.ask(question(
                session,
                format!("debug:{}", t.change),
                format!(
                    "{s} ({}) may carry debug code or secrets (p={:.2}).",
                    c.title(),
                    t.debug_or_secrets
                ),
                vec![
                    choice(
                        "pause",
                        "Stop: I will remove them",
                        "The stage refuses to apply until they are gone.",
                    ),
                    choice("intentional", "They are intentional", "Carry on."),
                ],
                vec![t.change.clone()],
                None,
            ))
            .as_deref()
                == Some("pause")
        {
            p.refuse(
                "debug",
                format!("Remove the debug code or secrets from {s}, then propose the stage again."),
                vec![t.change.clone()],
            );
        }
        let groups = path_groups(&c.current_commit.touched_paths);
        // Tests belong with the behavior they cover: a tangle is more than
        // code plus its tests.
        let areas: Vec<&(String, Vec<String>)> =
            groups.iter().filter(|(n, _)| n != "tests").collect();
        if t.entangled >= TRIAGE_THRESHOLD && areas.len() > 1 {
            // The change keeps its tests and its largest area (the first, on
            // a tie); every other area moves into a change below it. No piece
            // is ever only tests, so nothing in a later proposal squashes a
            // piece back into another.
            let kept = areas
                .iter()
                .rev()
                .max_by_key(|(_, files)| files.len())
                .map(|(n, _)| n.clone())
                .unwrap_or_default();
            let moved: Vec<&(String, Vec<String>)> =
                areas.iter().copied().filter(|(n, _)| *n != kept).collect();
            let names: Vec<&str> = moved.iter().map(|(n, _)| n.as_str()).collect();
            let tests = if groups.iter().any(|(n, _)| n == "tests") {
                " and its tests"
            } else {
                ""
            };
            let touched: Vec<&str> = groups.iter().map(|(n, _)| n.as_str()).collect();
            if p.ask(question(
                session,
                format!("split:{}", t.change),
                format!(
                    "{s} ({}) looks tangled (p={:.2}): it touches {}. Split it by area? {} would move into changes below {s}, which keeps its id, {kept}{tests}.",
                    c.title(),
                    t.entangled,
                    touched.join(", "),
                    names.join(" and ")
                ),
                vec![
                    choice(
                        "split",
                        format!("Split it into {} changes", areas.len()),
                        format!("{} | {kept}{}", names.join(" | "), if tests.is_empty() { "" } else { " + tests" }),
                    ),
                    choice("keep", "Keep it as it is", ""),
                ],
                vec![t.change.clone()],
                None,
            ))
            .as_deref()
                == Some("split")
            {
                for (name, files) in moved {
                    let mut args = strings(&[
                        "squash",
                        "--from",
                        &t.change,
                        "--insert-before",
                        &t.change,
                        "-m",
                        &format!("{} ({name})", c.title()),
                    ]);
                    args.extend(files.iter().map(|f| format!("root-file:{f:?}")));
                    p.act(jj_action(
                        format!("split:{}:{name}", t.change),
                        format!("Move {s}'s {name} files into a change below it"),
                        args,
                        vec![t.change.clone()],
                        "A precursor below the change; the change keeps its id.",
                        false,
                    ));
                }
            }
        }
    }

    for d in scoped(diagnostics, facts, DiagnosticCode::ActivationNotIsolated).chain(scoped(
        diagnostics,
        facts,
        DiagnosticCode::BehaviorWithoutTests,
    )) {
        let id = &d.affected_changes[0];
        if p.ask(question(
            session,
            format!("{}:{id}", d.code),
            d.message.clone(),
            vec![
                choice(
                    "pause",
                    "Stop: I will fix it",
                    "The stage refuses to apply until it is fixed.",
                ),
                choice("intentional", "It is intentional", "Carry on."),
            ],
            vec![id.clone()],
            None,
        ))
        .as_deref()
            == Some("pause")
        {
            p.refuse(
                d.code.as_str(),
                format!(
                    "Fix {} as the diagnostic says, then propose the stage again.",
                    short(id)
                ),
                vec![id.clone()],
            );
        }
    }

    if let Some(shape) = &facts.shape {
        for c in shape.changes.iter().filter(|c| facts.in_scope(&c.change)) {
            let s = short(&c.change);
            for (part, flag, what) in [
                (
                    "cosmetic",
                    c.cosmetic,
                    "its formatting- and comment-only edits",
                ),
                ("contracts", c.hoistable, "its new contracts"),
            ] {
                if !flag {
                    continue;
                }
                if p.ask(question(
                    session,
                    format!("{part}:{}", c.change),
                    format!(
                        "{s} ({}) mixes {what} with the rest. Move them into a change below it?",
                        c.title
                    ),
                    vec![
                        choice(
                            "split",
                            "Split them out",
                            "jj-shape moves whole syntax units; the change keeps its id and tree.",
                        ),
                        choice("keep", "Keep them together", ""),
                    ],
                    vec![c.change.clone()],
                    None,
                ))
                .as_deref()
                    == Some("split")
                {
                    p.act(Action {
                        key: format!("{part}:{}", c.change),
                        label: format!("Move {what} of {s} into a change below it"),
                        kind: ActionKind::ShapeSplit {
                            change: c.change.clone(),
                            part: part.into(),
                        },
                        args: Vec::new(),
                        affected: vec![c.change.clone()],
                        reason: "jj-shape's split: a precursor below the change.".into(),
                        safe: false,
                        expect_parents: Vec::new(),
                    });
                }
            }
        }
    }

    // A change of only tests, right next to the behavior it covers.
    for c in graph.mutable() {
        if c.intent != ChangeIntent::TestHarness || !facts.in_scope(&c.change_id) {
            continue;
        }
        let children = graph.children_of(&c.change_id);
        let behavior: Vec<String> = c
            .parents
            .iter()
            .chain(children.iter())
            .cloned()
            .filter(|n| {
                facts.in_scope(n)
                    && graph.get(n).is_some_and(|b| {
                        b.intent == ChangeIntent::Behavioral && b.zone == Zone::Mutable
                    })
            })
            .collect();
        let [b] = behavior.as_slice() else { continue };
        if p.ask(question(
            session,
            format!("tests-into:{}", c.change_id),
            format!(
                "{} ({}) holds only tests, beside behavioral change {}. Bundle them?",
                short(&c.change_id),
                c.title(),
                short(b)
            ),
            vec![
                choice(
                    "squash",
                    format!("Squash them into {}", short(b)),
                    "The behavior carries its own tests.",
                ),
                choice(
                    "keep",
                    "Keep them separate",
                    "Characterization tests stay below the change they protect.",
                ),
            ],
            vec![c.change_id.clone(), b.clone()],
            Some("keep"),
        ))
        .as_deref()
            == Some("squash")
        {
            p.act(jj_action(
                format!("tests-into:{}", c.change_id),
                format!("Squash {} into {}", short(&c.change_id), short(b)),
                strings(&["squash", "--from", &c.change_id, "--into", b]),
                vec![c.change_id.clone(), b.clone()],
                "Tests travel with the behavior they cover.",
                false,
            ));
        }
    }
}

// ---------------------------------------------------------------------------
// Stage 4: the exact DAG normal form.

fn normal_form(
    p: &mut Proposal,
    graph: &JjrGraph,
    facts: &Facts,
    session: &NormalizeSession,
    diagnostics: &[GraphDiagnostic],
) {
    let _ = graph;
    match &facts.shape {
        Some(shape) => {
            if let Some(r) = &shape.refusal {
                p.refuse(&format!("shape-{}", r.kind), r.message.clone(), r.changes.clone());
            }
            for (step, args) in shape.steps.iter().zip(shape.step_args()) {
                let onto: Vec<String> = step.onto.iter().map(|o| short(o).to_owned()).collect();
                let mut action = jj_action(
                    format!("normal-form:{}", step.change),
                    format!("Move {} onto {}", short(&step.change), onto.join(" and ")),
                    args,
                    vec![step.change.clone()],
                    "The normal form: each change descends exactly from the changes it requires.",
                    true,
                );
                action.expect_parents = shape
                    .target
                    .as_ref()
                    .and_then(|t| t.get(&step.change).cloned())
                    .unwrap_or_else(|| step.onto.clone());
                p.act(action);
            }
        }
        None => p.advise(format!(
            "No jj-shape analysis{}: only jjr's intent checks run, without the code's own requirements.",
            facts
                .shape_note
                .as_ref()
                .map(|n| format!(" ({n})"))
                .unwrap_or_default()
        )),
    }

    // Intent order: structural below behavioral, unless the code couples them.
    for d in scoped(
        diagnostics,
        facts,
        DiagnosticCode::UnorderedStructuralAboveBehavioral,
    ) {
        let [b, s] = d.affected_changes.as_slice() else {
            continue;
        };
        let coupled = facts.shape.as_ref().map(|sh| sh.requires(b, s));
        match coupled {
            // The normal form moves it off `b` already.
            Some(false) => {}
            Some(true) => {
                let why = facts
                    .shape
                    .as_ref()
                    .map(|sh| sh.reasons(b, s).join("; "))
                    .filter(|w| !w.is_empty())
                    .unwrap_or_else(|| "through changes between them".into());
                let answer = p.ask(question(
                    session,
                    format!("coupled:{s}:{b}"),
                    format!(
                        "Structural change {} needs behavioral change {} ({why}), so it cannot sink below it. jjr will not relabel it on its own.",
                        short(s),
                        short(b)
                    ),
                    vec![
                        choice("reclassify", format!("Reclassify {} as behavioral", short(s)), "Keep the order; it is behavior after all."),
                        choice("refactor", "Intentional signature refactor", "Keep the order."),
                        choice("pin", "Pin the edge", "Keep the order and stop asking."),
                        choice("extract", "Extract the seam first", "Refuse this stage: go back to stage 3 and split the part it needs."),
                    ],
                    vec![s.clone(), b.clone()],
                    None,
                ));
                if answer.as_deref() == Some("extract") {
                    p.refuse(
                        "coupled",
                        format!(
                            "Go back to stage 3 and split the seam {} needs out of {}.",
                            short(s),
                            short(b)
                        ),
                        vec![s.clone(), b.clone()],
                    );
                }
            }
            None => {
                if p.ask(question(
                    session,
                    format!("order:{s}:{b}"),
                    format!(
                        "{} Without jj-shape, jjr cannot tell whether it needs {}.",
                        d.message,
                        short(b)
                    ),
                    vec![
                        choice(
                            "sink",
                            "Sink it below",
                            d.suggested_command.clone().unwrap_or_default(),
                        ),
                        choice("keep", "Keep the order", "It needs the behavior below it."),
                    ],
                    vec![s.clone(), b.clone()],
                    None,
                ))
                .as_deref()
                    == Some("sink")
                    && let Some(args) = d.suggested_args.clone()
                {
                    p.act(jj_action(
                        format!("sink:{s}"),
                        d.suggested_command.clone().unwrap_or_default(),
                        args,
                        vec![s.clone()],
                        d.message.clone(),
                        false,
                    ));
                }
            }
        }
    }

    // Without jj-shape, jjr's own ordering fixes are proposals to confirm.
    if facts.shape.is_none() {
        for d in scoped(diagnostics, facts, DiagnosticCode::ActivationNotOnTop) {
            let id = &d.affected_changes[0];
            if let Some(args) = d.suggested_args.clone()
                && p.ask(question(
                    session,
                    format!("float:{id}"),
                    d.message.clone(),
                    vec![
                        choice(
                            "float",
                            "Move the switch to the top",
                            d.suggested_command.clone().unwrap_or_default(),
                        ),
                        choice("keep", "Keep it where it is", ""),
                    ],
                    vec![id.clone()],
                    None,
                ))
                .as_deref()
                    == Some("float")
            {
                p.act(jj_action(
                    format!("float:{id}"),
                    d.suggested_command.clone().unwrap_or_default(),
                    args,
                    d.affected_changes.clone(),
                    d.message.clone(),
                    false,
                ));
            }
        }
    }

    // Fresh trunk() bases, after the normal form: its rebases name base
    // commits by id.
    for d in scoped(diagnostics, facts, DiagnosticCode::RootBehindTrunk).chain(scoped(
        diagnostics,
        facts,
        DiagnosticCode::UnevenArmBases,
    )) {
        let Some(args) = d.suggested_args.clone() else {
            p.advise(d.message.clone());
            continue;
        };
        let id = d.affected_changes.join(",");
        if p.ask(question(
            session,
            format!("base:{id}"),
            d.message.clone(),
            vec![
                choice(
                    "rebase",
                    "Rebase it",
                    d.suggested_command.clone().unwrap_or_default(),
                ),
                choice("keep", "Keep its base", "It stays where it was built."),
            ],
            d.affected_changes.clone(),
            Some("rebase"),
        ))
        .as_deref()
            == Some("rebase")
        {
            p.act(jj_action(
                format!("base:{id}"),
                d.suggested_command.clone().unwrap_or_default(),
                args,
                d.affected_changes.clone(),
                d.message.clone(),
                true,
            ));
        }
    }

    for d in scoped(diagnostics, facts, DiagnosticCode::DeepStack) {
        p.advise(format!(
            "{} Ask assess_dependency about its edges; stage 4 never linearizes or splits on its own.",
            d.message
        ));
    }
}

// ---------------------------------------------------------------------------
// Stage 5: verification & surgical fixups.

fn verification(p: &mut Proposal, facts: &Facts) {
    let Some(v) = &facts.verification else {
        p.advise("Nothing was verified.");
        return;
    };
    if let Some(hint) = &v.hint {
        p.advise(hint.clone());
    }
    if let Some(err) = &v.formatter.error {
        p.advise(format!("jj fix failed: {err}"));
    }
    let results: Vec<_> = v
        .results
        .iter()
        .filter(|r| facts.in_scope(&r.change_id))
        .collect();
    let unformatted: Vec<String> = results
        .iter()
        .filter(|r| r.formatted == Some(false))
        .map(|r| r.change_id.clone())
        .collect();
    if !unformatted.is_empty() {
        let revset = unformatted
            .iter()
            .map(|c| format!("change_id({c})"))
            .collect::<Vec<_>>()
            .join(" | ");
        p.act(jj_action(
            "fix".into(),
            format!(
                "Format {} change{} with jj fix",
                unformatted.len(),
                if unformatted.len() == 1 { "" } else { "s" }
            ),
            strings(&["fix", "--source", &revset]),
            unformatted,
            "The configured formatters would change these layers.",
            true,
        ));
    }
    for r in results
        .iter()
        .filter(|r| r.state == VerificationState::Red && r.tests_pass == Some(false))
    {
        let tail: String = r
            .output
            .lines()
            .rev()
            .take(3)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" / ");
        p.refuse(
            "red",
            format!(
                "{} ({}) fails the verify command: {tail}. Fix it and propose again, or skip this stage.",
                short(&r.change_id),
                r.title
            ),
            vec![r.change_id.clone()],
        );
    }
    for c in &facts.composition {
        let heads: Vec<&str> = c.heads.iter().map(|h| short(h)).collect();
        p.advise(format!(
            "Arms {} conflict when merged ({}). They land separately as they are; the extract-shared-primitive recipe moves what both need below them.",
            heads.join(" and "),
            c.conflicted_paths.join(", ")
        ));
    }
}

// ---------------------------------------------------------------------------
// Stage 6: polish & publish plan.

fn polish(
    p: &mut Proposal,
    graph: &JjrGraph,
    facts: &Facts,
    session: &NormalizeSession,
    diagnostics: &[GraphDiagnostic],
) {
    for d in scoped(diagnostics, facts, DiagnosticCode::UndescribedChange) {
        let id = &d.affected_changes[0];
        let Some(title) = facts.names.get(id) else {
            p.advise(d.message.clone());
            continue;
        };
        if p.ask(question(
            session,
            format!("describe:{id}"),
            format!("{} has no description.", short(id)),
            vec![
                choice("use", format!("Describe it as \"{title}\""), ""),
                choice("keep", "Leave it undescribed", ""),
            ],
            vec![id.clone()],
            None,
        ))
        .as_deref()
            == Some("use")
        {
            p.act(jj_action(
                format!("describe:{id}"),
                format!("Describe {} as \"{title}\"", short(id)),
                strings(&["describe", id, "-m", title]),
                vec![id.clone()],
                "A change says what it is for.",
                true,
            ));
        }
    }
    let remaining: Vec<String> = diagnostics
        .iter()
        .filter(|d| d.severity != crate::graph::Severity::Info)
        .filter(|d| d.affected_changes.iter().all(|c| facts.in_scope(c)))
        .filter(|d| d.code != DiagnosticCode::UndescribedChange)
        .map(|d| format!("{}: {}", d.code, d.message))
        .collect();
    if !remaining.is_empty() {
        p.advise(format!(
            "Still reported (the earlier stages' gates left these): {}",
            remaining.join(" · ")
        ));
    }
    let _ = graph;
    if facts.publish.is_empty() {
        p.advise("Nothing is ready to publish yet: verify_stack, then publish_plan, say what is.");
    } else {
        p.advise(format!(
            "Ready to publish (publish nothing from here; your forge tool or luvus does): {}",
            facts.publish.join(" ; ")
        ));
    }
}

// ---------------------------------------------------------------------------
// Previews.

/// One command a preview ran.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandRun {
    pub key: String,
    pub label: String,
    pub command: String,
    pub output: String,
    pub ok: bool,
}

/// One post-condition of a preview.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Check {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

/// How one change fares in a preview.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiffStatus {
    /// Its parents changed.
    Moved,
    /// Its parents are the same; its commit changed (content, description).
    Rewritten,
    New,
    Gone,
}

/// A change the preview moves, rewrites, makes or drops.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffRow {
    pub change: String,
    pub title: String,
    pub status: DiffStatus,
    pub before_parents: Vec<String>,
    pub after_parents: Vec<String>,
}

/// A proposal run on detached operations: what happened and whether it
/// may be integrated.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Preview {
    pub base_op: String,
    /// The detached chain's last operation; `None` when nothing ran.
    pub tip_op: Option<String>,
    pub commands: Vec<CommandRun>,
    pub checks: Vec<Check>,
    pub diff: Vec<DiffRow>,
    /// Why the preview could not run, if it could not.
    pub error: Option<String>,
}

impl Preview {
    pub fn ok(&self) -> bool {
        self.error.is_none()
            && self.commands.iter().all(|c| c.ok)
            && self.checks.iter().all(|c| c.ok)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_run_in_order_and_back_returns_to_the_newest_step() {
        let mut s = NormalizeSession::new("s1", "default", "op0", None, false);
        assert_eq!(s.scope, DEFAULT_SCOPE);
        assert_eq!(s.stage, Stage::Preflight);
        let checkpoint = |stage, before: &str, after: &str| StageCheckpoint {
            stage,
            before_op: before.into(),
            integrated_op: after.into(),
            undo_before: Some(before.into()),
            actions: Vec::new(),
        };
        s.complete(checkpoint(Stage::Preflight, "op0", "op0"));
        s.complete(checkpoint(Stage::Hygiene, "op0", "op1"));
        s.skip();
        assert_eq!(s.stage, Stage::Decomposition);
        s.decide("split:x", "keep");
        // Back undoes nothing for a skipped stage, and keeps decisions.
        assert!(s.back().is_none());
        assert_eq!(s.stage, Stage::SpecialNodes);
        assert_eq!(s.decisions.get("split:x"), Some("keep"));
        let undone = s.back().expect("stage 1 was applied");
        assert_eq!(undone.stage, Stage::Hygiene);
        assert!(undone.changed());
        assert_eq!(s.stage, Stage::Hygiene);
        let progress = s.progress();
        assert_eq!(progress[0].1, StageState::Done);
        assert_eq!(progress[1].1, StageState::Current);
        for stage in Stage::ALL.into_iter().skip(1) {
            s.complete(checkpoint(stage, "a", "b"));
        }
        assert_eq!(s.status, SessionStatus::Finished);
        assert_eq!(s.back().unwrap().stage, Stage::Polish);
        assert!(s.is_active());
    }

    #[test]
    fn the_effective_scope_leaves_out_fenced_work() {
        let mut s = NormalizeSession::new("s", "default", "op", Some("trunk()..@"), false);
        assert_eq!(s.effective_scope(), "(trunk()..@)");
        s.fenced_changes = vec!["kkkk".into(), "llll".into()];
        assert_eq!(
            s.effective_scope(),
            "(trunk()..@) ~ ::(change_id(kkkk) | change_id(llll))"
        );
        assert!(s.is_fenced("kkkk") && !s.is_fenced("mmmm"));
    }

    #[test]
    fn tangled_files_group_by_area_with_tests_apart() {
        let paths: Vec<String> = [
            "src/a.rs",
            "docs/x.md",
            "tests/a.rs",
            "src/b.rs",
            "README.md",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        let groups = path_groups(&paths);
        let names: Vec<&str> = groups.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, ["src", "docs", "tests", "top level"]);
        assert_eq!(groups[0].1, ["src/a.rs", "src/b.rs"]);
    }
}
