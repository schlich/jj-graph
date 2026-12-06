use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use serde::Serialize;

use jj_shape::apply::{Options, Outcome, Refusal, command_line, normalize, split_off};
use jj_shape::checks::{mutated_contracts, run_at};
use jj_shape::commute::{Commutation, How};
use jj_shape::graph::{Check, Id};
use jj_shape::jj::Jj;
use jj_shape::load::{Loaded, Scope, load, short};
use jj_shape::shapes::{Shape, classify, leaks};
use jj_shape::{dot, hoist, skeleton};

mod tui;

/// Plan, check, and normalize Jujutsu change graphs against the code's
/// dependency graph.
#[derive(Parser)]
#[command(name = "jj-shape", version)]
struct Cli {
    /// A directory inside the workspace to work in.
    #[arg(short = 'R', long, global = true)]
    repository: Option<PathBuf>,
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Args, Clone)]
struct ScopeArgs {
    /// The changes to work on.
    #[arg(short = 'r', long = "revisions", default_value = "trunk()..@")]
    revisions: String,
    /// More changes whose trees must not change, beyond working copies and
    /// changes with children outside the scope.
    #[arg(long)]
    anchor: Option<String>,
    /// Print JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Args, Clone)]
struct CommuteArgs {
    /// Where jj's text merge conflicts when two changes that touch one file
    /// move past each other, try mergiraf's structural merge: they commute
    /// if each keeps its edit item by item. Rewritten changes mergiraf
    /// merged keep their edits item by item, and anchors keep their trees.
    #[arg(long)]
    mergiraf: bool,
}

impl CommuteArgs {
    fn commutation(&self) -> Commutation {
        if self.mergiraf {
            Commutation::Mergiraf
        } else {
            Commutation::Jj
        }
    }
}

#[derive(Args, Clone)]
struct CheckArgs {
    #[command(flatten)]
    scope: ScopeArgs,
    #[command(flatten)]
    commute: CommuteArgs,
}

#[derive(Args, Clone)]
struct NormalizeArgs {
    #[command(flatten)]
    scope: ScopeArgs,
    #[command(flatten)]
    commute: CommuteArgs,
    /// First move the formatting- and comment-only edits of each change that
    /// also makes other edits into a new change before it (the guide's
    /// refactor precursor).
    #[arg(long)]
    cosmetic: bool,
    /// First move the contracts of each change that defines contracts and
    /// implementations into a new change before it (Pass 2).
    #[arg(long)]
    hoist: bool,
    /// Rewrite even where the normal form merges edits to one file that
    /// were never merged; the result is still checked before it lands.
    #[arg(long)]
    allow_new_combinations: bool,
    /// Let a working copy, or a change with children outside the scope,
    /// gain the changes that changes below it use without descending from
    /// them. Its files change: the gained changes' files appear.
    #[arg(long)]
    allow_tree_changes: bool,
}

#[derive(Args, Clone)]
struct AnalyzeArgs {
    /// The changes to analyze.
    #[arg(short = 'r', long = "revisions", default_value = "trunk()..@")]
    revisions: String,
    /// More changes whose trees must not change, beyond working copies and
    /// changes with children outside the scope.
    #[arg(long)]
    anchor: Option<String>,
    #[command(flatten)]
    commute: CommuteArgs,
    /// Plan the normal form even where it merges edits to one file that
    /// were never merged.
    #[arg(long)]
    allow_new_combinations: bool,
    /// Plan the normal form even where an anchor gains changes.
    #[arg(long)]
    allow_tree_changes: bool,
}

#[derive(Subcommand)]
enum Cmd {
    /// Report how far the changes are from their normal form. Exits 1 when
    /// they are not normal.
    Check(CheckArgs),
    /// Show the normal form and the rebases that reach it; change nothing.
    Plan(NormalizeArgs),
    /// Rewrite the changes into their normal form, as one operation.
    Normalize(NormalizeArgs),
    /// Print, as JSON, everything a normalizer needs: each change in scope
    /// with what it defines and uses, the requirements between them, the
    /// normal form and the rebases that reach it, or why there is none
    /// (`jj-shape.analysis/1`, which jj-graph's steppable normalizer
    /// reads). Change nothing.
    Analyze(AnalyzeArgs),
    /// Move one part of a change (`cosmetic` or `contracts`) into a new
    /// change before it, on a detached operation after `--at-op`, and print
    /// `{"op": ..., "precursor": ...}` as JSON (nulls when nothing of the
    /// change moves). Nothing is integrated.
    Split {
        /// The operation to split on.
        #[arg(long)]
        at_op: String,
        /// The change to split, by change ID.
        #[arg(long)]
        change: String,
        /// `cosmetic` (formatting- and comment-only edits) or `contracts`
        /// (new contracts).
        #[arg(long)]
        part: String,
    },
    /// Show what each change defines and references.
    Symbols(ScopeArgs),
    /// Show boundary shapes, merges that use their branches' private
    /// internals, and changes whose contracts moved; optionally run a check
    /// command in each affected change's tree.
    Shapes {
        #[command(flatten)]
        scope: ScopeArgs,
        /// Compare contracts with this revision instead of each change's
        /// previous version.
        #[arg(long)]
        against: Option<String>,
        /// Run the command in every change, not only the affected ones: the
        /// guide's atomicity, where every change builds and passes its tests.
        #[arg(long)]
        every: bool,
        /// The command to run, after `--`, in each sibling of a contract
        /// root and each descendant of a changed contract.
        #[arg(last = true)]
        run: Vec<String>,
    },
    /// Create a ghost graph from a Graphviz digraph and Gherkin features:
    /// an empty change per component, a change adding each feature file,
    /// and an empty change per scenario on its spec and the components its
    /// `@needs:<node>` tags name (the diagram's sinks when none).
    Skeleton {
        /// A digraph (.dot or .gv) and any number of feature files
        /// (.feature).
        #[arg(required = true)]
        files: Vec<PathBuf>,
        /// The revision the diagram's roots go on.
        #[arg(long, default_value = "trunk()")]
        onto: String,
        /// Show what would be created; change nothing.
        #[arg(long)]
        dry_run: bool,
        /// Print JSON.
        #[arg(long)]
        json: bool,
    },
    /// Browse and edit the change graph interactively, with each change's
    /// distance from the normal form beside it.
    Tui {
        /// The changes to show.
        #[arg(short = 'r', long = "revisions", default_value = tui::DEFAULT_REVSET)]
        revisions: String,
        /// The changes to check against their normal form.
        #[arg(long, default_value = "trunk()..@")]
        scope: String,
    },
    /// The diff editor jj runs while splitting a change.
    #[command(hide = true)]
    SplitEditor {
        part: String,
        left: PathBuf,
        right: PathBuf,
    },
}

/// What a command reads; `commutation` is how it decides which changes that
/// touch one file commute, which only the normal form needs.
fn scope(a: &ScopeArgs, commutation: Commutation) -> Scope {
    Scope {
        revset: a.revisions.clone(),
        anchors: a.anchor.clone(),
        allow_conflicts: false,
        commutation,
    }
}

fn title(l: &Loaded, id: &str) -> String {
    match l.commits.get(id) {
        Some(c) => c
            .description
            .lines()
            .next()
            .unwrap_or("(no description)")
            .to_owned(),
        None => "(base)".to_owned(),
    }
}

fn name(l: &Loaded, id: &str) -> String {
    if l.graph.parents.contains_key(id) {
        short(id).to_owned()
    } else {
        format!("{} (base)", &id[..id.len().min(8)])
    }
}

fn print_json(value: &impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn check(jj: &Jj, a: &CheckArgs) -> Result<ExitCode> {
    let op = {
        jj.snapshot()?;
        jj.head_op()?
    };
    let l = load(jj, &op, &scope(&a.scope, a.commute.commutation()))?;
    let report = l.graph.check();
    if a.scope.json {
        print_json(&report)?;
    } else {
        print_check(&l, &report);
    }
    Ok(if report.is_normal() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    })
}

fn print_check(l: &Loaded, r: &Check) {
    println!("{} changes in scope", l.graph.parents.len());
    for (_, line) in check_findings(l, r) {
        if !line.is_empty() {
            println!("{line}");
        }
    }
    if r.is_normal() {
        println!("✓ the graph is in normal form");
    }
}

/// Each finding of `check` as a line, with the change it concerns.
fn check_findings(l: &Loaded, r: &Check) -> Vec<(Id, String)> {
    let mut out = Vec::new();
    let a = l.graph.ancestry();
    if !r.cycle.is_empty() {
        let names: Vec<String> = r.cycle.iter().map(|v| name(l, v)).collect();
        let line = format!("✗ these changes require each other: {}", names.join(", "));
        // One line for the report; every change on the cycle is marked.
        for (i, v) in r.cycle.iter().enumerate() {
            out.push((v.clone(), if i == 0 { line.clone() } else { String::new() }));
        }
    }
    for (u, v) in &r.unsatisfied {
        let why: Vec<String> = l
            .graph
            .reasons(&a, u, v)
            .iter()
            .map(ToString::to_string)
            .collect();
        out.push((
            v.clone(),
            format!(
                "✗ {} {} from {} but does not descend from it",
                name(l, v),
                why.join("; "),
                name(l, u)
            ),
        ));
    }
    for (p, v) in &r.unneeded {
        out.push((
            v.clone(),
            format!(
                "✗ {} sits on {}, which it does not need",
                name(l, v),
                name(l, p)
            ),
        ));
    }
    for (p, v) in &r.redundant {
        out.push((
            v.clone(),
            format!(
                "✗ {} lists {} as a parent, but another parent already descends from it",
                name(l, v),
                name(l, p)
            ),
        ));
    }
    for v in &r.mixed {
        let c = &l.graph.info[v];
        let contracts: Vec<&str> = c.contracts.iter().map(String::as_str).collect();
        let impls: Vec<String> = c.impl_defs().into_iter().collect();
        out.push((
            v.clone(),
            format!(
                "! {} defines contracts ({}) and implementations ({}); `jj-shape normalize --hoist` splits it",
                name(l, v),
                contracts.join(", "),
                impls.join(", ")
            ),
        ));
    }
    out
}

#[derive(Serialize)]
struct PlanJson<'a> {
    precursors: &'a [(Id, Id)],
    hoisted: &'a [(Id, Id)],
    /// Each pair of changes that touch one file and commute, and how.
    commutes: Vec<(&'a Id, &'a Id, How)>,
    target: &'a BTreeMap<Id, BTreeSet<Id>>,
    commands: Vec<String>,
    merged: &'a BTreeSet<Id>,
    integrated: Option<&'a String>,
}

/// The commuting pairs the normal form no longer orders the way they were.
fn released(o: &Outcome) -> Vec<(&Id, &Id, How)> {
    let (before, after) = (o.start.graph.ancestry(), o.target.ancestry());
    o.commutations
        .iter()
        .filter(|((u, v), _)| before.contains(u, v) && !after.contains(u, v))
        .map(|((u, v), how)| (u, v, *how))
        .collect()
}

fn print_plan(o: &Outcome, applied: bool) {
    let l = &o.start;
    for (u, v, how) in released(o) {
        let files: Vec<String> = l.graph.info[u]
            .files
            .intersection(&l.graph.info[v].files)
            .cloned()
            .collect();
        println!(
            "commute {} and {} both touch {}, and their diffs commute ({})",
            short(u),
            short(v),
            files.join(", "),
            match how {
                How::Jj => "jj merges them",
                How::Mergiraf => "mergiraf merges them",
            }
        );
    }
    for (v, twin) in &o.precursors {
        println!(
            "split  {} ({}) gets its formatting edits in {}",
            short(v),
            title(l, v),
            short(twin)
        );
    }
    for (v, twin) in &o.hoisted {
        println!(
            "hoist  {} ({}) gets its contracts in {}",
            short(v),
            title(l, v),
            short(twin)
        );
    }
    let a = o.target.ancestry();
    let mut moved = 0;
    for step in &o.steps {
        moved += 1;
        let v = &step.change;
        println!("move   {} {}", short(v), title(l, v));
        let was: Vec<String> = l.graph.parents[v].iter().map(|p| name(l, p)).collect();
        println!("         was on {}", was.join(", "));
        for p in &step.onto {
            let why: Vec<String> = o
                .target
                .reasons(&a, p, v)
                .iter()
                .map(ToString::to_string)
                .collect();
            println!(
                "         onto {} ({})",
                name(l, p),
                if why.is_empty() {
                    "required".into()
                } else {
                    why.join("; ")
                }
            );
        }
    }
    if moved == 0 && o.hoisted.is_empty() && o.precursors.is_empty() {
        println!("✓ already in normal form; nothing to do");
        return;
    }
    if !applied {
        println!();
        for step in &o.steps {
            println!("  {}", command_line(&o.start.graph, step));
        }
    }
}

fn run_normalize(jj: &Jj, a: &NormalizeArgs, apply: bool) -> Result<ExitCode> {
    let opts = Options {
        scope: scope(&a.scope, a.commute.commutation()),
        cosmetic: a.cosmetic,
        hoist: a.hoist,
        editor: std::env::current_exe().context("finding jj-shape's own path")?,
        allow_new_combinations: a.allow_new_combinations,
        allow_tree_changes: a.allow_tree_changes,
        apply,
    };
    let o = normalize(jj, &opts)?;
    if a.scope.json {
        print_json(&PlanJson {
            precursors: &o.precursors,
            hoisted: &o.hoisted,
            commutes: o
                .commutations
                .iter()
                .map(|((u, v), how)| (u, v, *how))
                .collect(),
            target: &o.target.parents,
            commands: o
                .steps
                .iter()
                .map(|s| command_line(&o.start.graph, s))
                .collect(),
            merged: &o.merged,
            integrated: o.integrated.as_ref(),
        })?;
    } else {
        print_plan(&o, apply);
        for v in &o.merged {
            println!(
                "merged {} with mergiraf; its edit is the same item by item",
                short(v)
            );
        }
        if let Some(op) = &o.integrated {
            println!("✓ applied as operation {}", &op[..12.min(op.len())]);
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// The format `analyze` writes; jjr's reader (`jjr::shape`) checks it.
const ANALYSIS_FORMAT: &str = "jj-shape.analysis/1";

#[derive(Serialize)]
struct AnalysisChange {
    change: Id,
    commit: String,
    title: String,
    parents: Vec<Id>,
    anchor: Option<String>,
    files: Vec<String>,
    defines: Vec<String>,
    contracts: Vec<String>,
    references: Vec<String>,
    cosmetic: bool,
    hoistable: bool,
}

#[derive(Serialize)]
struct AnalysisRequirement {
    lower: Id,
    upper: Id,
    reasons: Vec<String>,
}

#[derive(Serialize)]
struct AnalysisStep {
    change: Id,
    onto: Vec<Id>,
}

#[derive(Serialize)]
struct AnalysisJson<'a> {
    format: &'static str,
    op: &'a str,
    scope: &'a str,
    changes: Vec<AnalysisChange>,
    bases: Vec<&'a Id>,
    requirements: Vec<AnalysisRequirement>,
    target: Option<&'a BTreeMap<Id, BTreeSet<Id>>>,
    steps: Vec<AnalysisStep>,
    commands: Vec<String>,
    refusal: Option<&'a Refusal>,
}

fn analysis_changes(l: &Loaded) -> Vec<AnalysisChange> {
    let list = |s: &BTreeSet<String>| s.iter().cloned().collect::<Vec<_>>();
    l.graph
        .parents
        .iter()
        .map(|(v, parents)| {
            let info = &l.graph.info[v];
            AnalysisChange {
                change: v.clone(),
                commit: l.commit_id(v).to_owned(),
                title: title(l, v),
                parents: parents.iter().cloned().collect(),
                anchor: l.anchors.get(v).cloned(),
                files: list(&info.files),
                defines: list(&info.defs),
                contracts: list(&info.contracts),
                references: list(&info.refs),
                cosmetic: l
                    .symbols
                    .get(v)
                    .is_some_and(|s| s.has_separable_cosmetics()),
                hoistable: info.hoistable(),
            }
        })
        .collect()
}

fn analysis_requirements(l: &Loaded) -> Vec<AnalysisRequirement> {
    let a = l.graph.ancestry();
    l.graph
        .requirements_with(&a)
        .into_iter()
        .map(|(u, v)| AnalysisRequirement {
            reasons: l
                .graph
                .reasons(&a, &u, &v)
                .iter()
                .map(ToString::to_string)
                .collect(),
            lower: u,
            upper: v,
        })
        .collect()
}

fn analyze(jj: &Jj, a: &AnalyzeArgs) -> Result<ExitCode> {
    let opts = Options {
        scope: Scope {
            revset: a.revisions.clone(),
            anchors: a.anchor.clone(),
            allow_conflicts: false,
            commutation: a.commute.commutation(),
        },
        cosmetic: false,
        hoist: false,
        editor: std::env::current_exe().context("finding jj-shape's own path")?,
        allow_new_combinations: a.allow_new_combinations,
        allow_tree_changes: a.allow_tree_changes,
        apply: false,
    };
    match normalize(jj, &opts) {
        Ok(o) => print_json(&AnalysisJson {
            format: ANALYSIS_FORMAT,
            op: &o.start.op,
            scope: &a.revisions,
            changes: analysis_changes(&o.start),
            bases: o.start.graph.bases.iter().collect(),
            requirements: analysis_requirements(&o.start),
            target: Some(&o.target.parents),
            steps: o
                .steps
                .iter()
                .map(|s| AnalysisStep {
                    change: s.change.clone(),
                    onto: s.onto.iter().cloned().collect(),
                })
                .collect(),
            commands: o
                .steps
                .iter()
                .map(|s| command_line(&o.start.graph, s))
                .collect(),
            refusal: None,
        })?,
        Err(err) => {
            // A refusal is an answer, not a failure: report the graph it
            // was read from, and why it has no normal form to apply.
            let Some(refusal) = err.downcast_ref::<Refusal>() else {
                return Err(err);
            };
            let op = jj.head_op()?;
            let l = load(jj, &op, &opts.scope)?;
            print_json(&AnalysisJson {
                format: ANALYSIS_FORMAT,
                op: &l.op,
                scope: &a.revisions,
                changes: analysis_changes(&l),
                bases: l.graph.bases.iter().collect(),
                requirements: analysis_requirements(&l),
                target: None,
                steps: Vec::new(),
                commands: Vec::new(),
                refusal: Some(refusal),
            })?;
        }
    }
    Ok(ExitCode::SUCCESS)
}

#[derive(Serialize)]
struct SplitJson {
    op: Option<String>,
    precursor: Option<Id>,
}

fn split(jj: &Jj, at_op: &str, change_id: &str, part: &str) -> Result<ExitCode> {
    let part = match part {
        "cosmetic" => hoist::Split::Cosmetic,
        "contracts" => hoist::Split::Contracts,
        other => anyhow::bail!("a split moves `cosmetic` or `contracts`, not {other:?}"),
    };
    let scope = Scope {
        revset: jj_shape::jj::change(change_id),
        anchors: None,
        allow_conflicts: false,
        commutation: Commutation::Off,
    };
    let before = load(jj, at_op, &scope)?;
    let Some(v) = before.graph.parents.keys().next().cloned() else {
        anyhow::bail!("{change_id} is not a change at operation {at_op}");
    };
    let opts = Options {
        scope,
        cosmetic: false,
        hoist: false,
        editor: std::env::current_exe().context("finding jj-shape's own path")?,
        allow_new_combinations: false,
        allow_tree_changes: false,
        apply: false,
    };
    let mut op = at_op.to_owned();
    let precursor = split_off(jj, &mut op, &before, &opts, &v, part)?;
    print_json(&SplitJson {
        op: precursor.as_ref().map(|_| op.clone()),
        precursor,
    })?;
    Ok(ExitCode::SUCCESS)
}

#[derive(Serialize)]
struct SymbolsJson<'a> {
    change: &'a Id,
    description: String,
    #[serde(flatten)]
    symbols: &'a jj_shape::extract::Symbols,
}

fn symbols(jj: &Jj, a: &ScopeArgs) -> Result<ExitCode> {
    let op = {
        jj.snapshot()?;
        jj.head_op()?
    };
    let l = load(jj, &op, &scope(a, Commutation::Off))?;
    if a.json {
        let rows: Vec<SymbolsJson> = l
            .symbols
            .iter()
            .map(|(v, s)| SymbolsJson {
                change: v,
                description: title(&l, v),
                symbols: s,
            })
            .collect();
        return print_json(&rows).map(|_| ExitCode::SUCCESS);
    }
    let join = |s: &BTreeSet<String>| s.iter().cloned().collect::<Vec<_>>().join(", ");
    for (v, s) in &l.symbols {
        println!("{} {}", short(v), title(&l, v));
        if !s.contracts.is_empty() {
            println!("  contracts  {}", join(&s.contracts));
        }
        let impls: BTreeSet<String> = s.defs.difference(&s.contracts).cloned().collect();
        if !impls.is_empty() {
            println!("  defines    {}", join(&impls));
        }
        if !s.refs.is_empty() {
            println!("  references {}", join(&s.refs));
        }
        println!("  files      {}", join(&s.files));
    }
    Ok(ExitCode::SUCCESS)
}

#[derive(Serialize)]
struct ShapesJson {
    shapes: BTreeMap<Id, BTreeSet<Shape>>,
    leaks: Vec<jj_shape::shapes::Leak>,
    mutated: BTreeSet<Id>,
    runs: Vec<jj_shape::checks::Run>,
}

fn shapes(
    jj: &Jj,
    a: &ScopeArgs,
    against: Option<&str>,
    every: bool,
    run: &[String],
) -> Result<ExitCode> {
    let op = {
        jj.snapshot()?;
        jj.head_op()?
    };
    let l = load(jj, &op, &scope(a, Commutation::Off))?;
    let shapes = classify(&l.graph, &l.symbols);
    let private: BTreeMap<Id, BTreeSet<String>> = l
        .symbols
        .iter()
        .map(|(v, s)| (v.clone(), s.private.clone()))
        .collect();
    let leaks = leaks(&l.graph, &private);
    let mutated = mutated_contracts(jj, &l, against)?;
    let anc = l.graph.ancestry();
    let mut targets: BTreeSet<Id> = shapes
        .iter()
        .filter(|(_, s)| s.contains(&Shape::Sibling))
        .map(|(v, _)| v.clone())
        .collect();
    for m in &mutated {
        targets.extend(
            l.graph
                .parents
                .keys()
                .filter(|w| anc.contains(m, w))
                .cloned(),
        );
    }
    if every {
        targets.extend(l.graph.parents.keys().cloned());
    }
    let runs = if run.is_empty() {
        Vec::new()
    } else {
        run_at(jj, &l, &targets, run)?
    };
    let failed = !leaks.is_empty() || runs.iter().any(|r| !r.passed);
    if a.json {
        print_json(&ShapesJson {
            shapes,
            leaks,
            mutated,
            runs,
        })?;
    } else {
        for (v, s) in &shapes {
            if !s.is_empty() {
                let names: Vec<&str> = s
                    .iter()
                    .map(|x| match x {
                        Shape::ContractRoot => "contract root",
                        Shape::Sibling => "sibling realization",
                        Shape::Merge => "merge",
                    })
                    .collect();
                println!("{} {} — {}", short(v), title(&l, v), names.join(", "));
            }
        }
        for leak in &leaks {
            let syms: Vec<&String> = leak.symbols.iter().collect();
            println!(
                "✗ merge {} uses private internals of {}: {}",
                short(&leak.merge),
                short(&leak.from),
                syms.iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        for m in &mutated {
            println!(
                "! {} changed its contracts since its previous version",
                short(m)
            );
        }
        for r in &runs {
            println!(
                "{} {} {}",
                if r.passed { "✓" } else { "✗" },
                short(&r.change),
                title(&l, &r.change)
            );
            if !r.passed {
                for line in r
                    .output
                    .lines()
                    .rev()
                    .take(20)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                {
                    println!("    {line}");
                }
            }
        }
    }
    Ok(if failed {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    })
}

#[derive(Serialize)]
struct SkeletonJson {
    node: String,
    change: String,
    created: bool,
    updated: bool,
}

fn skeleton(jj: &Jj, files: &[PathBuf], onto: &str, dry_run: bool, json: bool) -> Result<ExitCode> {
    let root = std::fs::canonicalize(jj.root())?;
    let mut diagram: Option<dot::Diagram> = None;
    let mut features = Vec::new();
    for file in files {
        let text =
            std::fs::read_to_string(file).with_context(|| format!("reading {}", file.display()))?;
        match file.extension().and_then(|e| e.to_str()) {
            Some("feature") => {
                let full = std::fs::canonicalize(file)?;
                let rel = full
                    .strip_prefix(&root)
                    .with_context(|| format!("{} is not in this workspace", file.display()))?;
                features.push(jj_shape::gherkin::read_feature(
                    &rel.to_string_lossy(),
                    &text,
                )?);
            }
            Some("dot" | "gv") => {
                if diagram.is_some() {
                    anyhow::bail!("give one diagram; {} is a second", file.display());
                }
                diagram =
                    Some(dot::parse(&text).with_context(|| format!("reading {}", file.display()))?);
            }
            _ => anyhow::bail!(
                "{} is neither a Graphviz diagram (.dot, .gv) nor a Gherkin feature (.feature)",
                file.display()
            ),
        }
    }
    let plan = skeleton::plan(&diagram.unwrap_or_default(), &features)?;
    let made = skeleton::materialize(jj, &plan, onto, !dry_run)?;
    if json {
        let rows: Vec<SkeletonJson> = made
            .into_iter()
            .map(|m| SkeletonJson {
                node: m.node,
                change: m.change,
                created: m.created,
                updated: m.updated,
            })
            .collect();
        return print_json(&rows).map(|_| ExitCode::SUCCESS);
    }
    for (a, b) in &plan.dropped {
        println!("! dropped {a} --> {b}: another path already makes {b} build on {a}");
    }
    for m in &made {
        let verb = match (m.created, m.updated, dry_run) {
            (true, _, true) => "would create",
            (true, _, false) => "created",
            (false, true, true) => "would update",
            (false, true, false) => "updated",
            (false, false, _) => "reused",
        };
        let first = plan.description[&m.node]
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned();
        println!("{verb:>12} {} {first}", short(&m.change));
    }
    Ok(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let result = (|| -> Result<ExitCode> {
        if let Cmd::SplitEditor { part, left, right } = &cli.command {
            let path = std::env::var_os(jj_shape::apply::PLAN_VARIABLE).with_context(|| {
                format!(
                    "jj-shape runs as jj's diff editor only while it splits a change, which sets {}",
                    jj_shape::apply::PLAN_VARIABLE
                )
            })?;
            let plan: hoist::Plan = serde_json::from_reader(std::fs::File::open(&path)?)
                .with_context(|| format!("reading the plan of the {part} split"))?;
            hoist::apply_plan(&plan, left, right)?;
            return Ok(ExitCode::SUCCESS);
        }
        let dir = match &cli.repository {
            Some(d) => d.clone(),
            None => std::env::current_dir()?,
        };
        let jj = Jj::discover(&dir)?;
        match &cli.command {
            Cmd::Check(a) => check(&jj, a),
            Cmd::Plan(a) => run_normalize(&jj, a, false),
            Cmd::Normalize(a) => run_normalize(&jj, a, true),
            Cmd::Analyze(a) => analyze(&jj, a),
            Cmd::Split {
                at_op,
                change,
                part,
            } => split(&jj, at_op, change, part),
            Cmd::Symbols(a) => symbols(&jj, a),
            Cmd::Shapes {
                scope,
                against,
                every,
                run,
            } => shapes(&jj, scope, against.as_deref(), *every, run),
            Cmd::Skeleton {
                files,
                onto,
                dry_run,
                json,
            } => skeleton(&jj, files, onto, *dry_run, *json),
            Cmd::Tui { revisions, scope } => tui::run(&jj, revisions, scope),
            Cmd::SplitEditor { .. } => unreachable!(),
        }
    })();
    match result {
        Ok(code) => code,
        Err(e) => {
            eprintln!("jj-shape: {e:#}");
            ExitCode::from(2)
        }
    }
}
