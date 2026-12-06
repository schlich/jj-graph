//! The steppable normalizer, end to end in throwaway repositories: a messy
//! repository walked through all seven stages, stopping early, going back,
//! aborting, and the work of other workspaces left alone throughout.

mod common;

use std::path::PathBuf;

use common::TempRepo;
use common::get;
use common::post;
use jj_graph::app::App;
use serde_json::Value;
use serde_json::json;

/// `base` with `main` on it, which trunk() and immutable_heads() name.
/// jj-shape is off, so stage 4 runs on jjr's reading alone wherever the
/// tests run; `with_jj_shape` turns it on.
fn repo_with_trunk(prefix: &str) -> TempRepo {
    let repo = TempRepo::new(prefix);
    repo.write("base.txt", "base\n");
    repo.jj(&["commit", "-m", "base"]);
    repo.jj(&["bookmark", "create", "main", "-r", "@-"]);
    for (alias, value) in [("trunk()", "main"), ("immutable_heads()", "main")] {
        repo.jj(&[
            "config",
            "set",
            "--repo",
            &format!("revset-aliases.\"{alias}\""),
            value,
        ]);
    }
    repo.jj(&["config", "set", "--repo", "jjr.shape-command", "none"]);
    repo
}

/// The jj-shape program to test with: `$JJ_GRAPH_SHAPE`, else `jj-shape`
/// on PATH; `None` when neither runs.
fn jj_shape() -> Option<String> {
    let program = std::env::var("JJ_GRAPH_SHAPE").unwrap_or_else(|_| "jj-shape".to_owned());
    std::process::Command::new(&program)
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|_| program)
}

fn mkdirs(repo: &TempRepo, path: &str) {
    if let Some(parent) = repo.dir.join(path).parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
}

fn write(repo: &TempRepo, path: &str, text: &str) {
    mkdirs(repo, path);
    repo.write(path, text);
}

fn change_of(repo: &TempRepo, description: &str) -> String {
    repo.jj(&[
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "-r",
        &format!("description(substring:{description:?})"),
        "-T",
        "change_id ++ \"\\n\"",
    ])
    .lines()
    .next()
    .unwrap_or_default()
    .to_owned()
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

/// Revisions of `revset`, one `title|parents` line each.
fn rows(repo: &TempRepo, revset: &str) -> Vec<String> {
    repo.jj(&[
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "-r",
        revset,
        "-T",
        r#"description.first_line() ++ "|" ++ parents.map(|p| p.description().first_line()).join(",") ++ "\n""#,
    ])
    .lines()
    .map(ToOwned::to_owned)
    .collect()
}

fn normalize(app: &mut App, route: &str, body: Value) -> Result<Value, String> {
    post(app, &format!("/api/normalize/{route}"), body).map(|r| r["normalize"].clone())
}

fn status(app: &mut App) -> Value {
    get(app, "/api/normalize", &[("preview", "1")]).unwrap()["normalize"].clone()
}

fn stage(v: &Value) -> &str {
    v["session"]["stage"].as_str().unwrap_or_default()
}

/// The open questions of a view: key and choice ids.
fn open_questions(v: &Value) -> Vec<(String, Vec<String>)> {
    v["proposal"]["questions"]
        .as_array()
        .map(|qs| {
            qs.iter()
                .filter(|q| q["answer"].is_null() && q["default"].is_null())
                .map(|q| {
                    (
                        q["key"].as_str().unwrap().to_owned(),
                        q["options"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|o| o["id"].as_str().unwrap().to_owned())
                            .collect(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The answer a careful person gives by default: fix what is plainly
/// broken, keep what might be intended, never pause.
fn careful(options: &[String]) -> String {
    for preferred in ["fix", "use", "rebase", "intentional", "keep", "fence"] {
        if let Some(o) = options.iter().find(|o| *o == preferred) {
            return o.clone();
        }
    }
    options
        .iter()
        .find(|o| o.starts_with("keep:"))
        .cloned()
        .unwrap_or_else(|| options[0].clone())
}

/// Answer every open question carefully and apply, stage by stage, skipping
/// a stage that refuses; returns the stages applied.
fn walk(app: &mut App) -> Vec<String> {
    let mut applied = Vec::new();
    let mut v = status(app);
    for _ in 0..20 {
        if v["session"]["status"] != "active" {
            break;
        }
        for (key, options) in open_questions(&v) {
            v = normalize(
                app,
                "decide",
                json!({ "key": key, "choice": careful(&options) }),
            )
            .unwrap();
        }
        let at = stage(&v).to_owned();
        v = match normalize(app, "apply", json!({})) {
            Ok(next) => {
                applied.push(at);
                next
            }
            Err(_) => normalize(app, "skip", json!({})).unwrap(),
        };
    }
    applied
}

/// A repository with one of everything the normalizer fixes:
/// - an empty, undescribed change left in the middle of nowhere;
/// - `feat: lexer`, divergent;
/// - a megamerge of `feat: parser` and `feat: docs` that carries an edit
///   of the parser's own line;
/// - an undescribed change with work in it;
/// - every arm on a trunk that has since moved on.
fn messy() -> TempRepo {
    let repo = repo_with_trunk("jj-graph-normalize");
    repo.jj(&["new", "main", "-m", "feat: parser"]);
    write(&repo, "src/parser.rs", "pub fn parse() -> u8 {\n    1\n}\n");
    write(&repo, "tests/parser.rs", "#[test]\nfn parses() {}\n");
    let parser = change_of(&repo, "feat: parser");
    repo.jj(&["new", "--no-edit", &parser]);

    repo.jj(&["new", "main", "-m", "feat: docs"]);
    write(&repo, "docs/guide.md", "# Guide\n");
    let docs = change_of(&repo, "feat: docs");

    repo.jj(&["new", "main", "-m", "feat: lexer"]);
    write(&repo, "src/lexer.rs", "pub fn lex() {}\n");
    let lexer = change_of(&repo, "feat: lexer");

    repo.jj(&["new", "main"]);
    write(&repo, "src/util.rs", "pub fn util() {}\n");
    repo.jj(&["util", "snapshot"]);

    // Two concurrent rewrites of the lexer leave it divergent.
    let before = head(&repo);
    repo.jj(&["describe", &lexer, "-m", "feat: lexer, one way"]);
    repo.jj(&[
        "--at-op",
        &before,
        "describe",
        &lexer,
        "-m",
        "feat: lexer, another way",
    ]);

    repo.jj(&["new", &parser, &docs, "-m", "local: megamerge"]);
    write(&repo, "src/parser.rs", "pub fn parse() -> u8 {\n    2\n}\n");
    repo.jj(&["new"]);

    // trunk() moves on.
    repo.jj(&["new", "--no-edit", "main", "-m", "trunk moves on"]);
    let moved = change_of(&repo, "trunk moves on");
    repo.jj(&["bookmark", "set", "main", "-r", &moved]);
    repo
}

#[test]
fn a_messy_repository_normalizes_stage_by_stage() {
    let repo = messy();
    assert!(
        !rows(&repo, "divergent()").is_empty(),
        "the lexer starts divergent"
    );
    let mut app = repo.app();

    let v = normalize(&mut app, "start", json!({})).unwrap();
    assert_eq!(stage(&v), "preflight");
    assert_eq!(v["session"]["status"], "active");
    // Starting again while one runs is refused.
    let err = normalize(&mut app, "start", json!({})).unwrap_err();
    assert!(err.contains("already at stage"), "{err}");

    let applied = walk(&mut app);
    assert!(applied.contains(&"hygiene".to_owned()), "{applied:?}");
    assert!(applied.contains(&"normal-form".to_owned()), "{applied:?}");
    let done = status(&mut app);
    assert_eq!(done["session"]["status"], "finished", "{done}");

    // Stage 1: no divergence, no stray empty change.
    assert!(
        rows(&repo, "divergent()").is_empty(),
        "{:?}",
        rows(&repo, "all()")
    );
    let empties = rows(
        &repo,
        "(mutable() & empty() & description(exact:\"\")) ~ working_copies() ~ merges()",
    );
    assert!(empties.is_empty(), "{empties:?}");
    // Stage 2: the megamerge's edit went into the arm that owns the line.
    let megamerge = repo.jj(&[
        "diff",
        "--ignore-working-copy",
        "--summary",
        "-r",
        "description(substring:\"local: megamerge\")",
    ]);
    assert!(megamerge.trim().is_empty(), "{megamerge}");
    assert!(
        std::fs::read_to_string(repo.dir.join("src/parser.rs"))
            .unwrap()
            .contains('2')
    );
    // Stage 4: every arm sits on the moved trunk().
    let roots = rows(&repo, "roots(mutable())");
    assert!(
        roots.iter().all(|r| r.ends_with("|trunk moves on")),
        "{roots:?}"
    );
    // Stage 6: every change with work is described.
    let undescribed = rows(
        &repo,
        "(mutable() ~ empty() ~ working_copies()) & description(exact:\"\")",
    );
    assert!(undescribed.is_empty(), "{undescribed:?}");
    // The session's checkpoints say what each stage did.
    let checkpoints = done["session"]["checkpoints"].as_array().unwrap();
    assert!(
        checkpoints
            .iter()
            .any(|c| c["stage"] == "hygiene" && c["integratedOp"] != c["beforeOp"])
    );

    // Normalizing a normalized repository writes nothing: every stage of a
    // second session is a no-op, and every change keeps its id and commit.
    let changes = || {
        repo.jj(&[
            "log",
            "--ignore-working-copy",
            "--no-graph",
            "-r",
            "mutable()",
            "-T",
            "change_id ++ \" \" ++ commit_id ++ \"\\n\"",
        ])
    };
    let before = changes();
    normalize(&mut app, "start", json!({})).unwrap();
    let again = walk(&mut app);
    assert!(again.contains(&"normal-form".to_owned()), "{again:?}");
    let second = status(&mut app);
    assert_eq!(second["session"]["status"], "finished", "{second}");
    for c in second["session"]["checkpoints"].as_array().unwrap() {
        assert_eq!(
            c["integratedOp"], c["beforeOp"],
            "stage {} wrote again: {c}",
            c["stage"]
        );
    }
    assert_eq!(changes(), before);
}

#[test]
fn stopping_after_hygiene_leaves_a_valid_repository() {
    let repo = messy();
    let mut app = repo.app();
    normalize(&mut app, "start", json!({})).unwrap();
    let v = normalize(&mut app, "apply", json!({})).unwrap();
    assert_eq!(stage(&v), "hygiene");
    let open = open_questions(&v);
    let (key, options) = open
        .iter()
        .find(|(k, _)| k.starts_with("divergent:"))
        .expect("the lexer's divergence is a question");
    let keep = options.iter().find(|o| o.starts_with("keep:")).unwrap();
    normalize(&mut app, "decide", json!({ "key": key, "choice": keep })).unwrap();
    // A wrong answer is refused with the choices.
    let err = normalize(&mut app, "decide", json!({ "key": key, "choice": "nope" })).unwrap_err();
    assert!(err.contains("takes one of"), "{err}");
    let v = normalize(&mut app, "apply", json!({})).unwrap();
    assert_eq!(stage(&v), "special-nodes");

    // Stop here: the repository is valid and stage 1's invariant holds.
    assert!(rows(&repo, "divergent()").is_empty());
    assert!(rows(&repo, "conflicts()").is_empty());
    let empties = rows(
        &repo,
        "(mutable() & empty() & description(exact:\"\")) ~ working_copies() ~ merges()",
    );
    assert!(empties.is_empty(), "{empties:?}");
    repo.jj(&["log", "-r", "all()"]);
}

#[test]
fn back_takes_out_only_the_last_stage_and_keeps_decisions() {
    let repo = messy();
    let mut app = repo.app();
    normalize(&mut app, "start", json!({})).unwrap();
    normalize(&mut app, "apply", json!({})).unwrap();
    let v = status(&mut app);
    let (key, options) = open_questions(&v)
        .into_iter()
        .find(|(k, _)| k.starts_with("divergent:"))
        .unwrap();
    let keep = options
        .iter()
        .find(|o| o.starts_with("keep:"))
        .unwrap()
        .clone();
    normalize(&mut app, "decide", json!({ "key": key, "choice": keep })).unwrap();
    normalize(&mut app, "apply", json!({})).unwrap();
    assert!(rows(&repo, "divergent()").is_empty());

    // Someone else commits meanwhile, in an unrelated change.
    repo.jj(&["new", "--no-edit", "main", "-m", "someone else's work"]);

    let v = normalize(&mut app, "back", json!({})).unwrap();
    assert_eq!(stage(&v), "hygiene");
    assert!(
        !rows(&repo, "divergent()").is_empty(),
        "stage 1 was taken back out"
    );
    assert_eq!(
        rows(&repo, "description(substring:\"someone else's work\")").len(),
        1,
        "the other work stays"
    );
    // The decision is still there: nothing to answer again.
    assert!(
        !open_questions(&v)
            .iter()
            .any(|(k, _)| k.starts_with("divergent:")),
        "{v}"
    );
    assert_eq!(v["session"]["decisions"][&key]["choice"], keep.as_str());
    // Applying again reaches the same result.
    normalize(&mut app, "apply", json!({})).unwrap();
    assert!(rows(&repo, "divergent()").is_empty());
}

/// A second workspace on `main` whose files hold an edit no one has
/// snapshotted: its working-copy change still looks empty.
struct Dirty {
    repo: TempRepo,
    second: PathBuf,
}

impl Drop for Dirty {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.second);
    }
}

fn dirty() -> Dirty {
    let repo = repo_with_trunk("jj-graph-normalize");
    repo.jj(&["new", "main", "-m", "feat: mine"]);
    write(&repo, "mine.txt", "mine\n");
    let second = repo.dir.with_extension("second");
    repo.jj(&[
        "workspace",
        "add",
        "--name",
        "second",
        "-r",
        "main",
        second.to_str().unwrap(),
    ]);
    std::fs::write(second.join("unsaved.txt"), "not snapshotted yet\n").unwrap();
    Dirty { repo, second }
}

fn snapshot_second(d: &Dirty) -> String {
    let out = std::process::Command::new("jj")
        .args(["--color", "never", "util", "snapshot"])
        .current_dir(&d.second)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    d.repo.jj(&[
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "-r",
        "second@",
        "-T",
        r#"self.diff().files().map(|f| f.path()).join(",")"#,
    ])
}

#[test]
fn another_workspace_is_fenced_and_its_unsnapshotted_work_survives() {
    let d = dirty();
    let mut app = d.repo.app();
    let v = normalize(&mut app, "start", json!({})).unwrap();
    let q = v["proposal"]["questions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|q| q["key"] == "workspace:second")
        .expect("stage 0 asks about the other workspace");
    assert_eq!(q["default"], "fence");
    normalize(&mut app, "apply", json!({})).unwrap();
    let v = status(&mut app);
    assert_eq!(v["session"]["foreignFences"], json!(["second"]));
    assert!(
        !v["session"]["fencedChanges"].as_array().unwrap().is_empty(),
        "{v}"
    );
    // Stage 1 does not see the other workspace's empty-looking working copy.
    assert!(
        !serde_json::to_string(&v["proposal"]["actions"])
            .unwrap()
            .contains("abandon-empty"),
        "{v}"
    );
    walk(&mut app);
    assert_eq!(
        snapshot_second(&d).trim(),
        "unsaved.txt",
        "its edit survived"
    );
}

#[test]
fn an_included_workspace_is_snapshotted_before_anything_is_rewritten() {
    let d = dirty();
    let mut app = d.repo.app();
    normalize(&mut app, "start", json!({})).unwrap();
    normalize(
        &mut app,
        "decide",
        json!({ "key": "workspace:second", "choice": "include" }),
    )
    .unwrap();
    let v = normalize(&mut app, "apply", json!({})).unwrap();
    assert_eq!(v["session"]["foreignFences"], json!([]));
    // Its edit is in its working-copy change now, so nothing calls it empty.
    let files = d.repo.jj(&[
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "-r",
        "second@",
        "-T",
        r#"self.diff().files().map(|f| f.path()).join(",")"#,
    ]);
    assert_eq!(files.trim(), "unsaved.txt");
}

#[test]
fn abort_takes_every_stage_back_out_and_keeps_concurrent_work() {
    let repo = messy();
    let mut app = repo.app();
    normalize(&mut app, "start", json!({})).unwrap();
    normalize(&mut app, "apply", json!({})).unwrap();
    let v = status(&mut app);
    for (key, options) in open_questions(&v) {
        normalize(
            &mut app,
            "decide",
            json!({ "key": key, "choice": careful(&options) }),
        )
        .unwrap();
    }
    normalize(&mut app, "apply", json!({})).unwrap();
    assert!(rows(&repo, "divergent()").is_empty());
    repo.jj(&["new", "--no-edit", "main", "-m", "concurrent work"]);

    let v = normalize(&mut app, "abort", json!({})).unwrap();
    assert_eq!(v["session"]["status"], "aborted");
    assert!(v["session"]["checkpoints"].as_array().unwrap().is_empty());
    assert!(
        !rows(&repo, "divergent()").is_empty(),
        "stage 1 is out again"
    );
    assert_eq!(
        rows(&repo, "description(substring:\"concurrent work\")").len(),
        1
    );
    // A new session can start after an abort.
    normalize(&mut app, "start", json!({})).unwrap();
}

#[test]
fn the_normal_form_comes_from_jj_shape_and_keeps_megamerges() {
    let Some(shape) = jj_shape() else {
        eprintln!("skipped: no jj-shape (set JJ_GRAPH_SHAPE or put it on PATH)");
        return;
    };
    let repo = repo_with_trunk("jj-graph-normalize");
    repo.jj(&["config", "set", "--repo", "jjr.shape-command", &shape]);
    // `notes` was stacked on `alpha` but needs nothing of it; the megamerge
    // composes `alpha` and `beta`.
    repo.jj(&["new", "main", "-m", "feat: alpha"]);
    write(&repo, "src/a.rs", "pub fn alpha() -> u8 {\n    1\n}\n");
    write(&repo, "tests/a.rs", "#[test]\nfn alpha() {}\n");
    let alpha = change_of(&repo, "feat: alpha");
    repo.jj(&["new", "-m", "docs: notes"]);
    write(&repo, "docs/notes.md", "notes\n");
    let notes = change_of(&repo, "docs: notes");
    repo.jj(&["new", "main", "-m", "feat: beta"]);
    write(&repo, "src/b.rs", "pub fn beta() -> u8 {\n    2\n}\n");
    write(&repo, "tests/b.rs", "#[test]\nfn beta() {}\n");
    let beta = change_of(&repo, "feat: beta");
    repo.jj(&["new", &alpha, &beta, "-m", "local: megamerge"]);
    repo.jj(&["new"]);

    let mut app = repo.app();
    normalize(&mut app, "start", json!({})).unwrap();
    let mut v = status(&mut app);
    while stage(&v) != "normal-form" {
        for (key, options) in open_questions(&v) {
            normalize(
                &mut app,
                "decide",
                json!({ "key": key, "choice": careful(&options) }),
            )
            .unwrap();
        }
        v = normalize(&mut app, "apply", json!({})).unwrap();
    }
    let actions = serde_json::to_string(&v["proposal"]["actions"]).unwrap();
    assert!(actions.contains(&format!("normal-form:{notes}")), "{v}");
    assert!(
        v["proposal"]["advisories"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| !a.as_str().unwrap().contains("No jj-shape")),
        "{v}"
    );
    let checks = v["preview"]["checks"].as_array().unwrap();
    for name in ["planned parents", "own diffs", "conflicts"] {
        let check = checks.iter().find(|c| c["name"] == name).unwrap();
        assert_eq!(check["ok"], true, "{check}");
    }
    normalize(&mut app, "apply", json!({})).unwrap();
    assert_eq!(
        rows(&repo, &format!("change_id({notes})")),
        ["docs: notes|base"]
    );
    assert_eq!(
        rows(&repo, "description(substring:\"local: megamerge\")"),
        ["local: megamerge|feat: alpha,feat: beta"]
    );
}

#[test]
fn skipping_defers_a_stage_and_auto_safe_stops_at_the_first_question() {
    let repo = messy();
    let mut app = repo.app();
    let v = normalize(&mut app, "start", json!({ "autoSafe": true })).unwrap();
    // Stage 0 asks nothing here, so it applied; stage 1 asks about the
    // divergent lexer, so auto-safe stopped there.
    assert_eq!(stage(&v), "hygiene", "{v}");
    assert!(!open_questions(&v).is_empty());
    let v = normalize(&mut app, "skip", json!({})).unwrap();
    assert_eq!(v["session"]["skipped"], json!(["hygiene"]));
    let v = normalize(&mut app, "back", json!({})).unwrap();
    assert_eq!(stage(&v), "hygiene");
    assert_eq!(v["session"]["skipped"], json!([]));
}
