//! Making a detached chain of operations real beside other workspaces.
//!
//! A dry run, a normalization stage and an undo are each a chain of
//! operations that jj left out of the operation log, from a `base` operation
//! to a `tip`. `jj op integrate <tip>` makes the chain real. When other
//! operations landed after `base` (another workspace's snapshot, an agent's
//! commit), jj merges them with the chain. That merge is safe only when they
//! left alone everything the chain depends on, its *cone*: the commits it
//! rewrites or abandons, their parents and children, the parents of the
//! commits it makes, `trunk()`, and the bookmarks on any of those or that it
//! moves.
//!
//! [`integrate`] checks the cone before integrating, so unrelated operations
//! never stop a plan and related ones send it back to be replayed on the new
//! head. After integrating, it checks that the cone came out exactly as the
//! chain left it and that no one else's work was rewritten by the merge;
//! otherwise it takes the chain back out with the same undo as [`undo`].
//!
//! An undo restores the operation the chain was merged onto, as a new
//! operation on top of the integration, and integrates that, so jj merges it
//! with anything that happened since: only the chain's own effect goes. A
//! plain `jj op restore` would also rewind every other workspace, and reverting
//! the chain's operations one by one (`jj op revert`) can leave changes
//! divergent when a racing operation rewrote the same change; restoring on
//! top of the integration does neither.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::HashSet;
use std::sync::LazyLock;

use jj_lib::backend::ChangeId;
use jj_lib::backend::CommitId;
use jj_lib::object_id::ObjectId as _;
use jj_lib::repo::ReadonlyRepo;
use jj_lib::revset::UserRevsetExpression;
use regex::Regex;
use serde::Serialize;

use crate::error::AppError;
use crate::error::AppResult;
use crate::jj::JjCli;
use crate::jj::JjRun;
use crate::repo::ReadResult;
use crate::repo::RepoContext;

static UNINTEGRATED_OP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"--no-integrate-operation was requested: ([0-9a-f]+)").unwrap());

/// What a chain of operations depends on, read at the operation it starts
/// from, and what it leaves at its tip.
#[derive(Clone, Debug, Default)]
pub struct Cone {
    /// Commits visible at the base that the chain rewrites or abandons.
    removed: HashSet<CommitId>,
    /// Commits visible at the tip that the chain made or rewrote.
    added: HashSet<CommitId>,
    /// Commits visible at the base that the chain depends on: the ones it
    /// removes, their parents and children, and the parents of the ones it
    /// adds.
    commits: HashSet<CommitId>,
    /// Every change the chain rewrites, abandons or makes.
    changes: BTreeSet<ChangeId>,
    /// `trunk()` at the base, when it resolves.
    trunk: Option<CommitId>,
    /// Bookmarks on the cone's commits or moved by the chain, with their
    /// targets at the base and at the tip.
    bookmarks: BTreeMap<String, (Vec<CommitId>, Vec<CommitId>)>,
}

fn short_commit(id: &CommitId) -> String {
    id.hex().chars().take(8).collect()
}

fn short_change(id: &ChangeId) -> String {
    id.reverse_hex().chars().take(8).collect()
}

fn describe(repo: &ReadonlyRepo, id: &CommitId) -> String {
    format!(
        "{} ({})",
        short_commit(id),
        RepoContext::commit_title(repo, id)
    )
}

impl Cone {
    /// The cone of the chain from `base` to `tip`.
    pub fn of_chain(
        ctx: &RepoContext,
        base: &ReadonlyRepo,
        tip: &ReadonlyRepo,
    ) -> ReadResult<Self> {
        let (removed, added) = ctx.visible_diff(base, tip)?;
        let visible_at_base =
            UserRevsetExpression::commits(base.view().heads().iter().cloned().collect())
                .ancestors();
        let changed =
            UserRevsetExpression::commits(removed.iter().chain(&added).cloned().collect());
        let parents =
            ctx.expression_commit_ids(tip, &changed.parents().intersection(&visible_at_base))?;
        let children = ctx.expression_commit_ids(
            base,
            &UserRevsetExpression::commits(removed.clone()).children(),
        )?;
        let mut commits: HashSet<CommitId> = removed.iter().cloned().collect();
        commits.extend(parents);
        commits.extend(children);
        let mut changes = BTreeSet::new();
        for id in removed.iter().chain(&added) {
            changes.insert(RepoContext::commit(tip, id)?.change_id().clone());
        }
        let at_base = RepoContext::bookmark_targets(base);
        let at_tip = RepoContext::bookmark_targets(tip);
        let names: BTreeSet<&String> = at_base.keys().chain(at_tip.keys()).collect();
        let mut bookmarks = BTreeMap::new();
        for name in names {
            let before = at_base.get(name).cloned().unwrap_or_default();
            let after = at_tip.get(name).cloned().unwrap_or_default();
            if before != after || before.iter().any(|c| commits.contains(c)) {
                bookmarks.insert(name.clone(), (before, after));
            }
        }
        Ok(Self {
            removed: removed.into_iter().collect(),
            added: added.into_iter().collect(),
            commits,
            changes,
            trunk: ctx.trunk_commit(base),
            bookmarks,
        })
    }

    /// Whether the chain changes nothing at all.
    pub fn is_empty(&self) -> bool {
        self.removed.is_empty()
            && self.added.is_empty()
            && self.bookmarks.iter().all(|(_, (a, b))| a == b)
    }

    /// The changes the chain rewrites, abandons or makes, as reverse-hex ids.
    pub fn change_ids(&self) -> Vec<String> {
        self.changes.iter().map(ChangeId::reverse_hex).collect()
    }

    /// The commits visible at the base that the chain rewrites or abandons, as hex ids.
    pub fn removed_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.removed.iter().map(CommitId::hex).collect();
        ids.sort();
        ids
    }

    /// What the operations from the base to `now` did to the cone; empty when
    /// they left it alone, so integrating the chain beside them is safe.
    pub fn moved(
        &self,
        ctx: &RepoContext,
        base: &ReadonlyRepo,
        now: &ReadonlyRepo,
    ) -> ReadResult<Vec<String>> {
        let (gone, new) = ctx.visible_diff(base, now)?;
        let mut reasons = Vec::new();
        for id in gone.iter().filter(|id| self.commits.contains(id)) {
            reasons.push(format!("{} was rewritten or abandoned", describe(base, id)));
        }
        for id in &new {
            let commit = RepoContext::commit(now, id)?;
            if let Some(p) = commit
                .parent_ids()
                .iter()
                .find(|p| self.removed.contains(p))
            {
                reasons.push(format!(
                    "{} was made on {}, which the plan rewrites",
                    describe(now, id),
                    describe(base, p)
                ));
            } else if self.changes.contains(commit.change_id()) {
                reasons.push(format!(
                    "change {} was rewritten",
                    short_change(commit.change_id())
                ));
            }
        }
        if ctx.trunk_commit(now) != self.trunk {
            reasons.push("trunk() moved".into());
        }
        let marks = RepoContext::bookmark_targets(now);
        for (name, (before, _)) in &self.bookmarks {
            if marks.get(name).cloned().unwrap_or_default() != *before {
                reasons.push(format!("bookmark {name} moved"));
            }
        }
        for (name, targets) in &marks {
            if !self.bookmarks.contains_key(name)
                && targets.iter().any(|t| self.commits.contains(t))
            {
                reasons.push(format!(
                    "bookmark {name} was set on a commit the plan depends on"
                ));
            }
        }
        Ok(reasons)
    }

    /// What went wrong when jj merged the chain's tip with `other`, the
    /// operations that landed while it was being integrated, into
    /// `integrated`: a change the chain touched that came out differently or
    /// divergent, a bookmark it moved that came out differently, and (for a
    /// plan) anyone else's commit that the merge itself rewrote.
    pub fn raced(
        &self,
        ctx: &RepoContext,
        tip: &ReadonlyRepo,
        other: &ReadonlyRepo,
        integrated: &ReadonlyRepo,
        mode: Mode,
    ) -> ReadResult<Vec<String>> {
        let mut reasons = Vec::new();
        // Divergence the chain itself leaves (an undo restoring a divergent
        // change, say) is what it meant; only the merge's own counts.
        for change in &self.changes {
            let at_tip = RepoContext::visible_commits(tip, change)?;
            let after = RepoContext::visible_commits(integrated, change)?;
            if after == at_tip {
                continue;
            }
            if after.len() > 1 {
                reasons.push(format!("change {} became divergent", short_change(change)));
            } else if mode == Mode::Plan {
                reasons.push(format!(
                    "change {} came out differently",
                    short_change(change)
                ));
            }
        }
        let marks = RepoContext::bookmark_targets(integrated);
        for (name, (_, at_tip)) in &self.bookmarks {
            let after = marks.get(name).cloned().unwrap_or_default();
            if after != *at_tip && (after.len() > 1 || mode == Mode::Plan) {
                reasons.push(format!("bookmark {name} came out differently"));
            }
        }
        if mode == Mode::Plan {
            // Everything the other side shows survives the merge, except
            // what the chain itself removed.
            let (gone, _) = ctx.visible_diff(other, integrated)?;
            for id in gone.iter().filter(|id| !self.removed.contains(id)) {
                reasons.push(format!(
                    "{}, made meanwhile, would be rewritten",
                    describe(other, id)
                ));
            }
        }
        Ok(reasons)
    }
}

/// How to integrate a chain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// A plan that can be replayed: refused as stale when operations since
    /// its base touched its cone, and taken back out when a racing operation
    /// changes how it lands or has its own work rewritten by it.
    Plan,
    /// An undo, which cannot be replayed: integrated over whatever happened
    /// since, and taken back out only when it leaves a change or bookmark
    /// it touches divergent.
    Undo,
}

/// A chain that is part of the operation log now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Integrated {
    /// The operation that made the chain part of the log: its tip, or jj's
    /// merge of it with operations that landed meanwhile.
    pub op: String,
    /// The operation the chain was merged onto. Restoring it on top of `op`
    /// undoes the chain and nothing else ([`undo`]). `None` when jj merged
    /// the chain with several concurrent operations at once.
    pub before: Option<String>,
    /// Whether jj merged the chain with operations that landed meanwhile.
    pub merged: bool,
}

/// How integrating a chain ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Integration {
    /// The chain is part of the operation log.
    Done(Integrated),
    /// Nothing was integrated: operations since the base changed what the
    /// chain depends on. Replay it on `head`.
    Stale { head: String, reasons: Vec<String> },
    /// An operation raced the integration and the merge came out wrong; the
    /// chain was taken back out again (`undone`, the undo's operation) or,
    /// when it could not be, left for a person to inspect.
    Raced {
        reasons: Vec<String>,
        undone: Option<String>,
    },
}

/// Run one command on top of operation `at` without integrating it, and
/// return the full id of the operation it made.
pub fn detached(ctx: &RepoContext, jj: &JjCli, at: &str, args: &[&str]) -> AppResult<String> {
    let mut argv = vec!["--no-integrate-operation"];
    argv.extend_from_slice(args);
    let out = jj.run(
        &argv,
        JjRun {
            at_op: Some(at),
            ..Default::default()
        },
    )?;
    let short = UNINTEGRATED_OP
        .captures(&out.stderr)
        .map(|c| c[1].to_owned())
        .ok_or_else(|| {
            AppError::bad(format!(
                "jj {} made no operation: {}",
                args.join(" "),
                out.stderr.trim()
            ))
        })?;
    Ok(ctx.op(&short)?.id().hex())
}

/// Make the chain from `base` to `tip` part of the operation log, checking
/// its cone before (for a plan) and after; see the module documentation.
pub fn integrate(
    ctx: &RepoContext,
    jj: &JjCli,
    base: &str,
    tip: &str,
    mode: Mode,
) -> AppResult<Integration> {
    // Operations may be named by prefix (jj prints short ids); compare full ones.
    let (base, tip) = (ctx.op(base)?.id().hex(), ctx.op(tip)?.id().hex());
    let (base, tip) = (base.as_str(), tip.as_str());
    let base_repo = ctx.repo_at_id(base)?;
    let tip_repo = ctx.repo_at_id(tip)?;
    let cone = Cone::of_chain(ctx, &base_repo, &tip_repo)?;
    let now = ctx.head_op()?.id().hex();
    if mode == Mode::Plan && now != base {
        let now_repo = ctx.repo_at_id(&now)?;
        let reasons = cone.moved(ctx, &base_repo, &now_repo)?;
        if !reasons.is_empty() {
            return Ok(Integration::Stale { head: now, reasons });
        }
    }
    jj.run(&["op", "integrate", tip], JjRun::default())?;
    settle(ctx, jj, &cone, base, tip, mode)
}

/// After `jj op integrate <tip>`: find the operation that made the chain
/// part of the log and, when jj merged it with others, check the merge and
/// take the chain back out if it came out wrong.
pub fn settle(
    ctx: &RepoContext,
    jj: &JjCli,
    cone: &Cone,
    base: &str,
    tip: &str,
    mode: Mode,
) -> AppResult<Integration> {
    let (base, tip) = (ctx.op(base)?.id().hex(), ctx.op(tip)?.id().hex());
    let (base, tip) = (base.as_str(), tip.as_str());
    let head = ctx.head_op()?;
    let Some(op) = ctx.integration_of(&head, tip)? else {
        return Ok(Integration::Raced {
            reasons: vec![format!(
                "operation {} is not in the operation log after integrating it (the head is {}, after {})",
                &tip[..tip.len().min(12)],
                &head.id().hex()[..12],
                head.parent_ids()
                    .iter()
                    .map(|p| p.hex()[..12].to_owned())
                    .collect::<Vec<_>>()
                    .join(", ")
            )],
            undone: None,
        });
    };
    let op_id = op.id().hex();
    if op_id == tip {
        return Ok(Integration::Done(Integrated {
            op: op_id,
            before: Some(base.to_owned()),
            merged: false,
        }));
    }
    let others: Vec<String> = op
        .parent_ids()
        .iter()
        .map(|p| p.hex())
        .filter(|p| p != tip)
        .collect();
    let [other] = others.as_slice() else {
        // Several operations at once: no single one to restore, and no
        // telling which of them did what. Leave it for a person.
        let integrated = ctx.repo_at(&op)?;
        let divergent: Vec<String> = cone
            .changes
            .iter()
            .filter(|c| RepoContext::visible_commits(&integrated, c).is_ok_and(|ids| ids.len() > 1))
            .map(short_change)
            .collect();
        return Ok(if divergent.is_empty() {
            Integration::Done(Integrated {
                op: op_id,
                before: None,
                merged: true,
            })
        } else {
            Integration::Raced {
                reasons: divergent
                    .into_iter()
                    .map(|c| format!("change {c} became divergent"))
                    .collect(),
                undone: None,
            }
        });
    };
    let integrated = ctx.repo_at(&op)?;
    let tip_repo = ctx.repo_at_id(tip)?;
    let other_repo = ctx.repo_at_id(other)?;
    let reasons = cone.raced(ctx, &tip_repo, &other_repo, &integrated, mode)?;
    if reasons.is_empty() {
        return Ok(Integration::Done(Integrated {
            op: op_id,
            before: Some(other.clone()),
            merged: true,
        }));
    }
    let undone = take_out(ctx, jj, &op_id, other)?;
    Ok(Integration::Raced {
        reasons,
        undone: Some(undone),
    })
}

/// Restore `before` as an operation on top of `integrated` and integrate
/// it, with no checks: the undo of a merge that came out wrong.
fn take_out(ctx: &RepoContext, jj: &JjCli, integrated: &str, before: &str) -> AppResult<String> {
    let restore = detached(ctx, jj, integrated, &["op", "restore", before])?;
    jj.run(&["op", "integrate", restore.as_str()], JjRun::default())?;
    Ok(restore)
}

/// Undo an integration: restore `before`, the operation it was merged onto,
/// as a new operation on top of `integrated`, and integrate that, which
/// merges it with everything that happened since. Taken back out again when
/// it would leave a change or bookmark it touches divergent.
pub fn undo(
    ctx: &RepoContext,
    jj: &JjCli,
    integrated: &str,
    before: &str,
) -> AppResult<Integration> {
    let integrated = ctx.op(integrated)?.id().hex();
    let integrated = integrated.as_str();
    let head = ctx.head_op()?;
    let reachable = ctx.integration_of(&head, integrated)?.is_some();
    if !reachable {
        return Err(AppError::bad(format!(
            "Operation {} is not in the repository's history any more, so there is nothing of it to undo.",
            &integrated[..integrated.len().min(12)]
        )));
    }
    let restore = detached(ctx, jj, integrated, &["op", "restore", before])?;
    integrate(ctx, jj, integrated, &restore, Mode::Undo)
}

/// The message for an integration that did not happen, or was taken back.
pub fn refusal(outcome: &Integration) -> Option<String> {
    match outcome {
        Integration::Done(_) => None,
        Integration::Stale { reasons, .. } => Some(format!(
            "The repository changed what the plan depends on: {}.",
            reasons.join("; ")
        )),
        Integration::Raced {
            reasons,
            undone: Some(op),
        } => Some(format!(
            "Another operation raced this one and the result came out wrong ({}); it was taken back out with operation {}, keeping the other operation's work.",
            reasons.join("; "),
            &op[..op.len().min(12)]
        )),
        Integration::Raced {
            reasons,
            undone: None,
        } => Some(format!(
            "Another operation raced this one and the result came out wrong ({}). Inspect `jj op log`; nothing was taken back out automatically.",
            reasons.join("; ")
        )),
    }
}
