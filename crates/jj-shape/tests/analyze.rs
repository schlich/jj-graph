//! `jj-shape analyze` and `jj-shape split`, the machine-readable surface
//! jj-graph's steppable normalizer drives (jjr::shape reads the analysis).

use std::path::PathBuf;
use std::process::Command;

use serde_json::Value;

/// A scratch repository with its own jj configuration.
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
        r.write("README.md", "base\n");
        r.jj(&["commit", "-m", "base"]);
        r.jj(&["bookmark", "create", "main", "-r", "@-"]);
        r.jj(&[
            "config",
            "set",
            "--repo",
            "revset-aliases.\"trunk()\"",
            "main",
        ]);
        r
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join("repo")
    }

    fn write(&self, path: &str, text: &str) {
        let p = self.root().join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    fn jj(&self, args: &[&str]) -> String {
        let out = Command::new("jj")
            .current_dir(self.root())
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

    fn shape(&self, args: &[&str]) -> Value {
        let out = Command::new(env!("CARGO_BIN_EXE_jj-shape"))
            .current_dir(self.root())
            .env("JJ_CONFIG", self.dir.path().join("config.toml"))
            .args(args)
            .output()
            .expect("jj-shape runs");
        assert!(
            out.status.success(),
            "jj-shape {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).expect("jj-shape prints JSON")
    }

    /// The change whose description is exactly `description`.
    fn change_of(&self, description: &str) -> String {
        self.jj(&[
            "log",
            "--no-graph",
            "-r",
            &format!("description(exact:{:?})", format!("{description}\n")),
            "-T",
            "change_id",
        ])
        .trim()
        .to_owned()
    }

    fn head(&self) -> String {
        self.jj(&["op", "log", "--no-graph", "-n1", "-T", "id"])
            .trim()
            .to_owned()
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn analyze_reports_requirements_and_the_plan_that_reaches_the_normal_form() {
    let repo = Repo::new();
    // `alpha` defines a function, `uses alpha` calls it, and `unrelated`,
    // stacked on top, needs neither.
    repo.jj(&["new", "main", "-m", "alpha"]);
    repo.write("src/a.rs", "pub fn alpha() -> u8 {\n    1\n}\n");
    repo.jj(&["new", "-m", "uses alpha"]);
    repo.write("src/b.rs", "pub fn beta() -> u8 {\n    alpha()\n}\n");
    repo.jj(&["new", "-m", "unrelated"]);
    repo.write("docs/notes.md", "notes\n");
    repo.jj(&["new"]);
    let (alpha, beta, unrelated) = (
        repo.change_of("alpha"),
        repo.change_of("uses alpha"),
        repo.change_of("unrelated"),
    );

    // The working copy is in scope: an anchor, it keeps its tree, so it
    // ends on both lines of work while `unrelated` moves off `uses alpha`.
    let a = repo.shape(&["analyze", "-r", "trunk()..@"]);
    assert_eq!(a["format"], "jj-shape.analysis/1");
    assert!(a["refusal"].is_null(), "{a}");
    assert_eq!(a["scope"], "trunk()..@");
    let changes = a["changes"].as_array().unwrap();
    assert_eq!(changes.len(), 4);
    let wc = changes
        .iter()
        .find(|c| c["anchor"] == "working copy")
        .expect("the working copy is an anchor");
    assert_eq!(wc["title"], "(no description)");
    let b = changes
        .iter()
        .find(|c| c["change"] == beta.as_str())
        .unwrap();
    assert_eq!(strings(&b["defines"]), ["beta"]);
    assert!(strings(&b["references"]).contains(&"alpha".to_owned()));
    for key in [
        "commit",
        "title",
        "parents",
        "files",
        "contracts",
        "anchor",
        "cosmetic",
        "hoistable",
    ] {
        assert!(b.get(key).is_some(), "{key} in {b}");
    }
    let req = a["requirements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["lower"] == alpha.as_str() && r["upper"] == beta.as_str())
        .expect("uses alpha requires alpha");
    assert_eq!(strings(&req["reasons"]), ["uses alpha"]);
    // The normal form puts `unrelated` on the base it was built on.
    let step = a["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["change"] == unrelated.as_str())
        .expect("unrelated moves");
    let base = strings(&a["bases"]);
    assert_eq!(strings(&step["onto"]), base);
    assert_eq!(strings(&a["target"][&unrelated]), base);
    assert_eq!(strings(&a["target"][&beta]), [alpha]);
    assert!(
        a["commands"][0]
            .as_str()
            .unwrap()
            .starts_with("jj rebase -s")
    );
}

#[test]
fn a_cycle_is_a_refusal_in_the_analysis_not_a_failure() {
    let repo = Repo::new();
    repo.jj(&["new", "main", "-m", "f calls g"]);
    repo.write("src/f.rs", "pub fn f() -> u8 {\n    g()\n}\n");
    repo.jj(&["new", "-m", "g calls f"]);
    repo.write("src/g.rs", "pub fn g() -> u8 {\n    f()\n}\n");
    repo.jj(&["new"]);
    let a = repo.shape(&["analyze", "-r", "trunk()..@-"]);
    assert_eq!(a["refusal"]["kind"], "cycle", "{a}");
    assert!(
        a["refusal"]["message"]
            .as_str()
            .unwrap()
            .contains("require each other")
    );
    assert_eq!(a["refusal"]["changes"].as_array().unwrap().len(), 2);
    assert!(a["target"].is_null());
    assert_eq!(a["changes"].as_array().unwrap().len(), 2);
}

#[test]
fn split_moves_new_contracts_into_a_precursor_on_a_detached_operation() {
    let repo = Repo::new();
    repo.jj(&["new", "main", "-m", "store"]);
    repo.write(
        "src/store.rs",
        "pub trait Store {\n    fn get(&self) -> u8;\n}\n\npub fn open() -> u8 {\n    1\n}\n",
    );
    repo.jj(&["new"]);
    let store = repo.change_of("store");
    let head = repo.head();
    let tree = |at: &str| repo.jj(&["--at-op", at, "file", "show", "-r", &store, "src/store.rs"]);

    let analysis = repo.shape(&["analyze", "-r", "trunk()..@-"]);
    let c = &analysis["changes"][0];
    assert_eq!(c["hoistable"], true, "{analysis}");

    let out = repo.shape(&[
        "split",
        "--at-op",
        &head,
        "--change",
        &store,
        "--part",
        "contracts",
    ]);
    let op = out["op"].as_str().expect("an operation").to_owned();
    let precursor = out["precursor"].as_str().unwrap().to_owned();
    assert_eq!(repo.head(), head, "nothing was integrated");
    // The change keeps its id and its tree; its new parent holds the trait.
    assert_eq!(tree(&op), tree(&head));
    let parent = repo.jj(&[
        "--at-op",
        &op,
        "log",
        "--no-graph",
        "-r",
        &format!("change_id({store})-"),
        "-T",
        "change_id",
    ]);
    assert_eq!(parent.trim(), precursor);
    let moved = repo.jj(&[
        "--at-op",
        &op,
        "file",
        "show",
        "-r",
        &precursor,
        "src/store.rs",
    ]);
    assert!(
        moved.contains("pub trait Store") && !moved.contains("fn open"),
        "{moved}"
    );

    // Nothing to move: no operation.
    let none = repo.shape(&[
        "split", "--at-op", &head, "--change", &store, "--part", "cosmetic",
    ]);
    assert!(
        none["op"].is_null() && none["precursor"].is_null(),
        "{none}"
    );
}
