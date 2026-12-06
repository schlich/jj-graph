//! The steppable normalizer's planning (jjr::normalize) and jj-shape's
//! analysis as jjr reads it (jjr::shape): what each stage proposes, asks
//! and refuses, on graphs built by hand, then as properties of generated
//! graphs.

use std::collections::BTreeSet;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;

use hegel::TestCase;
use hegel::generators as gs;
use jjr::graph::CommitSnapshot;
use jjr::graph::ImmutableHeadsFact;
use jjr::graph::JjrChange;
use jjr::graph::JjrGraph;
use jjr::graph::PreflightFacts;
use jjr::graph::PreflightRow;
use jjr::graph::TrunkFact;
use jjr::normalize::ActionKind;
use jjr::normalize::Facts;
use jjr::normalize::NormalizeSession;
use jjr::normalize::Proposal;
use jjr::normalize::Stage;
use jjr::normalize::TriageFact;
use jjr::normalize::TwinFact;
use jjr::normalize::TwinKind;
use jjr::normalize::WorkspaceFact;
use jjr::normalize::path_groups;
use jjr::normalize::propose;
use jjr::shape::ANALYSIS_FORMAT;
use jjr::shape::Requirement;
use jjr::shape::ShapeAnalysis;
use jjr::shape::ShapeChange;
use jjr::shape::ShapeStep;
use jjr::types::ChangeIntent;
use jjr::types::JjrRepoConfig;
use jjr::types::VerificationStatus;
use jjr::types::Zone;

static COMMIT_SEQ: AtomicUsize = AtomicUsize::new(0);

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

/// A mutable, verified, described behavioral change with code and tests.
fn change(change_id: &str, parents: &[&str]) -> JjrChange {
    let seq = COMMIT_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    JjrChange {
        change_id: change_id.to_owned(),
        prefix: None,
        current_commit: CommitSnapshot {
            commit_id: format!("{:0<40}", format!("{seq:a>8x}")),
            change_id: change_id.to_owned(),
            author: "t".to_owned(),
            files_count: Some(2),
            touched_paths: strings(&["src/lib.rs", "tests/lib.rs"]),
            description: format!("feat: {change_id}"),
            ..CommitSnapshot::default()
        },
        zone: Zone::Mutable,
        parents: strings(parents),
        children: Vec::new(),
        bookmarks: Vec::new(),
        remotes: Vec::new(),
        tags: Vec::new(),
        workspaces: Vec::new(),
        is_working_copy: false,
        is_hidden: false,
        intent: ChangeIntent::Behavioral,
        verification: VerificationStatus {
            formatted: Some(true),
            builds: Some(true),
            tests_pass: Some(true),
            verified: Some(true),
            ..Default::default()
        },
        is_divergent: false,
        divergent_commits: None,
    }
}

fn trunk() -> JjrChange {
    let mut t = change("kkkkkkkk", &[]);
    t.zone = Zone::Immutable;
    t.bookmarks = strings(&["main"]);
    t.current_commit.commit_id = "f".repeat(40);
    t.current_commit.description = "trunk".into();
    t
}

fn preflight() -> PreflightFacts {
    let trunk = PreflightRow {
        change_id: "kkkkkkkk".to_owned(),
        commit_id: "f".repeat(40),
        immutable: true,
    };
    PreflightFacts {
        trunk: TrunkFact::resolved(trunk.clone()),
        immutable_heads: ImmutableHeadsFact::resolved(vec![trunk]),
        remotes: strings(&["origin"]),
        ..PreflightFacts::default()
    }
}

fn graph(changes: Vec<JjrChange>) -> JjrGraph {
    let config = JjrRepoConfig {
        merge_same_change: jjr::types::MergeSameChange::Keep,
        ..JjrRepoConfig::default()
    };
    JjrGraph::new(changes, config, Some(preflight()))
}

fn session() -> NormalizeSession {
    NormalizeSession::new("t", "default", "op0", None, false)
}

/// Facts whose scope is every mutable change of `g`.
fn facts(g: &JjrGraph) -> Facts {
    Facts {
        op: "op0".into(),
        scope: g.mutable().iter().map(|c| c.change_id.clone()).collect(),
        ..Facts::default()
    }
}

fn keys(p: &Proposal) -> Vec<&str> {
    p.questions.iter().map(|q| q.key.as_str()).collect()
}

/// A behavioral change `bbbbbbbb` on trunk, and a structural refactor
/// `ssssssss` above it.
fn structural_above_behavioral() -> JjrGraph {
    let mut s = change("ssssssss", &["bbbbbbbb"]);
    s.intent = ChangeIntent::Structural;
    s.current_commit.description = "refactor: rename the helper".into();
    s.current_commit.touched_paths = strings(&["src/lib.rs"]);
    graph(vec![trunk(), change("bbbbbbbb", &["kkkkkkkk"]), s])
}

fn analysis(requirements: Vec<Requirement>, steps: Vec<ShapeStep>) -> ShapeAnalysis {
    let shape_change = |id: &str| ShapeChange {
        change: id.into(),
        title: id.into(),
        ..ShapeChange::default()
    };
    ShapeAnalysis {
        format: ANALYSIS_FORMAT.into(),
        changes: vec![shape_change("bbbbbbbb"), shape_change("ssssssss")],
        bases: vec!["f".repeat(40)],
        requirements,
        target: Some(
            steps
                .iter()
                .map(|s| (s.change.clone(), s.onto.clone()))
                .collect(),
        ),
        steps,
        ..ShapeAnalysis::default()
    }
}

#[test]
fn the_shape_contract_reads_jj_shapes_own_output() {
    // Written by `jj-shape analyze -r 'trunk()..@'` on its test repository:
    // `uses alpha` calls what `alpha` defines; `unrelated` needs neither.
    let a = ShapeAnalysis::parse(include_str!("fixtures/shape-analysis.json")).unwrap();
    let id = |title: &str| {
        a.changes
            .iter()
            .find(|c| c.title == title)
            .unwrap()
            .change
            .clone()
    };
    let (alpha, uses, unrelated) = (id("alpha"), id("uses alpha"), id("unrelated"));
    assert!(a.requires(&alpha, &uses));
    assert_eq!(a.reasons(&alpha, &uses), ["uses alpha"]);
    assert!(!a.requires(&unrelated, &uses) && !a.requires(&alpha, &unrelated));
    assert!(a.refusal.is_none() && !a.is_normal());
    let args = a.step_args();
    let moved = args
        .iter()
        .find(|s| s[2] == format!("change_id({unrelated})"))
        .unwrap();
    assert_eq!(moved[0..2], ["rebase", "--source"]);
    assert_eq!(moved[3], "--onto");
    assert!(moved[4].starts_with("commit_id("), "{moved:?}");

    let other = include_str!("fixtures/shape-analysis.json")
        .replace(ANALYSIS_FORMAT, "jj-shape.analysis/9");
    assert!(ShapeAnalysis::parse(&other).is_err());
}

#[test]
fn a_structural_change_that_needs_the_behavior_below_it_is_a_gate_not_a_relabel() {
    let g = structural_above_behavioral();
    let mut f = facts(&g);
    f.shape = Some(analysis(
        vec![Requirement {
            lower: "bbbbbbbb".into(),
            upper: "ssssssss".into(),
            reasons: strings(&["uses helper"]),
        }],
        Vec::new(),
    ));
    let mut s = session();
    let p = propose(Stage::NormalForm, &g, &f, &s);
    assert_eq!(keys(&p), ["coupled:ssssssss:bbbbbbbb"]);
    assert!(p.questions[0].prompt.contains("uses helper"));
    assert!(p.actions.is_empty(), "{:?}", p.actions);
    assert!(!p.can_apply());
    // Nothing relabelled it.
    assert_eq!(g.get("ssssssss").unwrap().intent, ChangeIntent::Structural);

    s.decide("coupled:ssssssss:bbbbbbbb", "extract");
    let p = propose(Stage::NormalForm, &g, &f, &s);
    assert_eq!(p.refusals[0].code, "coupled");
    s.decide("coupled:ssssssss:bbbbbbbb", "refactor");
    let p = propose(Stage::NormalForm, &g, &f, &s);
    assert!(p.can_apply() && p.actions.is_empty());
}

#[test]
fn an_independent_structural_change_is_left_to_the_normal_form() {
    let g = structural_above_behavioral();
    let mut f = facts(&g);
    let trunk = "f".repeat(40);
    f.shape = Some(analysis(
        Vec::new(),
        vec![ShapeStep {
            change: "ssssssss".into(),
            onto: vec![trunk.clone()],
        }],
    ));
    let p = propose(Stage::NormalForm, &g, &f, &session());
    assert!(p.questions.is_empty(), "{:?}", keys(&p));
    let a = &p.actions[0];
    assert_eq!(a.key, "normal-form:ssssssss");
    assert_eq!(
        a.args,
        [
            "rebase",
            "--source",
            "change_id(ssssssss)",
            "--onto",
            &format!("commit_id({trunk})")
        ]
    );
    assert_eq!(a.expect_parents, [trunk]);
    assert!(a.safe && p.is_safe());
}

#[test]
fn without_jj_shape_the_order_is_a_question_and_sinking_is_the_diagnostics_fix() {
    let g = structural_above_behavioral();
    let mut f = facts(&g);
    f.shape_note = Some("jj-shape is not installed".into());
    let mut s = session();
    let p = propose(Stage::NormalForm, &g, &f, &s);
    assert_eq!(keys(&p), ["order:ssssssss:bbbbbbbb"]);
    assert!(p.advisories.iter().any(|a| a.contains("not installed")));
    s.decide("order:ssssssss:bbbbbbbb", "sink");
    let p = propose(Stage::NormalForm, &g, &f, &s);
    assert_eq!(
        p.actions[0].args,
        ["rebase", "-r", "ssssssss", "-B", "bbbbbbbb"]
    );
    assert!(
        !p.is_safe(),
        "sinking without the code's requirements is confirmed"
    );
}

#[test]
fn clean_changes_are_left_alone_by_every_stage() {
    let mut wc = change("wwwwwwww", &["bbbbbbbb"]);
    wc.is_working_copy = true;
    wc.current_commit.is_empty = true;
    wc.current_commit.description = String::new();
    wc.current_commit.touched_paths = Vec::new();
    wc.intent = ChangeIntent::WorkingCopy;
    let g = graph(vec![trunk(), change("bbbbbbbb", &["kkkkkkkk"]), wc]);
    let mut f = facts(&g);
    f.shape = Some(ShapeAnalysis {
        format: ANALYSIS_FORMAT.into(),
        ..ShapeAnalysis::default()
    });
    for stage in [
        Stage::Hygiene,
        Stage::SpecialNodes,
        Stage::Decomposition,
        Stage::NormalForm,
        Stage::Polish,
    ] {
        let p = propose(stage, &g, &f, &session());
        assert!(p.is_empty(), "{stage}: {p:?}");
        assert!(p.can_apply() && p.is_safe());
    }
}

#[test]
fn a_fenced_change_is_never_a_target() {
    let mut empty = change("eeeeeeee", &["kkkkkkkk"]);
    empty.current_commit.is_empty = true;
    empty.current_commit.description = String::new();
    empty.current_commit.touched_paths = Vec::new();
    let g = graph(vec![trunk(), empty]);
    let f = facts(&g);
    let mut s = session();
    let p = propose(Stage::Hygiene, &g, &f, &s);
    assert_eq!(p.actions[0].args, ["abandon", "eeeeeeee"]);
    // Should a fenced change ever reach the scope, the stage refuses.
    s.fenced_changes = strings(&["eeeeeeee"]);
    let p = propose(Stage::Hygiene, &g, &f, &s);
    assert_eq!(p.refusals[0].code, "fenced");
    assert!(!p.can_apply());
}

#[test]
fn landed_work_is_dropped_and_divergence_needs_a_choice() {
    let mut twin = change("tttttttt", &["kkkkkkkk"]);
    twin.current_commit.commit_id = "1".repeat(40);
    let mut copy = change("pppppppp", &["kkkkkkkk"]);
    copy.current_commit.commit_id = "2".repeat(40);
    let mut near = change("nnnnnnnn", &["kkkkkkkk"]);
    near.current_commit.commit_id = "3".repeat(40);
    let mut d1 = change("dddddddd", &["kkkkkkkk"]);
    d1.current_commit.commit_id = "4".repeat(40);
    let mut d2 = d1.clone();
    d2.current_commit.commit_id = "5".repeat(40);
    let g = graph(vec![trunk(), twin, copy, near, d1, d2]);
    let mut f = facts(&g);
    let landed = |change: &str, commit: &str, kind, identical| TwinFact {
        change: change.into(),
        commit: commit.repeat(40),
        landed: "9".repeat(40),
        kind,
        identical,
    };
    f.twins = vec![
        landed("tttttttt", "1", TwinKind::SameChange, true),
        landed("pppppppp", "2", TwinKind::SamePatch, true),
        landed("nnnnnnnn", "3", TwinKind::SamePatch, false),
    ];
    let mut s = session();
    let p = propose(Stage::Hygiene, &g, &f, &s);
    let args: Vec<Vec<String>> = p.actions.iter().map(|a| a.args.clone()).collect();
    // The copy that landed as itself goes first: abandoning is allowed while
    // a change is divergent, rebasing is not.
    assert_eq!(
        args[0],
        ["abandon", &format!("commit_id({})", "1".repeat(40))]
    );
    assert_eq!(
        args[1],
        [
            "rebase",
            "--source",
            &format!("commit_id({})", "2".repeat(40)),
            "--onto",
            "trunk()",
            "--skip-emptied"
        ]
    );
    let mut asked = keys(&p);
    asked.sort();
    assert_eq!(
        asked,
        ["divergent:dddddddd", &format!("landed:{}", "3".repeat(40))]
    );
    let divergent = p.question("divergent:dddddddd").unwrap();
    let keep = &divergent.options[0].id;
    assert!(keep.starts_with("keep:"));
    s.decide("divergent:dddddddd", keep);
    let p = propose(Stage::Hygiene, &g, &f, &s);
    assert!(p.actions.iter().any(|a| a.key.starts_with("abandon-copy:")));
}

#[test]
fn stage_0_fences_other_workspaces_unless_someone_includes_them() {
    let mut agent = change("aaaaaaaa", &["kkkkkkkk"]);
    agent.workspaces = strings(&["agent"]);
    let mut gone = change("gggggggg", &["kkkkkkkk"]);
    gone.workspaces = strings(&["gone"]);
    let g = graph(vec![trunk(), agent, gone]);
    let mut f = facts(&g);
    let ws = |name: &str, change: &str, exists: bool, ours: bool| WorkspaceFact {
        name: name.into(),
        path: Some(format!("/w/{name}")),
        exists,
        ours,
        wc_change: Some(change.into()),
        wc_commit: None,
        idle_secs: Some(30),
    };
    f.workspaces = vec![
        ws("default", "kkkkkkkk", true, true),
        ws("agent", "aaaaaaaa", true, false),
        ws("gone", "gggggggg", false, false),
    ];
    let mut s = session();
    let p = propose(Stage::Preflight, &g, &f, &s);
    assert!(
        p.can_apply() && p.is_safe(),
        "the safe answers stand by default"
    );
    assert_eq!(
        p.question("workspace:agent").unwrap().default.as_deref(),
        Some("fence")
    );
    assert_eq!(
        p.question("workspace:gone").unwrap().default.as_deref(),
        Some("keep")
    );
    assert!(
        p.question("workspace:agent")
            .unwrap()
            .prompt
            .contains("0m ago")
    );
    let fences = p.fences.clone().unwrap();
    assert_eq!(fences.workspaces, ["agent", "gone"]);
    assert_eq!(fences.changes, ["aaaaaaaa", "gggggggg"]);

    s.decide("workspace:agent", "include");
    s.decide("workspace:gone", "forget");
    let p = propose(Stage::Preflight, &g, &f, &s);
    assert!(
        matches!(&p.actions[0].kind, ActionKind::Snapshot { workspace, .. } if workspace == "agent")
    );
    assert_eq!(p.actions[1].args, ["workspace", "forget", "gone"]);
    assert!(p.fences.unwrap().workspaces.is_empty());
}

#[test]
fn splitting_only_follows_a_confirmed_defect_and_keeps_the_change_id() {
    let mut tangled = change("tttttttt", &["kkkkkkkk"]);
    tangled.current_commit.touched_paths = strings(&[
        "tests/a.rs",
        "docs/a.md",
        "src/a.rs",
        "ci/build.yml",
        "src/b.rs",
    ]);
    let g = graph(vec![trunk(), tangled, change("cccccccc", &["kkkkkkkk"])]);
    let mut f = facts(&g);
    f.triage = vec![
        TriageFact {
            change: "tttttttt".into(),
            entangled: 0.9,
            debug_or_secrets: 0.0,
        },
        TriageFact {
            change: "cccccccc".into(),
            entangled: 0.1,
            debug_or_secrets: 0.0,
        },
    ];
    let mut s = session();
    let p = propose(Stage::Decomposition, &g, &f, &s);
    assert_eq!(keys(&p), ["split:tttttttt"]);
    assert!(
        p.actions.is_empty(),
        "nothing splits before the person says so"
    );
    s.decide("split:tttttttt", "split");
    let p = propose(Stage::Decomposition, &g, &f, &s);
    // Three areas besides the tests: docs and ci move below; the change
    // keeps its largest area, src, with the tests that cover it.
    assert_eq!(p.actions.len(), 2, "{:?}", p.actions);
    for a in &p.actions {
        assert_eq!(
            a.args[0..5],
            [
                "squash",
                "--from",
                "tttttttt",
                "--insert-before",
                "tttttttt"
            ]
        );
        assert!(!a.safe);
        assert!(
            !a.args
                .iter()
                .any(|x| x.contains("src/") || x.contains("tests/")),
            "{:?}",
            a.args
        );
    }
    assert!(
        p.actions[0]
            .args
            .iter()
            .any(|x| x == "root-file:\"docs/a.md\"")
    );
    assert!(
        p.actions[1]
            .args
            .iter()
            .any(|x| x == "root-file:\"ci/build.yml\"")
    );
}

#[test]
fn stages_never_undo_each_other() {
    // Stage 3 only splits; stage 4 only rebases: nothing merges pieces back.
    let g = structural_above_behavioral();
    let mut f = facts(&g);
    f.triage = vec![TriageFact {
        change: "bbbbbbbb".into(),
        entangled: 0.95,
        debug_or_secrets: 0.0,
    }];
    let trunk = "f".repeat(40);
    f.shape = Some(analysis(
        Vec::new(),
        vec![ShapeStep {
            change: "ssssssss".into(),
            onto: vec![trunk],
        }],
    ));
    let mut s = session();
    for key in ["split:bbbbbbbb", "order:ssssssss:bbbbbbbb"] {
        s.decide(key, "split");
    }
    for (stage, allowed) in [
        (Stage::Decomposition, "squash"),
        (Stage::NormalForm, "rebase"),
    ] {
        for a in propose(stage, &g, &f, &s).actions {
            if a.kind == ActionKind::Jj {
                assert_eq!(a.args[0], allowed, "{stage}: {:?}", a.args);
            }
            if a.args.first().is_some_and(|c| c == "squash") {
                assert!(
                    a.args.contains(&"--insert-before".to_owned()),
                    "{:?}",
                    a.args
                );
            }
        }
    }
}

#[test]
fn a_merge_that_needs_both_lines_of_work_is_not_a_megamerge() {
    use jjr::graph::DiagnosticCode;
    use jjr::types::DagShape;
    use jjr::types::IntentInfo;
    use jjr::types::infer_intent_fallback;

    // jj-shape's normal form gives a change that uses two arms both as
    // parents; jjr agrees that is a change, not a local composition.
    let mut both = change("cccccccc", &["aaaaaaaa", "bbbbbbbb"]);
    both.current_commit.description = "feat: use the parser and the lexer".into();
    let g = graph(vec![
        trunk(),
        change("aaaaaaaa", &["kkkkkkkk"]),
        change("bbbbbbbb", &["kkkkkkkk"]),
        both,
        change("dddddddd", &["cccccccc"]),
    ]);
    let codes: Vec<DiagnosticCode> = g.diagnose().into_iter().map(|d| d.code).collect();
    assert!(
        !codes.contains(&DiagnosticCode::MegamergeNotEmpty),
        "{codes:?}"
    );
    assert!(!codes.contains(&DiagnosticCode::InteriorMerge), "{codes:?}");
    assert!(!g.is_megamerge(g.get("cccccccc").unwrap()));
    assert_ne!(g.classify_shape(), DagShape::Megamerge);

    // An empty or undescribed merge is still a composition.
    let mut composition = change("eeeeeeee", &["aaaaaaaa", "bbbbbbbb"]);
    composition.current_commit.description = String::new();
    let g = graph(vec![
        trunk(),
        change("aaaaaaaa", &["kkkkkkkk"]),
        change("bbbbbbbb", &["kkkkkkkk"]),
        composition,
    ]);
    assert!(g.is_megamerge(g.get("eeeeeeee").unwrap()));

    let info = |description: &'static str, is_empty: bool| IntentInfo {
        description,
        is_empty,
        mutable_parent_count: 2,
        ..IntentInfo::default()
    };
    assert_eq!(
        infer_intent_fallback(&info("feat: use both", false)),
        ChangeIntent::Behavioral
    );
    assert_eq!(
        infer_intent_fallback(&info("", false)),
        ChangeIntent::Megamerge
    );
    assert_eq!(
        infer_intent_fallback(&info("merge", true)),
        ChangeIntent::Megamerge
    );
}

// ---------------------------------------------------------------------------
// Properties over generated graphs (Hegel). Each mirrors a rule of the brief
// the stages are held to; `spec/Session.qnt` models the session around them.

const IDS: [&str; 6] = [
    "mmmmmmmm", "nnnnnnnn", "oooooooo", "pppppppp", "qqqqqqqq", "rrrrrrrr",
];
const PATHS: [&str; 8] = [
    "src/a.rs",
    "src/b.rs",
    "lib/c.rs",
    "docs/d.md",
    "ci/e.yml",
    "tests/a.rs",
    "tests/b.rs",
    "Cargo.toml",
];
const INTENTS: [ChangeIntent; 4] = [
    ChangeIntent::Behavioral,
    ChangeIntent::Structural,
    ChangeIntent::Activation,
    ChangeIntent::TestHarness,
];

/// A mutable forest on trunk: each change on trunk or on earlier changes
/// (now and then a merge of two), of a random intent, with random paths,
/// sometimes empty, sometimes undescribed.
#[hegel::composite]
fn graphs(tc: &TestCase) -> JjrGraph {
    let n = tc.draw(gs::integers::<usize>().min_value(1).max_value(IDS.len()));
    let mut changes = vec![trunk()];
    for (i, id) in IDS.iter().take(n).enumerate() {
        let earlier: Vec<String> = std::iter::once("kkkkkkkk")
            .chain(IDS[..i].iter().copied())
            .map(str::to_owned)
            .collect();
        let mut parents = vec![tc.draw(gs::sampled_from(earlier.clone()))];
        if tc.draw(gs::weighted_booleans(0.15)) {
            let other = tc.draw(gs::sampled_from(earlier));
            if !parents.contains(&other) {
                parents.push(other);
            }
        }
        let parents: Vec<&str> = parents.iter().map(String::as_str).collect();
        let mut c = change(id, &parents);
        c.intent = tc.draw(gs::sampled_from(INTENTS.to_vec()));
        c.current_commit.touched_paths = tc.draw(gs::subsequences(strings(&PATHS)).max_size(4));
        if c.current_commit.touched_paths.is_empty() || tc.draw(gs::weighted_booleans(0.15)) {
            c.current_commit.is_empty = true;
            c.current_commit.touched_paths.clear();
        }
        if tc.draw(gs::weighted_booleans(0.2)) {
            c.current_commit.description.clear();
        }
        changes.push(c);
    }
    graph(changes)
}

/// A probability in hundredths.
fn chance(tc: &TestCase) -> f64 {
    tc.draw(gs::integers::<u8>().max_value(100)) as f64 / 100.0
}

/// What triage, jj-shape and the narrator might say about `scope`.
fn random_facts(tc: &TestCase, g: &JjrGraph, scope: Vec<String>) -> Facts {
    let mut f = facts(g);
    f.triage = scope
        .iter()
        .map(|c| TriageFact {
            change: c.clone(),
            entangled: chance(tc),
            debug_or_secrets: chance(tc),
        })
        .collect();
    if tc.draw(gs::booleans()) {
        let lowers = tc.draw(gs::subsequences(scope.clone()).max_size(3));
        let requirements = lowers
            .into_iter()
            .map(|lower| Requirement {
                upper: tc.draw(gs::sampled_from(scope.clone())),
                lower,
                reasons: strings(&["uses it"]),
            })
            .collect();
        let steps = tc
            .draw(gs::subsequences(scope.clone()).max_size(3))
            .into_iter()
            .map(|change| ShapeStep {
                change,
                onto: vec!["f".repeat(40)],
            })
            .collect();
        f.shape = Some(analysis(requirements, steps));
    }
    f.names = scope
        .iter()
        .map(|c| (c.clone(), format!("feat: {c}")))
        .collect();
    f.scope = scope;
    f
}

/// `session` with every question of `stage` answered at random, twice over,
/// as answers can raise new questions; and the proposal it ends with.
fn answer_at_random(
    tc: &TestCase,
    stage: Stage,
    g: &JjrGraph,
    f: &Facts,
    mut s: NormalizeSession,
) -> (NormalizeSession, Proposal) {
    for _ in 0..2 {
        for q in propose(stage, g, f, &s).questions {
            let ids: Vec<String> = q.options.iter().map(|o| o.id.clone()).collect();
            s.decide(&q.key, &tc.draw(gs::sampled_from(ids)));
        }
    }
    let p = propose(stage, g, f, &s);
    (s, p)
}

/// `change` and its mutable ancestors.
fn with_ancestors(g: &JjrGraph, change: &str) -> BTreeSet<String> {
    let mut seen = BTreeSet::new();
    let mut todo = vec![change.to_owned()];
    while let Some(c) = todo.pop() {
        if let Some(x) = g.get(&c)
            && x.zone == Zone::Mutable
            && seen.insert(c)
        {
            todo.extend(x.parents.iter().cloned());
        }
    }
    seen
}

#[hegel::test(test_cases = 300)]
fn proposals_are_deterministic_and_never_touch_a_fence(tc: TestCase) {
    let g = tc.draw(graphs());
    // Another workspace's change and its ancestors are fenced, and out of
    // the scope, as jj-graph's stage 0 leaves them.
    let all: Vec<String> = g.mutable().iter().map(|c| c.change_id.clone()).collect();
    let fenced = with_ancestors(&g, &tc.draw(gs::sampled_from(all.clone())));
    let scope: Vec<String> = all.into_iter().filter(|c| !fenced.contains(c)).collect();
    let f = random_facts(&tc, &g, scope);
    let mut s = session();
    s.fenced_changes = fenced.iter().cloned().collect();
    for stage in Stage::ALL {
        let (answered, p) = answer_at_random(&tc, stage, &g, &f, s.clone());
        assert_eq!(
            p,
            propose(stage, &g, &f, &answered),
            "{stage} is deterministic"
        );
        for a in &p.actions {
            assert!(
                a.affected
                    .iter()
                    .all(|c| f.scope.contains(c) && !fenced.contains(c)),
                "{stage}: {} reaches past the fence ({:?})",
                a.label,
                a.affected
            );
            // absorb rewrites ancestors it does not name as its target.
            if a.args.first().is_some_and(|c| c == "absorb") {
                let into = a.args.iter().skip_while(|x| *x != "--into").nth(1);
                let into = into.expect("absorb names where the edits may go");
                assert!(fenced.iter().all(|c| !into.contains(c.as_str())), "{into}");
            }
        }
        assert!(
            p.refusals.iter().all(|r| r.code != "fenced"),
            "{stage}: {p:?}"
        );
    }
}

#[hegel::test(test_cases = 200)]
fn absorbing_a_megamerges_edits_never_reaches_a_fenced_arm(tc: TestCase) {
    // Arms on trunk, some stacked; an undescribed megamerge of their heads
    // with edits of its own; some arms (and what is below them) fenced.
    let n = tc.draw(gs::integers::<usize>().min_value(2).max_value(5));
    let mut changes = vec![trunk()];
    for (i, id) in IDS.iter().take(n).enumerate() {
        let earlier: Vec<&str> = std::iter::once("kkkkkkkk")
            .chain(IDS[..i].iter().copied())
            .collect();
        changes.push(change(id, &[tc.draw(gs::sampled_from(earlier))]));
    }
    let heads: Vec<&str> = IDS[..n]
        .iter()
        .copied()
        .filter(|id| !changes.iter().any(|c| c.parents.iter().any(|p| p == id)))
        .collect();
    tc.assume(heads.len() >= 2);
    let mut megamerge = change("wwwwwwww", &heads);
    megamerge.current_commit.description.clear();
    changes.push(megamerge);
    let g = graph(changes);
    let mut fenced = BTreeSet::new();
    for arm in tc.draw(gs::subsequences(IDS[..n].to_vec()).min_size(1)) {
        fenced.extend(with_ancestors(&g, arm));
    }
    let mut f = facts(&g);
    f.scope.retain(|c| !fenced.contains(c));
    let mut s = session();
    s.fenced_changes = fenced.iter().cloned().collect();
    let p = propose(Stage::SpecialNodes, &g, &f, &s);
    let edited = p
        .questions
        .iter()
        .find(|q| q.key.ends_with(":wwwwwwww") && q.key.starts_with("MEGAMERGE_NOT_EMPTY"));
    let arms_in_scope = IDS[..n].iter().any(|c| f.scope.iter().any(|x| x == c));
    let Some(q) = edited else {
        assert!(
            !arms_in_scope,
            "an edited megamerge with arms to take its edits is a question: {p:?}"
        );
        return;
    };
    s.decide(&q.key, "fix");
    let p = propose(Stage::SpecialNodes, &g, &f, &s);
    let absorb = p
        .actions
        .iter()
        .find(|a| a.args.first().is_some_and(|c| c == "absorb"))
        .unwrap();
    let into = absorb
        .args
        .iter()
        .skip_while(|x| *x != "--into")
        .nth(1)
        .unwrap();
    assert!(
        fenced.iter().all(|c| !into.contains(c.as_str())),
        "{into} reaches a fenced arm"
    );
    assert!(
        absorb.affected.iter().all(|c| f.scope.contains(c)),
        "{:?}",
        absorb.affected
    );
    assert!(p.refusals.iter().all(|r| r.code != "fenced"), "{p:?}");
}

#[hegel::test(test_cases = 300)]
fn a_split_keeps_the_change_its_tests_and_an_area_of_its_own(tc: TestCase) {
    let paths = tc.draw(gs::subsequences(strings(&PATHS)).min_size(2));
    let groups = path_groups(&paths);
    let areas = groups.iter().filter(|(n, _)| n != "tests").count();
    tc.assume(areas > 1);
    let tests: BTreeSet<&String> = groups
        .iter()
        .filter(|(n, _)| n == "tests")
        .flat_map(|(_, files)| files)
        .collect();
    let mut tangled = change("tttttttt", &["kkkkkkkk"]);
    tangled.current_commit.touched_paths = paths.clone();
    let g = graph(vec![trunk(), tangled]);
    let mut f = facts(&g);
    f.triage = vec![TriageFact {
        change: "tttttttt".into(),
        entangled: 0.9,
        debug_or_secrets: 0.0,
    }];
    let mut s = session();
    s.decide("split:tttttttt", "split");
    let p = propose(Stage::Decomposition, &g, &f, &s);
    let splits: Vec<_> = p
        .actions
        .iter()
        .filter(|a| a.key.starts_with("split:"))
        .collect();
    assert_eq!(
        splits.len(),
        areas - 1,
        "one precursor per area but the kept one"
    );
    let mut moved = BTreeSet::new();
    for a in &splits {
        assert_eq!(
            a.args[0..5],
            [
                "squash",
                "--from",
                "tttttttt",
                "--insert-before",
                "tttttttt"
            ]
        );
        let files: Vec<String> = a
            .args
            .iter()
            .filter_map(|x| x.strip_prefix("root-file:"))
            .map(|x| x.trim_matches('"').to_owned())
            .collect();
        assert!(
            !files.is_empty() && files.iter().all(|x| !tests.contains(x)),
            "{:?}",
            a.args
        );
        for x in files {
            assert!(moved.insert(x), "a file moves once");
        }
    }
    let kept: Vec<&String> = paths.iter().filter(|x| !moved.contains(*x)).collect();
    assert!(
        kept.iter().any(|x| !tests.contains(x)),
        "the change keeps an area: {kept:?}"
    );
    assert!(
        tests.iter().all(|x| kept.contains(x)),
        "the change keeps its tests: {kept:?}"
    );
}

#[hegel::test(test_cases = 300)]
fn each_stage_keeps_to_its_own_rewrites(tc: TestCase) {
    // So no stage undoes another: stage 3 only splits off precursors (and
    // folds a pre-existing tests-only change into its behavior), stage 4
    // only rebases, later stages never squash, and polish describes only
    // what has no description.
    let g = tc.draw(graphs());
    let scope: Vec<String> = g.mutable().iter().map(|c| c.change_id.clone()).collect();
    let f = random_facts(&tc, &g, scope);
    for stage in Stage::ALL {
        let (_, p) = answer_at_random(&tc, stage, &g, &f, session());
        for a in p.actions.iter().filter(|a| a.kind == ActionKind::Jj) {
            let command = a.args[0].as_str();
            let ok = match stage {
                Stage::Preflight => command == "workspace",
                Stage::Hygiene => ["abandon", "rebase"].contains(&command),
                Stage::SpecialNodes => command != "describe",
                Stage::Decomposition => {
                    command == "squash"
                        && if a.args.iter().any(|x| x == "--into") {
                            g.get(&a.args[2]).unwrap().intent == ChangeIntent::TestHarness
                        } else {
                            a.args[1..5] == ["--from", &a.args[2], "--insert-before", &a.args[2]]
                        }
                }
                Stage::NormalForm => command == "rebase",
                Stage::Verification => command == "fix",
                Stage::Polish => {
                    command == "describe"
                        && g.get(&a.args[1])
                            .unwrap()
                            .current_commit
                            .description
                            .is_empty()
                }
            };
            assert!(ok, "{stage} ran {:?}", a.args);
        }
    }
}

#[hegel::test(test_cases = 300)]
fn a_structural_change_that_needs_the_behavior_below_it_is_always_asked(tc: TestCase) {
    // A stack on trunk where structural `s` sits right on behavioral `b`,
    // and the code says `s` needs `b`.
    let n = tc.draw(gs::integers::<usize>().min_value(2).max_value(IDS.len()));
    let at = tc.draw(gs::integers::<usize>().max_value(n - 2));
    let (b, s) = (IDS[at], IDS[at + 1]);
    let mut changes = vec![trunk()];
    for (i, id) in IDS.iter().take(n).enumerate() {
        let parent = if i == 0 { "kkkkkkkk" } else { IDS[i - 1] };
        let mut c = change(id, &[parent]);
        c.intent = if *id == s {
            ChangeIntent::Structural
        } else if *id == b {
            ChangeIntent::Behavioral
        } else {
            tc.draw(gs::sampled_from(INTENTS.to_vec()))
        };
        changes.push(c);
    }
    let g = graph(changes);
    let mut f = facts(&g);
    f.shape = Some(analysis(
        vec![Requirement {
            lower: b.into(),
            upper: s.into(),
            reasons: strings(&["calls it"]),
        }],
        Vec::new(),
    ));
    let key = format!("coupled:{s}:{b}");
    let p = propose(Stage::NormalForm, &g, &f, &session());
    let q = p.question(&key).expect("the coupling is a question");
    assert!(
        q.is_open() && !p.can_apply(),
        "nothing decides it but a person"
    );
    assert!(p.actions.iter().all(|a| !a.affected.iter().any(|c| c == s)));
    // Whatever the person answers, nothing relabels or moves `s` on its own.
    let choice = tc.draw(gs::sampled_from(
        q.options.iter().map(|o| o.id.clone()).collect::<Vec<_>>(),
    ));
    let mut decided = session();
    decided.decide(&key, &choice);
    let p = propose(Stage::NormalForm, &g, &f, &decided);
    assert!(
        p.actions
            .iter()
            .all(|a| a.args.first().is_some_and(|c| c == "rebase"))
    );
    assert!(p.actions.iter().all(|a| !a.affected.iter().any(|c| c == s)));
    assert_eq!(
        p.refusals.iter().any(|r| r.code == "coupled"),
        choice == "extract"
    );
}

#[hegel::test(test_cases = 200)]
fn clean_changes_are_left_alone(tc: TestCase) {
    // Described behavioral changes with code and tests, each on trunk or on
    // one earlier change, verified, untangled, already in the normal form.
    let n = tc.draw(gs::integers::<usize>().min_value(1).max_value(IDS.len()));
    let mut changes = vec![trunk()];
    let mut requirements = Vec::new();
    for (i, id) in IDS.iter().take(n).enumerate() {
        let earlier: Vec<&str> = std::iter::once("kkkkkkkk")
            .chain(IDS[..i].iter().copied())
            .collect();
        let parent = tc.draw(gs::sampled_from(earlier));
        if parent != "kkkkkkkk" {
            requirements.push(Requirement {
                lower: parent.into(),
                upper: (*id).into(),
                reasons: strings(&["uses it"]),
            });
        }
        changes.push(change(id, &[parent]));
    }
    let g = graph(changes);
    let mut f = facts(&g);
    f.triage = f
        .scope
        .iter()
        .map(|c| TriageFact {
            change: c.clone(),
            entangled: chance(&tc) * 0.5,
            debug_or_secrets: chance(&tc) * 0.5,
        })
        .collect();
    f.shape = Some(analysis(requirements, Vec::new()));
    for stage in [
        Stage::Hygiene,
        Stage::SpecialNodes,
        Stage::Decomposition,
        Stage::NormalForm,
        Stage::Polish,
    ] {
        let p = propose(stage, &g, &f, &session());
        assert!(p.is_empty() && p.is_safe(), "{stage}: {p:?}");
    }
}
