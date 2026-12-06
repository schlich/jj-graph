//! Making a detached chain of operations real beside other workspaces.
//!
//! The same protocol as jj-graph's (`crates/jj-graph/src/integrate.rs`, which
//! reads the repository with jj-lib), here through jj's command line, and
//! modelled by `spec/Apply.qnt`. A chain runs from a `base` operation to a
//! `tip`; its *cone* is what it depends on: the commits it rewrites or
//! abandons, their parents and children, the parents of the commits it
//! makes, `trunk()`, and the bookmarks on any of them or that it moves.
//!
//! - Before integrating: operations that landed after `base` and left the
//!   cone alone (another workspace's snapshot, say) are no reason to stop;
//!   ones that touched it make the chain stale.
//! - `jj op integrate <tip>` merges the chain with whatever landed.
//! - After integrating: when jj merged the chain with an operation that
//!   raced the check, the cone must come out exactly as the chain left it,
//!   and nothing the other operation shows may disappear except what the
//!   chain itself removed. Otherwise the chain is taken back out by
//!   restoring the other operation on top of the merge, which keeps that
//!   operation's work; reverting the chain's own operations with
//!   `jj op revert` can leave a change divergent instead.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result};

use crate::jj::{Jj, commits};

/// A commit as the cone reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Row {
    commit: String,
    change: String,
    parents: Vec<String>,
    title: String,
}

impl Row {
    fn describe(&self) -> String {
        format!(
            "{} ({})",
            &self.commit[..self.commit.len().min(8)],
            if self.title.is_empty() {
                "no description"
            } else {
                &self.title
            }
        )
    }
}

const ROW: &str = r#"commit_id ++ "\t" ++ change_id ++ "\t" ++ parents.map(|p| p.commit_id()).join(",") ++ "\t" ++ description.first_line() ++ "\n""#;

fn rows(jj: &Jj, at: &str, revset: &str) -> Result<Vec<Row>> {
    let out = jj.read(at, &["log", "--no-graph", "-r", revset, "-T", ROW])?;
    out.lines()
        .filter(|l| !l.is_empty())
        .map(|l| {
            let mut parts = l.splitn(4, '\t');
            let mut next = || parts.next().context("reading jj's commit rows");
            Ok(Row {
                commit: next()?.to_owned(),
                change: next()?.to_owned(),
                parents: next()?
                    .split(',')
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned)
                    .collect(),
                title: parts.next().unwrap_or_default().to_owned(),
            })
        })
        .collect()
}

/// The revset of the commits visible at operation `op`, for reading at a
/// later operation.
fn visible_at(op: &str) -> String {
    format!("::at_operation({op}, visible_heads())")
}

/// The commits visible at `from` but not at `to`, and those visible at `to`
/// but not at `from`, read at `to`, which must come after `from`.
fn visible_diff(jj: &Jj, from: &str, to: &str) -> Result<(Vec<Row>, Vec<Row>)> {
    let old = visible_at(from);
    Ok((
        rows(jj, to, &format!("{old} ~ ::visible_heads()"))?,
        rows(jj, to, &format!("::visible_heads() ~ {old}"))?,
    ))
}

fn trunk(jj: &Jj, at: &str) -> Option<String> {
    jj.commit_ids(at, "trunk()")
        .ok()
        .and_then(|ids| ids.into_iter().next())
}

/// Every local bookmark with the commits it points at, sorted.
fn bookmarks(jj: &Jj, at: &str) -> Result<BTreeMap<String, Vec<String>>> {
    let out = jj.read(
        at,
        &[
            "log",
            "--no-graph",
            "-r",
            "bookmarks()",
            "-T",
            r#"local_bookmarks.map(|b| b.name()).join(",") ++ "\t" ++ commit_id ++ "\n""#,
        ],
    )?;
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for line in out.lines() {
        let Some((names, commit)) = line.split_once('\t') else {
            continue;
        };
        for name in names.split(',').filter(|n| !n.is_empty()) {
            map.entry(name.to_owned())
                .or_default()
                .push(commit.to_owned());
        }
    }
    for targets in map.values_mut() {
        targets.sort();
    }
    Ok(map)
}

/// The visible commits of each change, sorted, at `at`.
fn change_commits(
    jj: &Jj,
    at: &str,
    changes: &BTreeSet<String>,
) -> Result<BTreeMap<String, Vec<String>>> {
    let mut map: BTreeMap<String, Vec<String>> =
        changes.iter().map(|c| (c.clone(), Vec::new())).collect();
    if changes.is_empty() {
        return Ok(map);
    }
    for row in rows(jj, at, &crate::jj::changes(changes))? {
        map.entry(row.change).or_default().push(row.commit);
    }
    for ids in map.values_mut() {
        ids.sort();
    }
    Ok(map)
}

/// What a chain of operations depends on, read at its base, and what it
/// leaves at its tip.
#[derive(Clone, Debug, Default)]
pub struct Cone {
    removed: BTreeSet<String>,
    commits: BTreeSet<String>,
    changes: BTreeSet<String>,
    trunk: Option<String>,
    /// Bookmarks on the cone's commits or moved by the chain: their targets
    /// at the base and at the tip.
    bookmarks: BTreeMap<String, (Vec<String>, Vec<String>)>,
}

impl Cone {
    /// The cone of the chain from `base` to `tip`.
    pub fn of_chain(jj: &Jj, base: &str, tip: &str) -> Result<Cone> {
        let (removed, added) = visible_diff(jj, base, tip)?;
        let changed: Vec<String> = removed
            .iter()
            .chain(&added)
            .map(|r| r.commit.clone())
            .collect();
        let parents = jj.commit_ids(
            tip,
            &format!("parents({}) & {}", commits(&changed), visible_at(base)),
        )?;
        let removed_ids: Vec<String> = removed.iter().map(|r| r.commit.clone()).collect();
        let children = jj.commit_ids(base, &format!("children({})", commits(&removed_ids)))?;
        let mut cone_commits: BTreeSet<String> = removed_ids.iter().cloned().collect();
        cone_commits.extend(parents);
        cone_commits.extend(children);
        let (at_base, at_tip) = (bookmarks(jj, base)?, bookmarks(jj, tip)?);
        let names: BTreeSet<&String> = at_base.keys().chain(at_tip.keys()).collect();
        let mut marks = BTreeMap::new();
        for name in names {
            let before = at_base.get(name).cloned().unwrap_or_default();
            let after = at_tip.get(name).cloned().unwrap_or_default();
            if before != after || before.iter().any(|c| cone_commits.contains(c)) {
                marks.insert(name.clone(), (before, after));
            }
        }
        Ok(Cone {
            removed: removed_ids.into_iter().collect(),
            commits: cone_commits,
            changes: removed
                .iter()
                .chain(&added)
                .map(|r| r.change.clone())
                .collect(),
            trunk: trunk(jj, base),
            bookmarks: marks,
        })
    }

    /// What the operations from the base to `now` did to the cone; empty
    /// when they left it alone.
    pub fn moved(&self, jj: &Jj, base: &str, now: &str) -> Result<Vec<String>> {
        let (gone, new) = visible_diff(jj, base, now)?;
        let mut reasons = Vec::new();
        for r in gone.iter().filter(|r| self.commits.contains(&r.commit)) {
            reasons.push(format!("{} was rewritten or abandoned", r.describe()));
        }
        for r in &new {
            if let Some(p) = r.parents.iter().find(|p| self.removed.contains(*p)) {
                reasons.push(format!(
                    "{} was made on {}, which the plan rewrites",
                    r.describe(),
                    &p[..p.len().min(8)]
                ));
            } else if self.changes.contains(&r.change) {
                reasons.push(format!(
                    "change {} was rewritten",
                    &r.change[..r.change.len().min(12)]
                ));
            }
        }
        if trunk(jj, now) != self.trunk {
            reasons.push("trunk() moved".into());
        }
        let marks = bookmarks(jj, now)?;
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

    /// What went wrong when jj merged the chain's `tip` with `other` into
    /// `integrated`.
    pub fn raced(&self, jj: &Jj, tip: &str, other: &str, integrated: &str) -> Result<Vec<String>> {
        let mut reasons = Vec::new();
        let (at_tip, after) = (
            change_commits(jj, tip, &self.changes)?,
            change_commits(jj, integrated, &self.changes)?,
        );
        for (change, ids) in &after {
            // Only what the merge itself changed counts.
            if at_tip.get(change) == Some(ids) {
                continue;
            }
            let short = &change[..change.len().min(12)];
            if ids.len() > 1 {
                reasons.push(format!("change {short} became divergent"));
            } else {
                reasons.push(format!("change {short} came out differently"));
            }
        }
        let marks = bookmarks(jj, integrated)?;
        for (name, (_, at_tip)) in &self.bookmarks {
            if marks.get(name).cloned().unwrap_or_default() != *at_tip {
                reasons.push(format!("bookmark {name} came out differently"));
            }
        }
        let (gone, _) = visible_diff(jj, other, integrated)?;
        for r in gone.iter().filter(|r| !self.removed.contains(&r.commit)) {
            reasons.push(format!(
                "{}, made meanwhile, would be rewritten",
                r.describe()
            ));
        }
        Ok(reasons)
    }
}

/// How integrating a chain ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Integration {
    /// The chain is part of the operation log: `op` made it so (its tip, or
    /// jj's merge of it with operations that landed meanwhile), merged onto
    /// `before` when there was one such operation.
    Done {
        op: String,
        before: Option<String>,
        merged: bool,
    },
    /// Nothing was integrated: operations since the base changed what the
    /// chain depends on.
    Stale(Vec<String>),
    /// An operation raced the integration and the merge came out wrong; the
    /// chain was taken back out again with operation `undone`, or left for a
    /// person when there was no single operation to take it back out to.
    Raced {
        reasons: Vec<String>,
        undone: Option<String>,
    },
}

/// The operations from the head back, newest first, with their parents.
fn op_log(jj: &Jj, limit: usize) -> Result<Vec<(String, Vec<String>)>> {
    let out = jj.read_head(&[
        "op",
        "log",
        "--no-graph",
        "-n",
        &limit.to_string(),
        "-T",
        r#"id ++ "\t" ++ parents.map(|p| p.id()).join(",") ++ "\n""#,
    ])?;
    Ok(out
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(id, parents)| {
            (
                id.to_owned(),
                parents
                    .split(',')
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned)
                    .collect(),
            )
        })
        .collect())
}

/// Integrate the chain from `base` to `tip` with the cone checks above.
pub fn integrate(jj: &Jj, base: &str, tip: &str) -> Result<Integration> {
    let cone = Cone::of_chain(jj, base, tip)?;
    let now = jj.head_op()?;
    if now != base {
        let reasons = cone.moved(jj, base, &now)?;
        if !reasons.is_empty() {
            return Ok(Integration::Stale(reasons));
        }
    }
    jj.integrate(tip)?;
    settle(jj, &cone, base, tip)
}

/// After `jj op integrate <tip>`: find the operation that made the chain
/// part of the log and, when jj merged it with others, check the merge and
/// take the chain back out if it came out wrong.
pub fn settle(jj: &Jj, cone: &Cone, base: &str, tip: &str) -> Result<Integration> {
    let found = op_log(jj, 1000)?
        .into_iter()
        .find(|(id, parents)| id == tip || (parents.len() > 1 && parents.iter().any(|p| p == tip)));
    let Some((op, parents)) = found else {
        return Ok(Integration::Raced {
            reasons: vec![format!(
                "operation {} is not in the operation log after integrating it",
                &tip[..tip.len().min(12)]
            )],
            undone: None,
        });
    };
    if op == tip {
        return Ok(Integration::Done {
            op,
            before: Some(base.to_owned()),
            merged: false,
        });
    }
    let others: Vec<&String> = parents.iter().filter(|p| *p != tip).collect();
    let [other] = others.as_slice() else {
        let divergent: Vec<String> = change_commits(jj, &op, &cone.changes)?
            .into_iter()
            .filter(|(_, ids)| ids.len() > 1)
            .map(|(c, _)| format!("change {} became divergent", &c[..c.len().min(12)]))
            .collect();
        return Ok(if divergent.is_empty() {
            Integration::Done {
                op,
                before: None,
                merged: true,
            }
        } else {
            Integration::Raced {
                reasons: divergent,
                undone: None,
            }
        });
    };
    let reasons = cone.raced(jj, tip, other, &op)?;
    if reasons.is_empty() {
        return Ok(Integration::Done {
            before: Some((*other).clone()),
            op,
            merged: true,
        });
    }
    let restore = jj.detached(&op, &["op".into(), "restore".into(), (*other).clone()])?;
    jj.integrate(&restore)?;
    Ok(Integration::Raced {
        reasons,
        undone: Some(restore),
    })
}
