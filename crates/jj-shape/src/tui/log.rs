//! Reading the log the TUI shows. jj draws the graph itself; each change's
//! node line carries, after a tab, the change as JSON, so the TUI keeps jj's
//! graph exactly and reads each change's fields without a second command.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde::Deserialize;

/// One change, as the TUI shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct Entry {
    pub change_id: String,
    pub commit_id: String,
    pub description: String,
    pub author: String,
    pub ago: String,
    pub bookmarks: Vec<String>,
    pub empty: bool,
    pub conflict: bool,
    pub divergent: bool,
    pub immutable: bool,
    /// The working copy of the workspace the TUI runs in.
    pub current: bool,
}

impl Entry {
    /// The description's first line, or a placeholder.
    pub fn title(&self) -> &str {
        self.description
            .lines()
            .next()
            .filter(|l| !l.trim().is_empty())
            .unwrap_or("(no description set)")
    }

    /// The description after its first line, kept when only the first line
    /// is edited.
    pub fn body(&self) -> &str {
        match self.description.split_once('\n') {
            Some((_, rest)) => rest,
            None => "",
        }
    }

    pub fn short_change(&self) -> &str {
        &self.change_id[..self.change_id.len().min(8)]
    }

    pub fn short_commit(&self) -> &str {
        &self.commit_id[..self.commit_id.len().min(8)]
    }
}

/// One line of the log: jj's graph drawing, and the change when it is the
/// change's node line.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Row {
    pub graph: String,
    pub entry: Option<Entry>,
}

const TEMPLATE: &str = r#""\t" ++ json({
  "change_id" => change_id,
  "commit_id" => commit_id,
  "description" => description,
  "author" => author.name(),
  "ago" => committer.timestamp().ago(),
  "bookmarks" => local_bookmarks.map(|b| b.name()),
  "empty" => empty,
  "conflict" => conflict,
  "divergent" => divergent,
  "immutable" => immutable,
  "current" => current_working_copy,
}) ++ "\n""#;

/// Split jj's graph output into rows. A node line is the graph, a tab, and
/// the change's JSON; any other line is graph alone.
pub fn parse(text: &str) -> Result<Vec<Row>> {
    text.lines()
        .map(|line| match line.split_once('\t') {
            Some((graph, json)) => Ok(Row {
                graph: graph.trim_end().to_owned(),
                entry: Some(
                    serde_json::from_str(json)
                        .with_context(|| format!("reading jj's change JSON: {json}"))?,
                ),
            }),
            None => Ok(Row {
                graph: line.trim_end().to_owned(),
                entry: None,
            }),
        })
        .collect()
}

/// The workspace the TUI drives, through jj's own command line, so the
/// user's configuration and working-copy snapshots apply as they would at
/// the prompt.
#[derive(Clone, Debug)]
pub struct Repo {
    pub root: PathBuf,
    program: OsString,
}

impl Repo {
    pub fn new(root: &Path) -> Repo {
        Repo {
            root: root.to_owned(),
            program: std::env::var_os("JJ_GRAPH_JJ").unwrap_or_else(|| "jj".into()),
        }
    }

    fn command(&self) -> Command {
        let mut c = Command::new(&self.program);
        c.current_dir(&self.root)
            .args(["--no-pager", "--color=never"])
            // Every message comes from the TUI; an editor would fight it
            // for the terminal.
            .env("JJ_EDITOR", "false")
            .stdin(std::process::Stdio::null());
        c
    }

    /// Run jj and return its output, or its error message.
    pub fn run(&self, args: &[String]) -> Result<String> {
        let out = self
            .command()
            .args(args)
            .output()
            .with_context(|| format!("running {}", self.program.to_string_lossy()))?;
        Self::output(out)
    }

    pub fn normalize(&self, scope: &str) -> Result<String> {
        let out = Command::new(std::env::current_exe()?)
            .current_dir(&self.root)
            .args(["normalize", "--revisions", scope])
            .stdin(std::process::Stdio::null())
            .output()
            .context("running jj-shape normalize")?;
        Self::output(out)
    }

    fn output(out: std::process::Output) -> Result<String> {
        if !out.status.success() {
            bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        Ok(if stdout.trim().is_empty() {
            stderr.trim().to_owned()
        } else {
            stdout.trim_end().to_owned()
        })
    }

    /// The log of `revset`, newest first.
    pub fn log(&self, revset: &str) -> Result<Vec<Row>> {
        let args: Vec<String> = ["log", "-r", revset, "-T", TEMPLATE]
            .into_iter()
            .map(str::to_owned)
            .collect();
        let out = self
            .command()
            .args(args)
            .output()
            .context("reading the jj log")?;
        if !out.status.success() {
            bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
        }
        parse(&String::from_utf8_lossy(&out.stdout))
    }

    /// A change's description and diff, in Git's format so no external
    /// diff tool is involved.
    pub fn show(&self, commit: &str) -> Result<String> {
        self.run(&["show".into(), "--git".into(), "-r".into(), commit.into()])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_lines_carry_their_change() {
        let entry = r#"{"change_id":"kkmpptxz","commit_id":"abc123","description":"first\nbody\n","author":"T","ago":"1 minute ago","bookmarks":["main"],"empty":false,"conflict":false,"divergent":false,"immutable":false,"current":true}"#;
        let text = format!("@  \t{entry}\n│\n~  \n");
        let rows = parse(&text).unwrap();
        assert_eq!(rows.len(), 3);
        let e = rows[0].entry.as_ref().unwrap();
        assert_eq!(rows[0].graph, "@");
        assert_eq!(e.title(), "first");
        assert_eq!(e.body(), "body\n");
        assert!(e.current);
        assert!(rows[1].entry.is_none());
        assert_eq!(rows[2].graph, "~");
    }

    #[test]
    fn an_empty_description_has_a_placeholder_title() {
        let e = Entry::default();
        assert_eq!(e.title(), "(no description set)");
        assert_eq!(e.body(), "");
    }
}
