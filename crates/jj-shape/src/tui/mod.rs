//! Terminal input, repository commands, and background graph analysis.

mod log;
mod state;
mod view;

use std::collections::BTreeMap;
use std::process::ExitCode;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use anyhow::{Context, Result};
use jj_shape::commute::Commutation;
use jj_shape::jj::Jj;
use jj_shape::load::{Scope, load};
use ratatui::crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};

use self::log::Repo;
use self::state::{App, CheckState, Effect, Key};

pub const DEFAULT_REVSET: &str = "trunk() | @ | (trunk()..visible_heads())";

fn key(event: KeyEvent) -> Option<Key> {
    if event.kind == KeyEventKind::Release {
        return None;
    }
    if event.modifiers == KeyModifiers::CONTROL {
        return match event.code {
            KeyCode::Char('u') => Some(Key::ClearLine),
            KeyCode::Char(c @ ('b' | 'd')) => Some(Key::Ctrl(c)),
            _ => None,
        };
    }
    if event
        .modifiers
        .intersects(KeyModifiers::ALT | KeyModifiers::CONTROL | KeyModifiers::SUPER)
    {
        return None;
    }
    Some(match event.code {
        KeyCode::Char(c) => Key::Char(c),
        KeyCode::Enter => Key::Enter,
        KeyCode::Esc => Key::Esc,
        KeyCode::Backspace => Key::Backspace,
        KeyCode::Up => Key::Up,
        KeyCode::Down => Key::Down,
        _ => return None,
    })
}

fn check(jj: &Jj, revset: String, op: &str) -> Result<CheckState> {
    let loaded = load(
        jj,
        op,
        &Scope {
            revset,
            anchors: None,
            allow_conflicts: false,
            commutation: Commutation::Jj,
        },
    )?;
    let check = loaded.graph.check();
    let mut report = Vec::new();
    let mut by_change = BTreeMap::<String, Vec<String>>::new();
    for (id, finding) in super::check_findings(&loaded, &check) {
        if !finding.is_empty() {
            report.push(finding.clone());
        }
        by_change.entry(id).or_default().push(finding);
    }
    Ok(CheckState::Done {
        normal: check.is_normal(),
        report,
        by_change,
    })
}

type Analysis = (String, JoinHandle<Result<CheckState>>);

fn run_terminal(
    terminal: &mut ratatui::DefaultTerminal,
    jj: &Jj,
    repo: &Repo,
    mut app: App,
    scope: &str,
) -> Result<()> {
    let mut operation = jj.head_op()?;
    let mut analysis: Option<Analysis> = None;
    loop {
        if analysis
            .as_ref()
            .is_some_and(|(_, worker)| worker.is_finished())
        {
            let (checked, worker) = analysis.take().unwrap();
            if checked == operation {
                app.check = match worker.join() {
                    Ok(Ok(check)) => check,
                    Ok(Err(error)) => CheckState::Failed(format!("{error:#}")),
                    Err(_) => CheckState::Failed("graph analysis stopped unexpectedly".into()),
                };
            }
        }
        if analysis.is_none() && matches!(app.check, CheckState::Running) {
            let jj = jj.clone();
            let revset = scope.to_owned();
            let op = operation.clone();
            let worker = thread::Builder::new().spawn(move || check(&jj, revset, &op))?;
            analysis = Some((operation.clone(), worker));
        }

        terminal.draw(|frame| view::draw(frame, &app, &repo.root.to_string_lossy(), scope))?;
        if !event::poll(Duration::from_millis(150))? {
            continue;
        }
        let Event::Key(event) = event::read()? else {
            continue;
        };
        let Some(key) = key(event) else { continue };
        let previous_revset = app.revset.clone();
        let result = match app.handle(key) {
            Effect::Quit => return Ok(()),
            Effect::None => continue,
            Effect::Show(commit) => {
                app.detail = repo
                    .show(&commit)
                    .unwrap_or_else(|error| format!("{error:#}"));
                continue;
            }
            Effect::Reload => Ok(String::new()),
            Effect::Jj(args) => repo.run(&args),
            Effect::Command(args) => {
                app.detail = match repo.run(&args) {
                    Ok(output) if output.trim().is_empty() => "Command completed.".into(),
                    Ok(output) => output,
                    Err(error) => format!("{error:#}"),
                };
                Ok(String::new())
            }
            Effect::Normalize => repo.normalize(scope),
        };
        match repo.log(&app.revset) {
            Ok(rows) => app.set_rows(rows),
            Err(error) => {
                app.revset = previous_revset;
                app.message = Some(format!("{error:#}"));
            }
        }
        match result {
            Ok(output) if !output.trim().is_empty() => app.message = Some(output.trim().into()),
            Err(error) => app.message = Some(format!("{error:#}")),
            _ => {}
        }
        let current = jj.head_op()?;
        if operation != current {
            operation = current;
            app.check = CheckState::Running;
        }
    }
}

pub fn run(jj: &Jj, revisions: &str, scope: &str) -> Result<ExitCode> {
    let repo = Repo::new(jj.root());
    let mut app = App::new(revisions);
    app.set_rows(repo.log(revisions)?);
    let mut terminal = ratatui::try_init().context("opening the terminal UI")?;
    let result = run_terminal(&mut terminal, jj, &repo, app, scope);
    ratatui::try_restore().context("restoring the terminal")?;
    result.map(|()| ExitCode::SUCCESS)
}
