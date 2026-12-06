//! Integrating a normalization beside other workspaces (`src/integrate.rs`,
//! `spec/Apply.qnt`): an operation that left the chain's cone alone does not
//! stop it, one that touched the cone does, and a racing one that makes the
//! merge come out wrong has the chain taken back out, keeping that
//! operation's work.

use std::path::{Path, PathBuf};
use std::process::Command;

use jj_shape::integrate::{Cone, Integration, integrate, settle};
use jj_shape::jj::Jj;

/// A scratch repository with its own jj configuration: `base`, `feat a` on
/// it, the working copy `feat b` on it, and a second workspace on `base`.
struct Repo {
    dir: tempfile::TempDir,
}

impl Repo {
    fn new() -> Repo {
        let dir = tempfile::tempdir().expect("a scratch directory");
        std::fs::write(
            dir.path().join("config.toml"),
            "[user]\nname = \"Test\"\nemail = \"test@example.com\"\n[ui]\npaginate = \"never\"\n",
        )
        .unwrap();
        std::fs::create_dir(dir.path().join("repo")).unwrap();
        let r = Repo { dir };
        r.jj(&["git", "init"]);
        r.write(&r.root(), "a.txt", "base\n");
        r.jj(&["commit", "-m", "base"]);
        r.write(&r.root(), "fa.txt", "a\n");
        r.jj(&["commit", "-m", "feat a"]);
        r.jj(&["new", "description(substring:base)", "-m", "feat b"]);
        r.write(&r.root(), "fb.txt", "b\n");
        let second = r.second();
        r.jj(&[
            "workspace",
            "add",
            "--name",
            "second",
            "-r",
            "description(substring:base)",
            second.to_str().unwrap(),
        ]);
        r
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join("repo")
    }

    fn second(&self) -> PathBuf {
        self.dir.path().join("second")
    }

    fn write(&self, dir: &Path, path: &str, text: &str) {
        std::fs::write(dir.join(path), text).unwrap();
    }

    fn jj_in(&self, dir: &Path, args: &[&str]) -> String {
        let out = Command::new("jj")
            .current_dir(dir)
            .env("JJ_CONFIG", self.dir.path().join("config.toml"))
            .args(["--no-pager", "--color=never"])
            .args(args)
            .output()
            .expect("jj runs");
        assert!(
            out.status.success(),
            "jj {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    fn jj(&self, args: &[&str]) -> String {
        self.jj_in(&self.root(), args)
    }

    fn handle(&self) -> Jj {
        Jj::discover(&self.root())
            .unwrap()
            .with_env("JJ_CONFIG", self.dir.path().join("config.toml"))
    }

    fn change_of(&self, description: &str) -> String {
        self.jj(&[
            "log",
            "--ignore-working-copy",
            "--no-graph",
            "-r",
            &format!("description(substring:{description:?})"),
            "-T",
            "change_id",
        ])
        .trim()
        .to_owned()
    }

    /// One line per visible commit: its title, divergence, and parents' titles.
    fn log(&self) -> String {
        self.jj(&[
            "log",
            "--ignore-working-copy",
            "--no-graph",
            "-r",
            "all()",
            "-T",
            r#"description.first_line() ++ if(divergent, " (divergent)", "") ++ " <- " ++ parents.map(|p| p.description().first_line()).join(",") ++ "\n""#,
        ])
    }
}

#[test]
fn an_unrelated_operation_in_another_workspace_is_merged_with_the_chain() {
    let repo = Repo::new();
    let jj = repo.handle();
    let a = repo.change_of("feat a");
    let base = jj.head_op().unwrap();
    let tip = jj
        .detached(
            &base,
            &["describe".into(), a, "-m".into(), "feat a, renamed".into()],
        )
        .unwrap();

    // Meanwhile the second workspace snapshots an edit, outside the cone.
    repo.write(&repo.second(), "second.txt", "second\n");
    repo.jj_in(&repo.second(), &["util", "snapshot"]);
    let theirs = jj.head_op().unwrap();
    assert_ne!(theirs, base);

    let outcome = integrate(&jj, &base, &tip).unwrap();
    let Integration::Done { before, merged, .. } = &outcome else {
        panic!("{outcome:?}")
    };
    assert!(merged);
    assert_eq!(before.as_deref(), Some(theirs.as_str()));
    let log = repo.log();
    assert!(log.contains("feat a, renamed <- base"), "{log}");
    assert!(!log.contains("divergent"), "{log}");
    let second = repo.jj(&[
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "-r",
        "second@",
        "-T",
        r#"self.diff().files().map(|f| f.path()).join(",")"#,
    ]);
    assert_eq!(
        second.trim(),
        "second.txt",
        "the other workspace's work stays"
    );
}

#[test]
fn an_operation_inside_the_cone_makes_the_chain_stale() {
    let repo = Repo::new();
    let jj = repo.handle();
    let (a, b) = (repo.change_of("feat a"), repo.change_of("feat b"));
    let base = jj.head_op().unwrap();
    let tip = jj
        .detached(
            &base,
            &["rebase".into(), "-s".into(), b, "-o".into(), a.clone()],
        )
        .unwrap();

    repo.jj(&["describe", &a, "-m", "feat a, edited elsewhere"]);
    let theirs = jj.head_op().unwrap();

    let outcome = integrate(&jj, &base, &tip).unwrap();
    let Integration::Stale(reasons) = &outcome else {
        panic!("{outcome:?}")
    };
    assert!(
        reasons
            .iter()
            .any(|r| r.contains("feat a") && r.contains("rewritten")),
        "{reasons:?}"
    );
    assert_eq!(jj.head_op().unwrap(), theirs, "nothing was integrated");
}

#[test]
fn a_racing_rewrite_is_taken_back_out_keeping_the_other_operations_work() {
    let repo = Repo::new();
    let jj = repo.handle();
    let a = repo.change_of("feat a");
    let base = jj.head_op().unwrap();
    let tip = jj
        .detached(
            &base,
            &[
                "describe".into(),
                a.clone(),
                "-m".into(),
                "feat a, ours".into(),
            ],
        )
        .unwrap();
    let cone = Cone::of_chain(&jj, &base, &tip).unwrap();

    // The race: the same change is rewritten after the cone check, and jj
    // merges the two rewrites.
    repo.jj(&["describe", &a, "-m", "feat a, theirs"]);
    jj.integrate(&tip).unwrap();
    assert!(repo.log().contains("divergent"));

    let outcome = settle(&jj, &cone, &base, &tip).unwrap();
    let Integration::Raced { reasons, undone } = &outcome else {
        panic!("{outcome:?}")
    };
    assert!(undone.is_some());
    assert!(
        reasons.iter().any(|r| r.contains("divergent")),
        "{reasons:?}"
    );
    let log = repo.log();
    assert!(log.contains("feat a, theirs"), "{log}");
    assert!(!log.contains("feat a, ours"), "{log}");
    assert!(!log.contains("divergent"), "{log}");
}
