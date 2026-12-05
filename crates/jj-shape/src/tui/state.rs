//! The TUI's modes and keys, with no terminal and no jj: each key moves the
//! state on and returns at most one effect for the caller to carry out.
//!
//! The keymap follows the user's rule for every tool: the current mode is
//! always named on the hint line, the hint line lists the keys that work in
//! it, the base mode is NORMAL, and Esc, or the key that entered a mode,
//! returns to it.

use std::collections::BTreeMap;

use super::log::{Entry, Row};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum Mode {
    #[default]
    Normal,
    Detail,
    Filter,
    Describe,
    Bookmark,
    Rebase,
    Squash,
    Check,
    Confirm,
    Command,
}

#[cfg(test)]
pub const MODES: [Mode; 10] = [
    Mode::Normal,
    Mode::Detail,
    Mode::Filter,
    Mode::Describe,
    Mode::Bookmark,
    Mode::Rebase,
    Mode::Squash,
    Mode::Check,
    Mode::Confirm,
    Mode::Command,
];

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Mode::Normal => "NORMAL",
            Mode::Detail => "DETAIL",
            Mode::Filter => "FILTER",
            Mode::Describe => "DESCRIBE",
            Mode::Bookmark => "BOOKMARK",
            Mode::Rebase => "REBASE",
            Mode::Squash => "SQUASH",
            Mode::Check => "CHECK",
            Mode::Confirm => "CONFIRM",
            Mode::Command => "COMMAND",
        }
    }

    /// The keys that work in this mode, most used first, as the hint line
    /// shows them.
    pub fn hints(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Mode::Normal => &[
                ("j/k/↓/↑", "move"),
                ("⏎", "show"),
                ("/", "filter"),
                ("ctrl-d", "describe"),
                ("n", "new"),
                ("e", "edit"),
                ("r", "rebase"),
                ("s", "squash"),
                ("ctrl-b", "bookmark"),
                ("a", "abandon"),
                ("c", "check"),
                ("N", "normalize"),
                ("u", "undo"),
                ("R", "refresh"),
                (":", "command"),
                ("q", "quit"),
            ],
            Mode::Detail => &[("j/k/↓/↑", "scroll"), ("⏎/esc", "back")],
            Mode::Filter => &[
                ("⏎", "apply"),
                ("⌫", "delete"),
                ("ctrl-u", "clear"),
                ("esc", "cancel"),
            ],
            Mode::Describe => &[
                ("⏎", "save"),
                ("⌫", "delete"),
                ("ctrl-u", "clear"),
                ("ctrl-d/esc", "cancel"),
            ],
            Mode::Bookmark => &[
                ("⏎", "set"),
                ("⌫", "delete"),
                ("ctrl-u", "clear"),
                ("ctrl-b/esc", "cancel"),
            ],
            Mode::Rebase => &[
                ("j/k/↓/↑", "target"),
                ("⏎", "move change"),
                ("S", "move with descendants"),
                ("r/esc", "cancel"),
            ],
            Mode::Squash => &[
                ("j/k/↓/↑", "target"),
                ("⏎", "squash into"),
                ("s/esc", "cancel"),
            ],
            Mode::Check => &[("j/k/↓/↑", "scroll"), ("N", "normalize"), ("c/esc", "back")],
            Mode::Confirm => &[("y", "yes"), ("n/esc", "no")],
            Mode::Command => &[
                ("⏎", "run"),
                ("⌫", "delete"),
                ("ctrl-u", "clear"),
                ("esc", "cancel"),
            ],
        }
    }

    /// Whether printable keys are typed into the input line.
    #[cfg(test)]
    pub fn takes_text(self) -> bool {
        matches!(self, Mode::Filter | Mode::Describe | Mode::Bookmark)
    }
}

/// A key, as the TUI reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Char(char),
    Ctrl(char),
    Enter,
    Esc,
    Backspace,
    Up,
    Down,
    /// Ctrl-U: clear the input line.
    ClearLine,
}

/// What the caller does after a key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    None,
    Quit,
    /// Run jj with these arguments, then reload.
    Jj(Vec<String>),
    Command(Vec<String>),
    /// Load this commit's description and diff into the detail panel.
    Show(String),
    /// Read the log again (the revset changed).
    Reload,
    /// Normalize the check's scope with jj-shape, then reload.
    Normalize,
}

/// What CONFIRM asks about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Confirm {
    Abandon(Entry),
    Normalize,
}

/// The normal-form check of the scope, which runs in the background.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum CheckState {
    #[default]
    Running,
    Done {
        normal: bool,
        /// One line per finding, for the CHECK panel.
        report: Vec<String>,
        /// Findings by the change they concern, for the log.
        by_change: BTreeMap<String, Vec<String>>,
    },
    Failed(String),
}

#[derive(Clone, Debug, Default)]
pub struct App {
    pub mode: Mode,
    pub rows: Vec<Row>,
    /// The row the cursor is on; always a change's row when there is one.
    pub cursor: usize,
    pub revset: String,
    /// The text being typed in FILTER, DESCRIBE, and BOOKMARK.
    pub input: String,
    /// The change being rebased or squashed.
    pub source: Option<Entry>,
    pub confirm: Option<Confirm>,
    /// The first line shown of the DETAIL or CHECK panel.
    pub scroll: usize,
    /// The DETAIL panel's text.
    pub detail: String,
    pub check: CheckState,
    /// The result of the last command, until the next key.
    pub message: Option<String>,
}

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

impl App {
    pub fn new(revset: &str) -> App {
        App {
            revset: revset.to_owned(),
            ..App::default()
        }
    }

    pub fn selected(&self) -> Option<&Entry> {
        self.rows.get(self.cursor).and_then(|r| r.entry.as_ref())
    }

    /// Replace the log, keeping the cursor on the same change when it is
    /// still shown, otherwise on the working copy, otherwise on the first
    /// change.
    pub fn set_rows(&mut self, rows: Vec<Row>) {
        let keep = self.selected().map(|e| e.change_id.clone());
        self.rows = rows;
        let find = |pred: &dyn Fn(&Entry) -> bool| {
            self.rows
                .iter()
                .position(|r| r.entry.as_ref().is_some_and(pred))
        };
        self.cursor = keep
            .and_then(|id| find(&|e| e.change_id == id))
            .or_else(|| find(&|e| e.current))
            .or_else(|| find(&|_| true))
            .unwrap_or(0);
    }

    /// Move the cursor to the `n`th change up or down, stopping at the ends.
    fn step(&mut self, down: bool) {
        let mut at = self.cursor;
        loop {
            let next = if down {
                at.checked_add(1).filter(|&i| i < self.rows.len())
            } else {
                at.checked_sub(1)
            };
            match next {
                Some(i) => {
                    at = i;
                    if self.rows[i].entry.is_some() {
                        self.cursor = i;
                        return;
                    }
                }
                None => return,
            }
        }
    }

    fn back(&mut self) -> Effect {
        self.mode = Mode::Normal;
        self.input.clear();
        self.confirm = None;
        if let Some(source) = self.source.take() {
            // Back on the change that was being moved.
            if let Some(i) = self
                .rows
                .iter()
                .position(|r| r.entry.as_ref() == Some(&source))
            {
                self.cursor = i;
            }
        }
        Effect::None
    }

    fn enter(&mut self, mode: Mode) -> Effect {
        self.mode = mode;
        self.scroll = 0;
        Effect::None
    }

    pub fn handle(&mut self, key: Key) -> Effect {
        self.message = None;
        if key == Key::Esc
            || matches!(
                (self.mode, key),
                (Mode::Describe, Key::Ctrl('d')) | (Mode::Bookmark, Key::Ctrl('b'))
            )
        {
            return self.back();
        }
        match self.mode {
            Mode::Normal => self.normal(key),
            Mode::Detail => match key {
                Key::Enter => self.back(),
                Key::Char('j') | Key::Down => {
                    self.scroll += 1;
                    Effect::None
                }
                Key::Char('k') | Key::Up => {
                    self.scroll = self.scroll.saturating_sub(1);
                    Effect::None
                }
                _ => Effect::None,
            },
            Mode::Check => match key {
                Key::Char('c') => self.back(),
                Key::Char('N') => {
                    self.confirm = Some(Confirm::Normalize);
                    self.enter(Mode::Confirm)
                }
                Key::Char('j') | Key::Down => {
                    self.scroll += 1;
                    Effect::None
                }
                Key::Char('k') | Key::Up => {
                    self.scroll = self.scroll.saturating_sub(1);
                    Effect::None
                }
                _ => Effect::None,
            },
            Mode::Filter | Mode::Describe | Mode::Bookmark | Mode::Command => self.typing(key),
            Mode::Rebase | Mode::Squash => self.targeting(key),
            Mode::Confirm => match key {
                Key::Char('y') => {
                    let confirm = self.confirm.take();
                    self.back();
                    match confirm {
                        Some(Confirm::Abandon(e)) => Effect::Jj(args(&["abandon", &e.commit_id])),
                        Some(Confirm::Normalize) => Effect::Normalize,
                        None => Effect::None,
                    }
                }
                Key::Char('n') => self.back(),
                _ => Effect::None,
            },
        }
    }

    fn normal(&mut self, key: Key) -> Effect {
        match key {
            Key::Char('j') | Key::Down => {
                self.step(true);
                return Effect::None;
            }
            Key::Char('k') | Key::Up => {
                self.step(false);
                return Effect::None;
            }
            Key::Char('q') => return Effect::Quit,
            Key::Char('R') => return Effect::Reload,
            Key::Char(':') => return self.enter(Mode::Command),
            Key::Char('/') => {
                self.input = self.revset.clone();
                return self.enter(Mode::Filter);
            }
            Key::Char('c') => return self.enter(Mode::Check),
            Key::Char('N') => {
                self.confirm = Some(Confirm::Normalize);
                return self.enter(Mode::Confirm);
            }
            Key::Char('u') => return Effect::Jj(args(&["undo"])),
            _ => {}
        }
        let needs_change = matches!(
            key,
            Key::Enter | Key::Char('n' | 'e' | 'r' | 's' | 'a') | Key::Ctrl('d' | 'b')
        );
        let Some(e) = self.selected().cloned() else {
            if needs_change {
                self.message = Some("no change is selected".into());
            }
            return Effect::None;
        };
        match key {
            Key::Enter => {
                self.detail.clear();
                self.enter(Mode::Detail);
                Effect::Show(e.commit_id)
            }
            Key::Ctrl('d') => {
                self.input = e.description.lines().next().unwrap_or_default().to_owned();
                self.enter(Mode::Describe)
            }
            Key::Ctrl('b') => {
                self.input = e.bookmarks.first().cloned().unwrap_or_default();
                self.enter(Mode::Bookmark)
            }
            Key::Char('n') => Effect::Jj(args(&["new", &e.commit_id])),
            Key::Char('e') => Effect::Jj(args(&["edit", &e.commit_id])),
            Key::Char('r') => {
                self.source = Some(e);
                self.enter(Mode::Rebase)
            }
            Key::Char('s') => {
                self.source = Some(e);
                self.enter(Mode::Squash)
            }
            Key::Char('a') => {
                self.confirm = Some(Confirm::Abandon(e));
                self.enter(Mode::Confirm)
            }
            _ => Effect::None,
        }
    }

    fn typing(&mut self, key: Key) -> Effect {
        match key {
            Key::Char(c) => self.input.push(c),
            Key::Backspace => {
                self.input.pop();
            }
            Key::ClearLine => self.input.clear(),
            Key::Enter => return self.submit(),
            _ => {}
        }
        Effect::None
    }

    fn submit(&mut self) -> Effect {
        let input = std::mem::take(&mut self.input);
        let mode = self.mode;
        let selected = self.selected().cloned();
        self.back();
        match (mode, selected) {
            (Mode::Filter, _) => {
                self.revset = if input.trim().is_empty() {
                    super::DEFAULT_REVSET.to_owned()
                } else {
                    input.trim().to_owned()
                };
                Effect::Reload
            }
            (Mode::Command, _) => match shlex::split(&input) {
                Some(args) if !args.is_empty() => {
                    self.enter(Mode::Detail);
                    Effect::Command(args)
                }
                Some(_) => Effect::None,
                None => {
                    self.input = input;
                    self.message = Some("unclosed quote or escape in command".into());
                    self.enter(Mode::Command)
                }
            },
            (Mode::Describe, Some(e)) => {
                let body = e.body().trim_end();
                let message = if body.is_empty() {
                    input
                } else {
                    format!("{input}\n{body}")
                };
                Effect::Jj(args(&["describe", "-r", &e.commit_id, "-m", &message]))
            }
            (Mode::Bookmark, Some(e)) => {
                let name = input.trim();
                if name.is_empty() {
                    self.message = Some("a bookmark needs a name".into());
                    return Effect::None;
                }
                Effect::Jj(args(&[
                    "bookmark",
                    "set",
                    "-r",
                    &e.commit_id,
                    "--allow-backwards",
                    "--",
                    name,
                ]))
            }
            _ => Effect::None,
        }
    }

    fn targeting(&mut self, key: Key) -> Effect {
        let rebase = self.mode == Mode::Rebase;
        match key {
            Key::Char('j') | Key::Down => self.step(true),
            Key::Char('k') | Key::Up => self.step(false),
            Key::Char('r') if rebase => return self.back(),
            Key::Char('s') if !rebase => return self.back(),
            Key::Enter | Key::Char('S') => {
                if key == Key::Char('S') && !rebase {
                    return Effect::None;
                }
                let (Some(source), Some(target)) = (self.source.clone(), self.selected().cloned())
                else {
                    return self.back();
                };
                self.source = None;
                self.back();
                if source.change_id == target.change_id {
                    self.message = Some("pick a change other than the one being moved".into());
                    return Effect::None;
                }
                return Effect::Jj(if rebase {
                    let how = if key == Key::Enter { "-r" } else { "-s" };
                    args(&[
                        "rebase",
                        how,
                        &source.commit_id,
                        "--onto",
                        &target.commit_id,
                    ])
                } else {
                    let message: Vec<&str> = [target.description.trim(), source.description.trim()]
                        .into_iter()
                        .filter(|d| !d.is_empty())
                        .collect();
                    args(&[
                        "squash",
                        "--from",
                        &source.commit_id,
                        "--into",
                        &target.commit_id,
                        "-m",
                        &message.join("\n\n"),
                    ])
                });
            }
            _ => {}
        }
        Effect::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hegel::TestCase;
    use hegel::generators as gs;

    fn entry(i: usize) -> Entry {
        Entry {
            change_id: format!("change{i}"),
            commit_id: format!("commit{i}"),
            description: if i.is_multiple_of(2) {
                format!("change {i}\n\nbody {i}\n")
            } else {
                String::new()
            },
            current: i == 0,
            ..Entry::default()
        }
    }

    #[hegel::composite]
    fn apps(tc: &TestCase) -> App {
        let kinds = tc.draw(gs::vecs(gs::booleans()).max_size(8));
        let rows = kinds
            .into_iter()
            .enumerate()
            .map(|(i, change)| Row {
                graph: if change { "○".into() } else { "│".into() },
                entry: change.then(|| entry(i)),
            })
            .collect();
        let mut app = App::new("all()");
        app.set_rows(rows);
        app
    }

    const KEYS: [Key; 7] = [
        Key::Enter,
        Key::Esc,
        Key::Backspace,
        Key::Up,
        Key::Down,
        Key::ClearLine,
        Key::Char('j'),
    ];

    #[hegel::composite]
    fn keys(tc: &TestCase) -> Key {
        if tc.draw(gs::booleans()) {
            tc.draw(gs::sampled_from(KEYS.to_vec()))
        } else {
            Key::Char(
                tc.draw(gs::sampled_from(
                    "jkqdnerSsbacNuy/x "
                        .chars()
                        .filter(|c| *c != 'q')
                        .collect::<Vec<_>>(),
                )),
            )
        }
    }

    /// The keys that enter each mode from NORMAL; pressing it again leaves.
    fn toggle(mode: Mode) -> Option<Key> {
        match mode {
            Mode::Detail => Some(Key::Enter),
            Mode::Describe => Some(Key::Ctrl('d')),
            Mode::Bookmark => Some(Key::Ctrl('b')),
            Mode::Rebase => Some(Key::Char('r')),
            Mode::Squash => Some(Key::Char('s')),
            Mode::Check => Some(Key::Char('c')),
            _ => None,
        }
    }

    fn on_change(app: &App) -> bool {
        app.rows.iter().all(|r| r.entry.is_none()) || app.selected().is_some()
    }

    /// Whatever keys came before, one Esc returns to NORMAL, and a mode's
    /// own key does too; the cursor stays on a change.
    #[hegel::test(test_cases = 300)]
    fn escape_and_the_mode_key_return_to_normal(tc: TestCase) {
        let mut app = tc.draw(apps());
        for key in tc.draw(gs::vecs(keys()).max_size(30)) {
            app.handle(key);
            assert!(on_change(&app));
            let mut esc = app.clone();
            esc.handle(Key::Esc);
            assert_eq!(esc.mode, Mode::Normal, "Esc from {}", app.mode.name());
            assert!(esc.input.is_empty() && esc.source.is_none() && esc.confirm.is_none());
            if let Some(k) = toggle(app.mode) {
                let mut again = app.clone();
                again.handle(k);
                assert_eq!(
                    again.mode,
                    Mode::Normal,
                    "{k:?} again in {}",
                    app.mode.name()
                );
            }
        }
    }

    /// Text typed into an input line stays there: no command runs and the
    /// mode holds until Enter or Esc.
    #[hegel::test(test_cases = 200)]
    fn typing_runs_nothing(tc: TestCase) {
        let mut app = tc.draw(apps());
        let opener = tc.draw(gs::sampled_from(vec![
            Key::Char('/'),
            Key::Ctrl('d'),
            Key::Ctrl('b'),
        ]));
        app.handle(opener);
        if !app.mode.takes_text() {
            return; // nothing to describe or bookmark
        }
        let mode = app.mode;
        let typed: String = tc.draw(gs::text().max_size(20));
        for c in typed.chars() {
            assert_eq!(app.handle(Key::Char(c)), Effect::None);
            assert_eq!(app.mode, mode);
        }
        assert!(app.input.ends_with(&typed));
    }

    /// Every mode names itself and offers a way back on its hint line.
    #[test]
    fn every_mode_has_a_name_and_a_way_back() {
        let mut names: Vec<&str> = MODES.iter().map(|m| m.name()).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), MODES.len());
        for mode in MODES {
            let keys: Vec<&str> = mode.hints().iter().map(|(k, _)| *k).collect();
            let back = if mode == Mode::Normal {
                keys.contains(&"q")
            } else {
                keys.iter().any(|k| k.split('/').any(|p| p == "esc"))
            };
            assert!(back, "{} offers no way back: {keys:?}", mode.name());
        }
    }

    #[test]
    fn describe_keeps_the_body() {
        let mut app = App::new("all()");
        app.set_rows(vec![Row {
            graph: "@".into(),
            entry: Some(entry(0)),
        }]);
        app.handle(Key::Ctrl('d'));
        assert_eq!(app.input, "change 0");
        app.handle(Key::ClearLine);
        for c in "new title".chars() {
            app.handle(Key::Char(c));
        }
        assert_eq!(
            app.handle(Key::Enter),
            Effect::Jj(args(&[
                "describe",
                "-r",
                "commit0",
                "-m",
                "new title\n\nbody 0"
            ]))
        );
        assert_eq!(app.mode, Mode::Normal);
    }

    #[test]
    fn rebase_moves_the_change_onto_the_target() {
        let mut app = App::new("all()");
        app.set_rows(
            (0..3)
                .map(|i| Row {
                    graph: "○".into(),
                    entry: Some(entry(i)),
                })
                .collect(),
        );
        app.handle(Key::Char('r'));
        app.handle(Key::Char('j'));
        assert_eq!(
            app.handle(Key::Char('S')),
            Effect::Jj(args(&["rebase", "-s", "commit0", "--onto", "commit1"]))
        );
        assert_eq!(app.mode, Mode::Normal);
    }
}
