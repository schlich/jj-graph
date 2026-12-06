//! Running jj-shape, the change-graph normalizer, as a subprocess.
//!
//! jj-shape keeps its own build (crates/jj-shape) and drives jj only through
//! its command line, so jj-graph does not link it either: it runs
//! `jj-shape analyze` for the code's requirements and the DAG normal form
//! (read with [`jjr::shape`]), and `jj-shape split` to move part of a change
//! into a precursor on a detached operation. Without jj-shape the
//! normalizer still runs, on jjr's own reading of the graph.

use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

use jjr::shape::ShapeAnalysis;
use serde::Deserialize;

use crate::repo::RepoContext;

/// The jj-shape program.
#[derive(Clone, Debug)]
pub struct ShapeTool {
    program: PathBuf,
}

/// What `jj-shape split` reports.
#[derive(Debug, Deserialize)]
struct SplitOutcome {
    op: Option<String>,
}

impl ShapeTool {
    /// `jj config get jjr.shape-command` (a repository can pin its own, or
    /// say `none`), else `$JJ_GRAPH_SHAPE`, else `jj-shape` on PATH; `None`
    /// when it is turned off or does not run.
    pub fn find(ctx: &RepoContext) -> Option<ShapeTool> {
        let program = ctx
            .config_string("jjr.shape-command")
            .or_else(|| std::env::var("JJ_GRAPH_SHAPE").ok())
            .unwrap_or_else(|| "jj-shape".to_owned());
        if program.trim().is_empty() || program == "none" {
            return None;
        }
        let program = PathBuf::from(program);
        let runs = Command::new(&program)
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success());
        runs.then_some(ShapeTool { program })
    }

    fn run(&self, root: &Path, args: &[&str]) -> Result<String, String> {
        let out = Command::new(&self.program)
            .arg("-R")
            .arg(root)
            .args(args)
            .output()
            .map_err(|err| format!("running {}: {err}", self.program.display()))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(stderr.trim().trim_start_matches("jj-shape: ").to_owned());
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// The analysis of the mutable changes of `scope`, read at the head,
    /// with the changes of `anchors` keeping their trees (and so all their
    /// ancestors).
    pub fn analyze(
        &self,
        root: &Path,
        scope: &str,
        anchors: Option<&str>,
    ) -> Result<ShapeAnalysis, String> {
        let mut args = vec!["analyze", "-r", scope];
        if let Some(anchors) = anchors {
            args.extend(["--anchor", anchors]);
        }
        let out = self.run(root, &args)?;
        ShapeAnalysis::parse(&out).map_err(|err| err.to_string())
    }

    /// Move `part` (`cosmetic` or `contracts`) of `change` into a new change
    /// before it, on a detached operation after `at`; the new operation,
    /// or `None` when nothing of the change moves.
    pub fn split(
        &self,
        root: &Path,
        at: &str,
        change: &str,
        part: &str,
    ) -> Result<Option<String>, String> {
        let out = self.run(
            root,
            &["split", "--at-op", at, "--change", change, "--part", part],
        )?;
        let outcome: SplitOutcome = serde_json::from_str(&out)
            .map_err(|err| format!("reading jj-shape split's answer: {err}"))?;
        Ok(outcome.op)
    }
}
