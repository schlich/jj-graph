//! The steppable normalizer's engine: [`jjr::normalize`] plans each stage,
//! this runs it.
//!
//! A session lives in a file in the repository's own directory
//! (`.jj/repo/jj-graph/normalize/<workspace>.json`), so the web UI, the MCP
//! server and a later process all step through the same one. Every stage is
//! proposed from the head operation, previewed on a detached chain of
//! operations (each step through the jjr guardrails, as a dry run is) with
//! post-condition checks, and applied with the cone checks of
//! [`crate::integrate`]. Going back and aborting take stages out the same
//! way, so no other workspace's work is ever rewound.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::path::PathBuf;

use jj_lib::backend::CommitId;
use jj_lib::object_id::ObjectId as _;
use jjr::graph::JjrGraph;
use jjr::jev::ChangeTriageInput;
use jjr::narrator::NamingInput;
use jjr::normalize as plan;
use jjr::normalize::ActionKind;
use jjr::normalize::Check;
use jjr::normalize::CommandRun;
use jjr::normalize::CompositionFact;
use jjr::normalize::DiffRow;
use jjr::normalize::DiffStatus;
use jjr::normalize::Facts;
use jjr::normalize::NormalizeSession;
use jjr::normalize::Preview;
use jjr::normalize::Proposal;
use jjr::normalize::SessionStatus;
use jjr::normalize::Stage;
use jjr::normalize::StageCheckpoint;
use jjr::normalize::TriageFact;
use jjr::normalize::TwinFact;
use jjr::normalize::TwinKind;
use jjr::normalize::WorkspaceFact;
use jjr::ui::build_normalize_view_model;
use serde_json::Value;
use serde_json::json;

use super::App;
use super::Session;
use super::display_command;
use crate::error::AppError;
use crate::error::AppResult;
use crate::integrate;
use crate::integrate::Integration;
use crate::integrate::Mode;
use crate::jj::JjCli;
use crate::jj::JjRun;
use crate::repo::RepoContext;
use crate::shape::ShapeTool;

/// How many times a stage is proposed again when its cone keeps moving.
const MAX_ATTEMPTS: usize = 3;
/// Commits of trunk() checked for a landed copy of each change.
const MAX_TWIN_CANDIDATES: usize = 300;
/// Operations read for each workspace's newest activity.
const MAX_ACTIVITY_OPS: usize = 300;

/// A revset that is exactly these changes.
fn changes(ids: &[String]) -> String {
    if ids.is_empty() {
        return "none()".into();
    }
    ids.iter()
        .map(|c| format!("change_id({c})"))
        .collect::<Vec<_>>()
        .join(" | ")
}

fn session_path(s: &Session) -> PathBuf {
    s.ctx
        .repo_path()
        .join("jj-graph")
        .join("normalize")
        .join(format!("{}.json", s.ctx.workspace_name()))
}

fn load_session(s: &Session) -> AppResult<Option<NormalizeSession>> {
    let path = session_path(s);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(None);
    };
    serde_json::from_str(&text).map(Some).map_err(|err| {
        AppError::bad(format!(
            "{} is not a session jj-graph reads: {err}",
            path.display()
        ))
    })
}

fn save_session(s: &Session, session: &NormalizeSession) -> AppResult<()> {
    let path = session_path(s);
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(path.parent().expect("a session file has a directory"))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(session)?)?;
        std::fs::rename(&tmp, &path)
    };
    write().map_err(|err| AppError::new(500, format!("Could not save the session: {err}")))
}

fn new_session_id() -> String {
    format!("n{:x}", jiff::Timestamp::now().as_millisecond())
}

/// Why a proposal cannot apply, for a person.
fn blockers(proposal: &Proposal) -> Option<String> {
    let mut parts: Vec<String> = proposal
        .open_questions()
        .iter()
        .map(|q| format!("answer {} ({})", q.key, q.prompt))
        .collect();
    parts.extend(proposal.refusals.iter().map(|r| r.message.clone()));
    (!parts.is_empty()).then(|| parts.join("; "))
}

impl App {
    fn normalize_session(&self, s: &Session) -> AppResult<NormalizeSession> {
        load_session(s)?.ok_or_else(|| {
            AppError::bad(
                "No normalization is running in this workspace. Start one with normalize_start.",
            )
        })
    }

    /// The graph a stage reasons about: the changes in scope, what they sit
    /// on, trunk(), and every working copy, with the scope's change ids.
    fn normalize_graph(
        &mut self,
        s: &Session,
        op: &str,
        session: &NormalizeSession,
    ) -> AppResult<(JjrGraph, Vec<String>)> {
        let scope = format!("({}) & mutable()", session.effective_scope());
        let repo = s.repo(op)?;
        let ids = s.ctx.change_ids(&repo, &scope, None)?;
        let revset = format!("({scope}) | parents({scope}) | present(trunk()) | working_copies()");
        let graph = self.graph_at(s, op, &revset)?;
        Ok((graph, ids))
    }

    fn workspace_facts(&self, s: &Session, op: &str) -> AppResult<Vec<WorkspaceFact>> {
        let repo = s.repo(op)?;
        let idle = s
            .ctx
            .workspace_idle_secs(&s.ctx.op(op)?, MAX_ACTIVITY_OPS)
            .unwrap_or_default();
        let ours = s.ctx.workspace_name();
        repo.view()
            .wc_commit_ids()
            .iter()
            .map(|(name, commit)| -> AppResult<WorkspaceFact> {
                let name = name.as_str().to_owned();
                let path = s.ctx.workspace_path(&name);
                Ok(WorkspaceFact {
                    exists: path.as_ref().is_some_and(|p| p.exists()),
                    path: path.map(|p| p.display().to_string()),
                    ours: name == ours,
                    wc_change: Some(
                        RepoContext::commit(&repo, commit)?
                            .change_id()
                            .reverse_hex(),
                    ),
                    wc_commit: Some(commit.hex()),
                    idle_secs: idle.get(&name).copied(),
                    name,
                })
            })
            .collect()
    }

    /// Mutable changes in scope whose work already landed in trunk().
    fn twin_facts(&self, s: &Session, op: &str, scope: &[String]) -> AppResult<Vec<TwinFact>> {
        if scope.is_empty() {
            return Ok(Vec::new());
        }
        let repo = s.repo(op)?;
        let scope_set = format!("({}) & mutable()", changes(scope));
        let candidates = s
            .ctx
            .revset_commit_ids(
                &repo,
                &format!("::trunk() ~ ::(parents(roots({scope_set})) & ::trunk())"),
                Some(MAX_TWIN_CANDIDATES),
            )
            .unwrap_or_default();
        let mut by_patch: HashMap<u64, CommitId> = HashMap::new();
        for c in &candidates {
            if let Some(sig) = s.ctx.patch_signature(&repo, c)? {
                by_patch.entry(sig).or_insert_with(|| c.clone());
            }
        }
        let mut twins = Vec::new();
        for commit in s.ctx.revset_commit_ids(&repo, &scope_set, None)? {
            let change = RepoContext::commit(&repo, &commit)?
                .change_id()
                .reverse_hex();
            let sig = s.ctx.patch_signature(&repo, &commit)?;
            let same = s
                .ctx
                .revset_commit_ids(&repo, &format!("change_id({change}) & ::trunk()"), Some(1))
                .unwrap_or_default();
            if let Some(landed) = same.first() {
                twins.push(TwinFact {
                    identical: sig == s.ctx.patch_signature(&repo, landed)?,
                    change,
                    commit: commit.hex(),
                    landed: landed.hex(),
                    kind: TwinKind::SameChange,
                });
            } else if let Some(landed) = sig.and_then(|sig| by_patch.get(&sig)) {
                twins.push(TwinFact {
                    change,
                    commit: commit.hex(),
                    landed: landed.hex(),
                    kind: TwinKind::SamePatch,
                    identical: true,
                });
            }
        }
        Ok(twins)
    }

    fn triage_facts(
        &self,
        s: &Session,
        op: &str,
        graph: &JjrGraph,
        scope: &[String],
    ) -> Vec<TriageFact> {
        scope
            .iter()
            .filter_map(|id| graph.get(id))
            .filter(|c| !c.current_commit.is_empty && !c.is_divergent)
            .map(|c| {
                let (diff_excerpt, touched_paths) = self
                    .revision_context(s, &c.change_id, op)
                    .unwrap_or_default();
                let r = self.jev.triage_change(&ChangeTriageInput {
                    change_id: c.change_id.clone(),
                    description: c.current_commit.description.clone(),
                    touched_paths,
                    diff_excerpt,
                    is_empty: false,
                    is_working_copy: c.is_working_copy,
                    mutable_parent_count: c
                        .parents
                        .iter()
                        .filter(|p| graph.get(p).is_some_and(|p| p.is_mutable()))
                        .count(),
                    is_conflicted: c.is_conflicted(),
                });
                TriageFact {
                    change: c.change_id.clone(),
                    entangled: r.answers.entangled.noul,
                    debug_or_secrets: r.answers.has_debug_or_secrets.noul,
                }
            })
            .collect()
    }

    fn shape_facts(
        &self,
        s: &Session,
        session: &NormalizeSession,
        graph: &JjrGraph,
        facts: &mut Facts,
    ) {
        match ShapeTool::find(&s.ctx) {
            None => {
                facts.shape_note = Some(
                    "jj-shape is off or not installed: put it on PATH, or name it with JJ_GRAPH_SHAPE or jj config jjr.shape-command".into(),
                );
            }
            Some(tool) => {
                let scope = format!("({}) & mutable()", session.effective_scope());
                // A megamerge is a composition, not a change that requires
                // nothing: it keeps its arms, as an anchor keeps its tree.
                let megamerges: Vec<String> = graph
                    .mutable()
                    .into_iter()
                    .filter(|c| graph.is_megamerge(c))
                    .map(|c| c.change_id.clone())
                    .collect();
                let anchors = (!megamerges.is_empty()).then(|| changes(&megamerges));
                match tool.analyze(&self.root, &scope, anchors.as_deref()) {
                    Ok(analysis) => facts.shape = Some(analysis),
                    Err(err) => facts.shape_note = Some(err),
                }
            }
        }
    }

    /// Sibling heads of the scope whose throwaway merge conflicts.
    fn composition_facts(
        &self,
        s: &Session,
        op: &str,
        scope: &[String],
    ) -> AppResult<Vec<CompositionFact>> {
        let repo = s.repo(op)?;
        let heads = s.ctx.change_ids(
            &repo,
            &format!("heads(({}) & mutable()) ~ empty()", changes(scope)),
            Some(8),
        )?;
        if heads.len() < 2 {
            return Ok(Vec::new());
        }
        let mark = "jj-graph normalize: composition probe";
        let mut args: Vec<String> =
            vec!["new".into(), "--no-edit".into(), "-m".into(), mark.into()];
        args.extend(heads.iter().map(|h| format!("change_id({h})")));
        let Ok(probe) = self.exec(s, &args, op) else {
            return Ok(Vec::new());
        };
        let Some(probe) = probe.op else {
            return Ok(Vec::new());
        };
        let rev = format!("description(exact:{:?})", format!("{mark}\n"));
        let conflicted = s
            .ctx
            .revset_commit_ids(
                &*s.repo(&probe)?,
                &format!("({rev}) & conflicts()"),
                Some(1),
            )
            .unwrap_or_default();
        if conflicted.is_empty() {
            return Ok(Vec::new());
        }
        let listed = self.jj.run(
            &["resolve", "--list", "-r", rev.as_str()],
            JjRun {
                at_op: Some(&probe),
                ok: &[0, 1, 2],
                ..Default::default()
            },
        );
        let conflicted_paths = listed
            .map(|out| {
                out.stdout
                    .lines()
                    .filter_map(|l| l.split_whitespace().next())
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        Ok(vec![CompositionFact {
            heads,
            conflicted_paths,
        }])
    }

    fn name_facts(
        &self,
        s: &Session,
        op: &str,
        graph: &JjrGraph,
        scope: &[String],
    ) -> BTreeMap<String, String> {
        scope
            .iter()
            .filter_map(|id| graph.get(id))
            .filter(|c| {
                !c.current_commit.is_empty && c.current_commit.description.trim().is_empty()
            })
            .map(|c| {
                let (diff_excerpt, touched_paths) = self
                    .revision_context(s, &c.change_id, op)
                    .unwrap_or_default();
                let name = self.narrator.suggest_change_name(&NamingInput {
                    change_id: Some(c.change_id.clone()),
                    description: String::new(),
                    touched_paths,
                    diff_excerpt,
                });
                (c.change_id.clone(), name.conventional_title)
            })
            .collect()
    }

    fn publish_facts(&self, graph: &JjrGraph, scope: &[String]) -> Vec<String> {
        let in_scope: BTreeSet<&str> = scope.iter().map(String::as_str).collect();
        let heads = graph.mutable().into_iter().filter(|c| {
            in_scope.contains(c.change_id.as_str())
                && !c.current_commit.is_empty
                && !graph
                    .children_of(&c.change_id)
                    .iter()
                    .any(|k| in_scope.contains(k.as_str()))
        });
        let mut commands = Vec::new();
        for h in heads {
            if let Ok(p) = self.runner.plan_layered_publish(graph, &h.change_id, None) {
                for c in p.commands {
                    if !commands.contains(&c) {
                        commands.push(c);
                    }
                }
            }
        }
        commands
    }

    /// What a stage needs read beyond the graph, cached by operation and
    /// scope: some of it (jj-shape, verification) takes a while.
    fn normalize_facts(
        &mut self,
        s: &Session,
        op: &str,
        session: &NormalizeSession,
        graph: &JjrGraph,
        scope: Vec<String>,
    ) -> AppResult<Facts> {
        let key = format!(
            "{op}\n{}\n{}",
            session.stage.as_str(),
            session.effective_scope()
        );
        if let Some(facts) = self.facts_cache.get(&key) {
            return Ok(facts);
        }
        let mut facts = Facts {
            op: op.to_owned(),
            ..Default::default()
        };
        match session.stage {
            Stage::Preflight => facts.workspaces = self.workspace_facts(s, op)?,
            Stage::Hygiene => facts.twins = self.twin_facts(s, op, &scope)?,
            Stage::SpecialNodes => {}
            Stage::Decomposition => {
                facts.triage = self.triage_facts(s, op, graph, &scope);
                self.shape_facts(s, session, graph, &mut facts);
            }
            Stage::NormalForm => self.shape_facts(s, session, graph, &mut facts),
            Stage::Verification => {
                let range = format!("({}) & mutable()", changes(&scope));
                facts.verification = Some(self.verify_at(s, op, &range)?);
                facts.composition = self.composition_facts(s, op, &scope)?;
            }
            Stage::Polish => {
                facts.names = self.name_facts(s, op, graph, &scope);
                facts.publish = self.publish_facts(graph, &scope);
            }
        }
        facts.scope = scope;
        self.facts_cache.insert(key, facts.clone());
        Ok(facts)
    }

    /// The current stage's proposal, read at `head`.
    fn normalize_proposal(
        &mut self,
        s: &Session,
        session: &NormalizeSession,
        head: &str,
    ) -> AppResult<Proposal> {
        let (graph, scope) = self.normalize_graph(s, head, session)?;
        let facts = self.normalize_facts(s, head, session, &graph, scope)?;
        Ok(plan::propose(session.stage, &graph, &facts, session))
    }

    /// Run a proposal on a detached chain of operations from `base`, each
    /// step through the guardrails, and check what it left.
    fn normalize_preview(
        &mut self,
        s: &Session,
        base: &str,
        proposal: &Proposal,
        session: &NormalizeSession,
    ) -> AppResult<Preview> {
        let key = format!(
            "{base}\n{}\n{}",
            serde_json::to_string(&proposal.actions).unwrap_or_default(),
            session.effective_scope()
        );
        if let Some(preview) = self.preview_cache.get(&key) {
            return Ok(preview);
        }
        let mut preview = Preview {
            base_op: base.to_owned(),
            ..Default::default()
        };
        let mut at = base.to_owned();
        for a in &proposal.actions {
            let mut run = CommandRun {
                key: a.key.clone(),
                label: a.label.clone(),
                ..Default::default()
            };
            match &a.kind {
                ActionKind::Snapshot { workspace, path } => {
                    run.command = format!("jj -R {path} util snapshot");
                    run.output = format!(
                        "Runs for real in workspace {workspace} when the stage is applied."
                    );
                    run.ok = true;
                }
                ActionKind::Jj => {
                    run.command = display_command(&a.args);
                    let verdict = self.guard(s, &a.args, &at)?;
                    if let Some(first) = verdict.blockers.first() {
                        run.output = format!("{}: {}", first.rule_name, first.message);
                    } else {
                        match self.exec(s, &a.args, &at) {
                            Ok(r) => {
                                if let Some(op) = r.op {
                                    at = op;
                                }
                                run.output = r.output;
                                run.ok = true;
                            }
                            Err(err) => run.output = err.message,
                        }
                    }
                }
                ActionKind::ShapeSplit { change, part } => {
                    run.command = format!(
                        "jj-shape split --change {} --part {part}",
                        jjr::types::short(change)
                    );
                    match ShapeTool::find(&s.ctx) {
                        None => run.output = "jj-shape is not installed.".into(),
                        Some(tool) => match tool.split(&self.root, &at, change, part) {
                            Ok(Some(op)) => {
                                at = op;
                                run.ok = true;
                            }
                            Ok(None) => {
                                run.output = "Nothing of the change moves.".into();
                                run.ok = true;
                            }
                            Err(err) => run.output = err,
                        },
                    }
                }
            }
            let ok = run.ok;
            preview.commands.push(run);
            if !ok {
                preview.error = Some(format!("{} did not run.", a.label));
                break;
            }
        }
        if at != base && preview.error.is_none() {
            preview.checks = self.normalize_checks(s, base, &at, proposal, session)?;
            preview.diff = self.normalize_diff(s, base, &at, session)?;
            preview.tip_op = Some(at);
        }
        self.preview_cache.insert(key, preview.clone());
        Ok(preview)
    }

    /// The post-conditions a stage's tip must meet before it is integrated.
    fn normalize_checks(
        &mut self,
        s: &Session,
        base: &str,
        tip: &str,
        proposal: &Proposal,
        session: &NormalizeSession,
    ) -> AppResult<Vec<Check>> {
        let (before, after) = (s.repo(base)?, s.repo(tip)?);
        let mut checks = Vec::new();

        let fenced = proposal
            .fences
            .as_ref()
            .map(|f| f.changes.clone())
            .unwrap_or_else(|| session.fenced_changes.clone());
        if !fenced.is_empty() {
            let rs = changes(&fenced);
            let read = |repo| -> AppResult<Vec<CommitId>> {
                let mut ids = s.ctx.revset_commit_ids(repo, &rs, None)?;
                ids.sort();
                Ok(ids)
            };
            let ok = read(&before)? == read(&after)?;
            checks.push(Check {
                name: "fences".into(),
                ok,
                detail: if ok {
                    format!("{} fenced change(s) untouched", fenced.len())
                } else {
                    "a fenced change would be rewritten".into()
                },
            });
        }

        let conflicted = |repo| -> AppResult<BTreeSet<String>> {
            Ok(s.ctx
                .change_ids(repo, "conflicts() & mutable()", None)?
                .into_iter()
                .collect())
        };
        let new: Vec<String> = conflicted(&after)?
            .difference(&conflicted(&before)?)
            .map(|c| jjr::types::short(c).to_owned())
            .collect();
        checks.push(Check {
            name: "conflicts".into(),
            ok: new.is_empty(),
            detail: if new.is_empty() {
                "no new conflicts".into()
            } else {
                format!("new conflicts in {}", new.join(", "))
            },
        });

        // Other workspaces' working copies, unless this stage includes them.
        let included: BTreeSet<&str> = proposal
            .actions
            .iter()
            .filter_map(|a| match &a.kind {
                ActionKind::Snapshot { workspace, .. } => Some(workspace.as_str()),
                _ => None,
            })
            .collect();
        let ours = s.ctx.workspace_name();
        let moved: Vec<String> = before
            .view()
            .wc_commit_ids()
            .iter()
            .filter(|(name, _)| name.as_str() != ours && !included.contains(name.as_str()))
            .filter(|(name, commit)| after.view().wc_commit_ids().get(*name) != Some(*commit))
            .map(|(name, _)| name.as_str().to_owned())
            .collect();
        checks.push(Check {
            name: "working copies".into(),
            ok: moved.is_empty(),
            detail: if moved.is_empty() {
                "other workspaces' working copies untouched".into()
            } else {
                format!("would rewrite the working copy of {}", moved.join(", "))
            },
        });

        // The normal form's planned parents, and each moved change's own diff.
        let planned: Vec<&plan::Action> = proposal
            .actions
            .iter()
            .filter(|a| !a.expect_parents.is_empty())
            .collect();
        if !planned.is_empty() {
            let mut wrong = Vec::new();
            let mut changed = Vec::new();
            for a in planned {
                let change = &a.affected[0];
                let rev = format!("change_id({change})");
                let Ok(commit) = s.ctx.single_commit(&after, &rev) else {
                    wrong.push(jjr::types::short(change).to_owned());
                    continue;
                };
                let mut parents: Vec<String> = Vec::new();
                for p in commit.parent_ids() {
                    let pc = RepoContext::commit(&after, p)?;
                    let pid = pc.change_id().reverse_hex();
                    parents.push(if a.expect_parents.contains(&pid) {
                        pid
                    } else {
                        p.hex()
                    });
                }
                parents.sort();
                let mut expected = a.expect_parents.clone();
                expected.sort();
                if parents != expected {
                    wrong.push(jjr::types::short(change).to_owned());
                }
                let was = s.ctx.single_commit(&before, &rev)?;
                if s.ctx.patch_signature(&before, was.id())?
                    != s.ctx.patch_signature(&after, commit.id())?
                {
                    changed.push(jjr::types::short(change).to_owned());
                }
            }
            checks.push(Check {
                name: "planned parents".into(),
                ok: wrong.is_empty(),
                detail: if wrong.is_empty() {
                    "every moved change is on its planned parents".into()
                } else {
                    format!("not on their planned parents: {}", wrong.join(", "))
                },
            });
            checks.push(Check {
                name: "own diffs".into(),
                ok: changed.is_empty(),
                detail: if changed.is_empty() {
                    "every moved change keeps its own diff".into()
                } else {
                    format!("their own diffs would change: {}", changed.join(", "))
                },
            });
        }
        Ok(checks)
    }

    /// The changes a preview moves, rewrites, makes or drops.
    fn normalize_diff(
        &mut self,
        s: &Session,
        base: &str,
        tip: &str,
        session: &NormalizeSession,
    ) -> AppResult<Vec<DiffRow>> {
        let scope = format!(
            "(({}) & mutable()) | working_copies()",
            session.effective_scope()
        );
        let before = self.view(s, base, &scope)?;
        let after = self.view(s, tip, &scope)?;
        let index =
            |nodes: &[jjr::graph::GraphNode]| -> BTreeMap<String, (String, String, Vec<String>)> {
                let by_commit: HashMap<&str, &str> = nodes
                    .iter()
                    .map(|n| (n.id.as_str(), n.change.as_str()))
                    .collect();
                nodes
                    .iter()
                    .map(|n| {
                        let parents = n
                            .parents
                            .iter()
                            .map(|p| {
                                by_commit.get(p.as_str()).map_or_else(
                                    || p[..p.len().min(12)].to_owned(),
                                    |c| c[..c.len().min(12)].to_owned(),
                                )
                            })
                            .collect();
                        (
                            n.change.clone(),
                            (
                                n.id.clone(),
                                n.description.lines().next().unwrap_or("").to_owned(),
                                parents,
                            ),
                        )
                    })
                    .collect()
            };
        let (b, a) = (index(&before), index(&after));
        let mut rows = Vec::new();
        for change in b.keys().chain(a.keys()).collect::<BTreeSet<_>>() {
            let row = match (b.get(change), a.get(change)) {
                (Some(x), Some(y)) if x.0 == y.0 => continue,
                (Some(x), Some(y)) => DiffRow {
                    change: change.clone(),
                    title: y.1.clone(),
                    status: if x.2 == y.2 {
                        DiffStatus::Rewritten
                    } else {
                        DiffStatus::Moved
                    },
                    before_parents: x.2.clone(),
                    after_parents: y.2.clone(),
                },
                (Some(x), None) => DiffRow {
                    change: change.clone(),
                    title: x.1.clone(),
                    status: DiffStatus::Gone,
                    before_parents: x.2.clone(),
                    after_parents: Vec::new(),
                },
                (None, Some(y)) => DiffRow {
                    change: change.clone(),
                    title: y.1.clone(),
                    status: DiffStatus::New,
                    before_parents: Vec::new(),
                    after_parents: y.2.clone(),
                },
                (None, None) => continue,
            };
            rows.push(row);
        }
        Ok(rows)
    }

    /// The session, its current stage's proposal, (with `preview`) the
    /// proposal run on detached operations, and the `view` front ends draw
    /// from all three.
    fn normalize_view(
        &mut self,
        s: &Session,
        session: &NormalizeSession,
        preview: bool,
    ) -> AppResult<Value> {
        if !session.is_active() {
            let view = build_normalize_view_model(session, None, None);
            return Ok(
                json!({ "session": session, "proposal": null, "preview": null, "view": view }),
            );
        }
        let head = self.snapshot(s)?;
        let proposal = self.normalize_proposal(s, session, &head)?;
        let shown = if preview {
            Some(self.normalize_preview(s, &head, &proposal, session)?)
        } else {
            None
        };
        let view = build_normalize_view_model(session, Some(&proposal), shown.as_ref());
        Ok(json!({ "session": session, "proposal": proposal, "preview": shown, "view": view }))
    }

    pub(super) fn normalize_status(&mut self, s: &Session, preview: bool) -> AppResult<Value> {
        match load_session(s)? {
            Some(session) => self.normalize_view(s, &session, preview),
            None => Ok(json!({ "session": null, "proposal": null, "preview": null, "view": null })),
        }
    }

    pub(super) fn normalize_start(
        &mut self,
        s: &Session,
        scope: Option<&str>,
        auto_safe: bool,
    ) -> AppResult<Value> {
        if let Some(existing) = load_session(s)?
            && existing.is_active()
        {
            return Err(AppError::bad(format!(
                "Normalization {} is already at stage {}. Continue it, or abort it first.",
                existing.session_id, existing.stage
            )));
        }
        let head = self.snapshot(s)?;
        let session = NormalizeSession::new(
            new_session_id(),
            s.ctx.workspace_name(),
            &head,
            scope,
            auto_safe,
        );
        // A scope that does not parse is refused before anything is saved.
        s.ctx
            .change_ids(&*s.repo(&head)?, &session.effective_scope(), Some(1))?;
        save_session(s, &session)?;
        if auto_safe {
            return self.normalize_apply_safe(s, session, false);
        }
        self.normalize_view(s, &session, true)
    }

    pub(super) fn normalize_decide(
        &mut self,
        s: &Session,
        key: &str,
        choice: &str,
    ) -> AppResult<Value> {
        let mut session = self.normalize_session(s)?;
        if !session.is_active() {
            return Err(AppError::bad("The normalization is over; start another."));
        }
        let head = self.snapshot(s)?;
        let proposal = self.normalize_proposal(s, &session, &head)?;
        let question = proposal.question(key).ok_or_else(|| {
            let keys: Vec<&str> = proposal.questions.iter().map(|q| q.key.as_str()).collect();
            AppError::bad(format!(
                "Stage {} asks no question {key:?}. It asks: {}.",
                session.stage,
                if keys.is_empty() {
                    "nothing".to_owned()
                } else {
                    keys.join(", ")
                }
            ))
        })?;
        if !question.options.iter().any(|o| o.id == choice) {
            let ids: Vec<&str> = question.options.iter().map(|o| o.id.as_str()).collect();
            return Err(AppError::bad(format!(
                "{key} takes one of: {}.",
                ids.join(", ")
            )));
        }
        session.decide(key, choice);
        save_session(s, &session)?;
        self.normalize_view(s, &session, true)
    }

    /// Apply the current stage: propose it on the head, preview it, and
    /// integrate it beside other workspaces; proposed again when the cone
    /// moved meanwhile.
    fn apply_stage(&mut self, s: &Session, session: &mut NormalizeSession) -> AppResult<()> {
        let mut snapshotted = false;
        for _ in 0..MAX_ATTEMPTS {
            let head = self.snapshot(s)?;
            let proposal = self.normalize_proposal(s, session, &head)?;
            if let Some(why) = blockers(&proposal) {
                return Err(AppError::bad(format!(
                    "Stage {} cannot apply yet: {why}.",
                    session.stage
                )));
            }
            // Included workspaces' edits are snapshotted for real, once,
            // before anything is rewritten; then the stage is proposed on
            // the head that left.
            let snapshots: Vec<(String, String)> = proposal
                .actions
                .iter()
                .filter_map(|a| match &a.kind {
                    ActionKind::Snapshot { workspace, path } => {
                        Some((workspace.clone(), path.clone()))
                    }
                    _ => None,
                })
                .collect();
            if !snapshots.is_empty() && !snapshotted {
                for (workspace, path) in snapshots {
                    JjCli::new(std::path::Path::new(&path))
                        .run(&["util", "snapshot"], JjRun::default())
                        .map_err(|err| {
                            AppError::bad(format!(
                                "Could not snapshot workspace {workspace}: {}",
                                err.message
                            ))
                        })?;
                }
                snapshotted = true;
                continue;
            }
            let preview = self.normalize_preview(s, &head, &proposal, session)?;
            if !preview.ok() {
                let failed: Vec<String> = preview
                    .checks
                    .iter()
                    .filter(|c| !c.ok)
                    .map(|c| format!("{}: {}", c.name, c.detail))
                    .chain(preview.error.clone())
                    .chain(
                        preview
                            .commands
                            .iter()
                            .filter(|c| !c.ok)
                            .map(|c| format!("{}: {}", c.command, c.output)),
                    )
                    .collect();
                return Err(AppError::bad(format!(
                    "Stage {}'s preview did not pass: {}.",
                    session.stage,
                    failed.join("; ")
                )));
            }
            let labels: Vec<String> = proposal.actions.iter().map(|a| a.label.clone()).collect();
            let stage = session.stage;
            let checkpoint = match &preview.tip_op {
                // Nothing to write: the stage's invariant already holds.
                None => StageCheckpoint {
                    stage,
                    before_op: head.clone(),
                    integrated_op: head.clone(),
                    undo_before: None,
                    actions: labels,
                },
                Some(tip) => {
                    match integrate::integrate(&s.ctx, &self.jj, &head, tip, Mode::Plan)? {
                        Integration::Done(done) => {
                            self.update_stale()?;
                            StageCheckpoint {
                                stage,
                                before_op: head.clone(),
                                integrated_op: done.op,
                                undo_before: done.before,
                                actions: labels,
                            }
                        }
                        Integration::Stale { .. } => continue,
                        raced => {
                            return Err(AppError::bad(
                                integrate::refusal(&raced).unwrap_or_default(),
                            ));
                        }
                    }
                }
            };
            if stage == Stage::Preflight
                && let Some(f) = &proposal.fences
            {
                session.foreign_fences = f.workspaces.clone();
                session.fenced_changes = f.changes.clone();
            }
            session.complete(checkpoint);
            return Ok(());
        }
        Err(AppError::bad(format!(
            "The repository kept changing what stage {} depends on; nothing was applied. Apply again.",
            session.stage
        )))
    }

    /// Apply the current stage when `apply_current` asks for it and, with
    /// auto-safe, every following stage that has nothing to settle and
    /// previews clean; stop at the first that needs a person.
    fn normalize_apply_safe(
        &mut self,
        s: &Session,
        mut session: NormalizeSession,
        apply_current: bool,
    ) -> AppResult<Value> {
        let mut first = apply_current;
        while session.is_active() {
            if !first {
                let head = self.snapshot(s)?;
                let proposal = self.normalize_proposal(s, &session, &head)?;
                if !session.auto_safe || !proposal.is_safe() {
                    break;
                }
                let preview = self.normalize_preview(s, &head, &proposal, &session)?;
                if !preview.ok() {
                    break;
                }
            }
            first = false;
            let result = self.apply_stage(s, &mut session);
            save_session(s, &session)?;
            result?;
            if !session.auto_safe {
                break;
            }
        }
        self.normalize_view(s, &session, true)
    }

    pub(super) fn normalize_apply(&mut self, s: &Session) -> AppResult<Value> {
        let session = self.normalize_session(s)?;
        if !session.is_active() {
            return Err(AppError::bad("The normalization is over; start another."));
        }
        self.normalize_apply_safe(s, session, true)
    }

    pub(super) fn normalize_skip(&mut self, s: &Session) -> AppResult<Value> {
        let mut session = self.normalize_session(s)?;
        if !session.is_active() {
            return Err(AppError::bad("The normalization is over; start another."));
        }
        session.skip();
        save_session(s, &session)?;
        self.normalize_view(s, &session, true)
    }

    /// Take a checkpoint's stage back out, keeping everyone else's work.
    fn undo_checkpoint(&mut self, s: &Session, checkpoint: &StageCheckpoint) -> AppResult<()> {
        if !checkpoint.changed() {
            return Ok(());
        }
        let before = checkpoint.undo_before.as_deref().ok_or_else(|| {
            AppError::bad(format!(
                "Stage {} was merged with several concurrent operations at once, so it cannot be taken back out on its own. Inspect the operation log.",
                checkpoint.stage
            ))
        })?;
        self.snapshot(s)?;
        match integrate::undo(&s.ctx, &self.jj, &checkpoint.integrated_op, before)? {
            Integration::Done(_) => {
                self.update_stale()?;
                Ok(())
            }
            other => Err(AppError::bad(format!(
                "Stage {} was not taken back out. {}",
                checkpoint.stage,
                integrate::refusal(&other).unwrap_or_default()
            ))),
        }
    }

    pub(super) fn normalize_back(&mut self, s: &Session) -> AppResult<Value> {
        let mut session = self.normalize_session(s)?;
        if session.status == SessionStatus::Aborted {
            return Err(AppError::bad(
                "The normalization was aborted; start another.",
            ));
        }
        let Some((_, applied)) = session.last_step() else {
            return Err(AppError::bad("There is no earlier stage to go back to."));
        };
        if let Some(checkpoint) = applied.cloned() {
            self.undo_checkpoint(s, &checkpoint)?;
        }
        session.back();
        save_session(s, &session)?;
        self.normalize_view(s, &session, true)
    }

    pub(super) fn normalize_abort(&mut self, s: &Session) -> AppResult<Value> {
        let mut session = self.normalize_session(s)?;
        if session.status == SessionStatus::Aborted {
            return Err(AppError::bad("The normalization was already aborted."));
        }
        while let Some(checkpoint) = session.checkpoints.last().cloned() {
            if let Err(err) = self.undo_checkpoint(s, &checkpoint) {
                save_session(s, &session)?;
                return Err(err);
            }
            session.checkpoints.pop();
        }
        session.status = SessionStatus::Aborted;
        save_session(s, &session)?;
        self.normalize_view(s, &session, false)
    }
}
