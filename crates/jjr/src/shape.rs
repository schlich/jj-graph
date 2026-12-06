//! jj-shape's analysis of a change graph, as jjr reads it.
//!
//! jj-shape (crates/jj-shape) reads what each change defines and references
//! with tree-sitter, asks jj which edits of one file commute, and computes
//! the unique minimal DAG those requirements allow (`spec/Normalize.qnt`).
//! It keeps its own build and drives jj only as a subprocess, so jjr does
//! not link it: `jj-shape analyze` prints this contract as JSON, versioned by
//! [`ANALYSIS_FORMAT`], and jj-graph runs it and hands jjr the result. The
//! steppable normalizer ([`crate::normalize`]) takes its hard requirements,
//! its normal form, and its splits from here, and adds what only jjr knows:
//! intents, fences, and decisions.

use std::collections::BTreeMap;
use std::collections::BTreeSet;

use serde::Deserialize;
use serde::Serialize;

/// The format string `jj-shape analyze` writes; a reader refuses others.
pub const ANALYSIS_FORMAT: &str = "jj-shape.analysis/1";

/// One change in jj-shape's scope.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShapeChange {
    pub change: String,
    pub commit: String,
    pub title: String,
    /// Its parents: change ids in scope, commit ids of bases.
    pub parents: Vec<String>,
    /// Why its tree must not change (a working copy, children outside the
    /// scope), or `None`.
    pub anchor: Option<String>,
    pub files: Vec<String>,
    pub defines: Vec<String>,
    /// The new contracts among `defines` that a split could hoist below it.
    pub contracts: Vec<String>,
    pub references: Vec<String>,
    /// It mixes formatting- and comment-only edits with others, which a
    /// split could move into a precursor below it.
    pub cosmetic: bool,
    /// It defines new contracts and implementations, and the contracts can
    /// move below it.
    pub hoistable: bool,
}

/// `upper` requires `lower`: it uses what `lower` defines, redefines it,
/// shares files with it that jj cannot commute, or is an anchor above it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Requirement {
    pub lower: String,
    pub upper: String,
    pub reasons: Vec<String>,
}

/// One rebase of the plan: `jj rebase -s <change> -o <onto>...`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShapeStep {
    pub change: String,
    /// Change ids in scope and commit ids of bases.
    pub onto: Vec<String>,
}

/// Why jj-shape will not apply a normal form.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShapeRefusal {
    /// `cycle`, `first-merge`, `anchor-growth`, or `unsettled`.
    pub kind: String,
    pub message: String,
    pub changes: Vec<String>,
}

/// What `jj-shape analyze` reports.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShapeAnalysis {
    pub format: String,
    /// The operation it read.
    pub op: String,
    pub scope: String,
    pub changes: Vec<ShapeChange>,
    pub bases: Vec<String>,
    pub requirements: Vec<Requirement>,
    /// The normal form's parents of each change, when there is one.
    pub target: Option<BTreeMap<String, Vec<String>>>,
    pub steps: Vec<ShapeStep>,
    pub commands: Vec<String>,
    pub refusal: Option<ShapeRefusal>,
}

/// An analysis that cannot be read.
#[derive(Debug, thiserror::Error)]
pub enum ShapeError {
    #[error("jj-shape's analysis is not JSON jjr reads: {0}")]
    Json(#[from] serde_json::Error),
    #[error("jj-shape wrote format {found:?}; jjr reads {ANALYSIS_FORMAT:?}")]
    Format { found: String },
}

impl ShapeAnalysis {
    /// Read `jj-shape analyze`'s output.
    pub fn parse(json: &str) -> Result<Self, ShapeError> {
        let analysis: ShapeAnalysis = serde_json::from_str(json)?;
        if analysis.format != ANALYSIS_FORMAT {
            return Err(ShapeError::Format {
                found: analysis.format,
            });
        }
        Ok(analysis)
    }

    pub fn change(&self, id: &str) -> Option<&ShapeChange> {
        self.changes.iter().find(|c| c.change == id)
    }

    /// Whether `upper` requires `lower`, directly or through other
    /// requirements.
    pub fn requires(&self, lower: &str, upper: &str) -> bool {
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        let mut stack = vec![upper];
        while let Some(v) = stack.pop() {
            for r in self.requirements.iter().filter(|r| r.upper == v) {
                if r.lower == lower {
                    return true;
                }
                if seen.insert(r.lower.as_str()) {
                    stack.push(r.lower.as_str());
                }
            }
        }
        false
    }

    /// Why `upper` requires `lower` directly, if it does.
    pub fn reasons(&self, lower: &str, upper: &str) -> Vec<String> {
        self.requirements
            .iter()
            .find(|r| r.lower == lower && r.upper == upper)
            .map(|r| r.reasons.clone())
            .unwrap_or_default()
    }

    /// Whether the scope is already in its normal form.
    pub fn is_normal(&self) -> bool {
        self.refusal.is_none() && self.steps.is_empty()
    }

    /// The jj argument list of each step, naming changes by change id and
    /// bases by commit id with revset functions, so no bookmark of the same
    /// name can shadow them.
    pub fn step_args(&self) -> Vec<Vec<String>> {
        let in_scope: BTreeSet<&str> = self.changes.iter().map(|c| c.change.as_str()).collect();
        let node = |id: &str| {
            if in_scope.contains(id) {
                format!("change_id({id})")
            } else {
                format!("commit_id({id})")
            }
        };
        self.steps
            .iter()
            .map(|s| {
                let mut args = vec!["rebase".to_owned(), "--source".to_owned(), node(&s.change)];
                for p in &s.onto {
                    args.push("--onto".to_owned());
                    args.push(node(p));
                }
                args
            })
            .collect()
    }
}
