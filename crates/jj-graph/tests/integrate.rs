//! Integrating dry runs beside other workspaces: the cone checks before and
//! after `jj op integrate`, and undoing an apply without rewinding anyone.

mod common;

use std::path::PathBuf;

use common::TempRepo;
use common::post;
use jj_graph::integrate;
use jj_graph::integrate::Cone;
use jj_graph::integrate::Integration;
use jj_graph::integrate::Mode;
use jj_graph::jj::JjCli;
use jj_graph::repo::RepoContext;
use serde_json::json;

/// A repository with `two_arms`, and a second workspace on `base`.
struct TwoWorkspaces {
    repo: TempRepo,
    second: PathBuf,
}

impl Drop for TwoWorkspaces {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.second);
    }
}

impl TwoWorkspaces {
    fn new() -> Self {
        let repo = TempRepo::two_arms("jj-graph-integrate");
        let second = repo.dir.with_extension("second");
        repo.jj(&[
            "workspace",
            "add",
            "--name",
            "second",
            "-r",
            "description(substring:base)",
            second.to_str().unwrap(),
        ]);
        Self { repo, second }
    }

    /// Edit a file in the second workspace and snapshot it: an unrelated
    /// operation, as another agent's would be.
    fn work_in_second(&self, name: &str) {
        std::fs::write(self.second.join(name), "second\n").unwrap();
        let out = std::process::Command::new("jj")
            .args(["--color", "never", "util", "snapshot"])
            .current_dir(&self.second)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

fn head(repo: &TempRepo) -> String {
    repo.jj(&[
        "op",
        "log",
        "--no-graph",
        "-n1",
        "--ignore-working-copy",
        "-T",
        "id",
    ])
    .trim()
    .to_owned()
}

fn ctx(repo: &TempRepo) -> RepoContext {
    RepoContext::load(repo.path()).unwrap()
}

/// `change_id.short() description.first_line() parents` for every visible
/// commit, with divergent ones marked.
fn log(repo: &TempRepo) -> String {
    repo.jj(&[
        "log",
        "-r",
        "all()",
        "--no-graph",
        "--ignore-working-copy",
        "-T",
        r#"description.first_line() ++ if(divergent, " (divergent)", "") ++ " <- " ++ parents.map(|p| p.description().first_line()).join(",") ++ "\n""#,
    ])
}

fn change_of(repo: &TempRepo, description: &str) -> String {
    repo.jj(&[
        "log",
        "-r",
        &format!("description(substring:{description:?})"),
        "--no-graph",
        "--ignore-working-copy",
        "-T",
        "change_id",
    ])
    .trim()
    .to_owned()
}

#[test]
fn an_unrelated_operation_in_another_workspace_is_merged_with_the_plan() {
    let w = TwoWorkspaces::new();
    let (repo, jj) = (&w.repo, JjCli::new(w.repo.path()));
    let ctx = ctx(repo);
    let a = change_of(repo, "feat a");
    let base = head(repo);
    let tip =
        integrate::detached(&ctx, &jj, &base, &["describe", &a, "-m", "feat a, renamed"]).unwrap();

    // Meanwhile another workspace snapshots an edit: outside the plan's cone.
    w.work_in_second("second.txt");
    let theirs = head(repo);
    assert_ne!(theirs, base);

    let outcome = integrate::integrate(&ctx, &jj, &base, &tip, Mode::Plan).unwrap();
    let Integration::Done(done) = outcome else {
        panic!("{outcome:?}")
    };
    assert!(done.merged);
    assert_eq!(done.before.as_deref(), Some(theirs.as_str()));
    let log = log(repo);
    assert!(log.contains("feat a, renamed <- base"), "{log}");
    assert!(!log.contains("divergent"), "{log}");
    let second = repo.jj(&[
        "log",
        "-r",
        "second@",
        "--no-graph",
        "--ignore-working-copy",
        "-T",
        r#"self.diff().files().map(|f| f.path()).join(",")"#,
    ]);
    assert_eq!(
        second.trim(),
        "second.txt",
        "the other workspace's work is kept"
    );
}

#[test]
fn an_operation_inside_the_cone_sends_the_plan_back_to_be_replayed() {
    let repo = TempRepo::two_arms("jj-graph-integrate");
    let jj = JjCli::new(repo.path());
    let ctx = ctx(&repo);
    let (a, b) = (change_of(&repo, "feat a"), change_of(&repo, "feat b"));
    let base = head(&repo);
    // The plan puts feat b on feat a: feat a's commit is in its cone.
    let tip = integrate::detached(&ctx, &jj, &base, &["rebase", "-s", &b, "-o", &a]).unwrap();

    repo.jj(&["describe", &a, "-m", "feat a, edited elsewhere"]);
    let theirs = head(&repo);

    let outcome = integrate::integrate(&ctx, &jj, &base, &tip, Mode::Plan).unwrap();
    let Integration::Stale { head: now, reasons } = outcome else {
        panic!("{outcome:?}")
    };
    assert_eq!(now, theirs);
    assert!(
        reasons
            .iter()
            .any(|r| r.contains("feat a") && r.contains("rewritten")),
        "{reasons:?}"
    );
    assert_eq!(head(&repo), theirs, "nothing was integrated");
    assert!(log(&repo).contains("feat a, edited elsewhere"));
}

#[test]
fn a_racing_rewrite_of_the_same_change_is_taken_back_out_keeping_theirs() {
    let repo = TempRepo::two_arms("jj-graph-integrate");
    let jj = JjCli::new(repo.path());
    let ctx = ctx(&repo);
    let a = change_of(&repo, "feat a");
    let base = head(&repo);
    let tip =
        integrate::detached(&ctx, &jj, &base, &["describe", &a, "-m", "feat a, ours"]).unwrap();
    let cone = Cone::of_chain(
        &ctx,
        &ctx.repo_at_id(&base).unwrap(),
        &ctx.repo_at_id(&tip).unwrap(),
    )
    .unwrap();

    // The race: another operation rewrites the same change after the cone
    // check, and jj merges the two.
    repo.jj(&["describe", &a, "-m", "feat a, theirs"]);
    jj.run(&["op", "integrate", tip.as_str()], Default::default())
        .unwrap();
    assert!(
        log(&repo).contains("divergent"),
        "the merge left feat a divergent"
    );

    let outcome = integrate::settle(&ctx, &jj, &cone, &base, &tip, Mode::Plan).unwrap();
    let Integration::Raced { reasons, undone } = &outcome else {
        panic!("{outcome:?}")
    };
    assert!(undone.is_some(), "{outcome:?}");
    assert!(
        reasons.iter().any(|r| r.contains("divergent")),
        "{reasons:?}"
    );
    let log = log(&repo);
    assert!(log.contains("feat a, theirs"), "{log}");
    assert!(!log.contains("feat a, ours"), "{log}");
    assert!(!log.contains("divergent"), "{log}");
}

#[test]
fn a_commit_made_meanwhile_on_a_change_the_plan_rewrites_is_left_alone() {
    let repo = TempRepo::two_arms("jj-graph-integrate");
    let jj = JjCli::new(repo.path());
    let ctx = ctx(&repo);
    let a = change_of(&repo, "feat a");
    let base = head(&repo);
    let tip =
        integrate::detached(&ctx, &jj, &base, &["describe", &a, "-m", "feat a, ours"]).unwrap();
    let cone = Cone::of_chain(
        &ctx,
        &ctx.repo_at_id(&base).unwrap(),
        &ctx.repo_at_id(&tip).unwrap(),
    )
    .unwrap();

    // Racing past the cone check: someone stacks a commit on feat a, which
    // jj's merge would otherwise rebase onto the plan's rewrite of it.
    repo.jj(&["new", "--no-edit", &a, "-m", "theirs on feat a"]);
    jj.run(&["op", "integrate", tip.as_str()], Default::default())
        .unwrap();

    let outcome = integrate::settle(&ctx, &jj, &cone, &base, &tip, Mode::Plan).unwrap();
    let Integration::Raced { reasons, undone } = &outcome else {
        panic!("{outcome:?}")
    };
    assert!(undone.is_some());
    assert!(!reasons.is_empty());
    let log = log(&repo);
    assert!(log.contains("theirs on feat a <- feat a\n"), "{log}");
    assert!(!log.contains("feat a, ours"), "{log}");
}

#[test]
fn undoing_an_apply_keeps_another_workspaces_later_work() {
    let w = TwoWorkspaces::new();
    let repo = &w.repo;
    let mut app = repo.app();
    let a = change_of(repo, "feat a");
    post(
        &mut app,
        "/api/dry",
        json!({ "args": ["describe", a, "-m", "feat a, renamed"] }),
    )
    .unwrap();
    let applied = post(&mut app, "/api/apply", json!({})).unwrap();
    assert_eq!(applied["result"]["applied"], 1);
    assert!(log(repo).contains("feat a, renamed"));

    // Another workspace commits work after the apply.
    w.work_in_second("later.txt");
    repo.jj(&[
        "--ignore-working-copy",
        "describe",
        "second@",
        "-m",
        "second's work",
    ]);

    let undone = post(&mut app, "/api/undo-apply", json!({})).unwrap();
    assert!(undone["result"]["redo"]["op"].is_string(), "{undone}");
    let log = log(repo);
    assert!(log.contains("feat a <- base"), "{log}");
    assert!(!log.contains("feat a, renamed"), "{log}");
    assert!(
        log.contains("second's work <- base"),
        "the other workspace's commit stays: {log}"
    );
    assert!(!log.contains("divergent"), "{log}");
}

#[test]
fn undoing_an_apply_carries_work_stacked_on_it_since() {
    let repo = TempRepo::two_arms("jj-graph-integrate");
    let mut app = repo.app();
    let a = change_of(&repo, "feat a");
    post(
        &mut app,
        "/api/dry",
        json!({ "args": ["describe", a, "-m", "feat a, renamed"] }),
    )
    .unwrap();
    post(&mut app, "/api/apply", json!({})).unwrap();
    repo.jj(&["new", "--no-edit", &a, "-m", "stacked later"]);

    post(&mut app, "/api/undo-apply", json!({})).unwrap();
    let log = log(&repo);
    assert!(log.contains("stacked later <- feat a\n"), "{log}");
    assert!(!log.contains("renamed"), "{log}");
    assert!(!log.contains("divergent"), "{log}");
}

#[test]
fn a_full_restore_is_refused_while_another_workspace_could_lose_work() {
    let w = TwoWorkspaces::new();
    let mut app = w.repo.app();
    let op = head(&w.repo);
    let err = post(&mut app, "/api/restore", json!({ "op": op })).unwrap_err();
    assert!(
        err.contains("2 workspaces") && err.contains("allWorkspaces"),
        "{err}"
    );
    post(
        &mut app,
        "/api/restore",
        json!({ "op": op, "allWorkspaces": true }),
    )
    .unwrap();
}
