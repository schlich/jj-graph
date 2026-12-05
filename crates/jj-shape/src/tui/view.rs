//! Drawing the TUI: a header, the log or a panel, a status line, and the
//! hint line, which starts with the mode and lists the keys that work in it.

use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;

use super::log::Entry;
use super::state::{App, CheckState, Confirm, Mode};

const BADGE: Style = Style::new()
    .fg(Color::Black)
    .bg(Color::Cyan)
    .add_modifier(Modifier::BOLD);
const KEY: Style = Style::new().fg(Color::Cyan);
const DIM: Style = Style::new().fg(Color::DarkGray);

pub fn draw(frame: &mut Frame, app: &App, root: &str, scope: &str) {
    let hints = hint_lines(app.mode, frame.area().width);
    let [header, body, status, footer] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(0),
        Constraint::Length(1),
        Constraint::Length(hints.len() as u16),
    ])
    .areas(frame.area());
    frame.render_widget(Paragraph::new(header_line(app, root, scope)), header);
    match app.mode {
        Mode::Detail => panel(frame, body, &app.detail, app.scroll, diff_style),
        Mode::Check => panel(frame, body, &check_text(&app.check), app.scroll, |_| {
            Style::new()
        }),
        _ => log(frame, body, app),
    }
    frame.render_widget(Paragraph::new(status_line(app)), status);
    frame.render_widget(Paragraph::new(hints), footer);
}

fn header_line<'a>(app: &'a App, root: &'a str, scope: &'a str) -> Line<'a> {
    let check = match &app.check {
        CheckState::Running => Span::styled(format!("checking {scope}…"), DIM),
        CheckState::Done { normal: true, .. } => Span::styled(
            format!("{scope} is in normal form"),
            Style::new().fg(Color::Green),
        ),
        CheckState::Done { report, .. } => Span::styled(
            format!("{scope}: {} findings", report.len()),
            Style::new().fg(Color::Yellow),
        ),
        CheckState::Failed(_) => Span::styled("check failed", Style::new().fg(Color::Red)),
    };
    Line::from(vec![
        Span::styled("jj-shape ", Style::new().add_modifier(Modifier::BOLD)),
        Span::styled(root, DIM),
        Span::raw("  "),
        Span::raw(app.revset.as_str()),
        Span::raw("  "),
        check,
    ])
}

fn check_text(check: &CheckState) -> String {
    match check {
        CheckState::Running => "Checking the changes against their normal form…".into(),
        CheckState::Done { normal: true, .. } => "✓ the graph is in normal form".into(),
        CheckState::Done { report, .. } => report.join("\n"),
        CheckState::Failed(e) => format!("The check failed:\n{e}"),
    }
}

fn diff_style(line: &str) -> Style {
    if line.starts_with("+++") || line.starts_with("---") || line.starts_with("diff ") {
        Style::new().add_modifier(Modifier::BOLD)
    } else if line.starts_with('+') {
        Style::new().fg(Color::Green)
    } else if line.starts_with('-') {
        Style::new().fg(Color::Red)
    } else if line.starts_with("@@") {
        Style::new().fg(Color::Cyan)
    } else {
        Style::new()
    }
}

fn panel(frame: &mut Frame, area: Rect, text: &str, scroll: usize, style: fn(&str) -> Style) {
    let lines: Vec<Line> = text
        .lines()
        .skip(scroll.min(text.lines().count().saturating_sub(1)))
        .take(area.height as usize)
        .map(|l| Line::styled(l.to_owned(), style(l)))
        .collect();
    frame.render_widget(Paragraph::new(lines), area);
}

fn findings<'a>(app: &'a App, e: &Entry) -> &'a [String] {
    match &app.check {
        CheckState::Done { by_change, .. } => by_change
            .get(&e.change_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]),
        _ => &[],
    }
}

fn entry_spans<'a>(app: &'a App, e: &'a Entry) -> Vec<Span<'a>> {
    let mut spans = vec![
        Span::styled(
            e.short_change(),
            Style::new().fg(Color::Magenta).add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        Span::styled(e.short_commit(), Style::new().fg(Color::Blue)),
        Span::raw(" "),
    ];
    for b in &e.bookmarks {
        spans.push(Span::styled(format!("{b} "), Style::new().fg(Color::Green)));
    }
    for (flag, label, color) in [
        (e.conflict, "conflict ", Color::Red),
        (e.divergent, "divergent ", Color::Red),
        (e.immutable, "immutable ", Color::DarkGray),
        (e.empty, "(empty) ", Color::DarkGray),
    ] {
        if flag {
            spans.push(Span::styled(label, Style::new().fg(color)));
        }
    }
    let title_style = if e.description.trim().is_empty() {
        DIM
    } else {
        Style::new()
    };
    spans.push(Span::styled(e.title(), title_style));
    let n = findings(app, e).iter().filter(|l| !l.is_empty()).count();
    if n > 0 {
        spans.push(Span::styled(
            format!("  ⚑ {n}"),
            Style::new().fg(Color::Yellow),
        ));
    }
    spans
}

fn log(frame: &mut Frame, area: Rect, app: &App) {
    let height = area.height as usize;
    // Keep the cursor in view, a few rows from the bottom edge.
    let top = (app.cursor + 3).saturating_sub(height).min(app.cursor);
    let moving = app.source.as_ref().map(|s| s.change_id.as_str());
    let lines: Vec<Line> = app
        .rows
        .iter()
        .enumerate()
        .skip(top)
        .take(height)
        .map(|(i, row)| {
            let mut spans = vec![Span::raw(format!("{} ", row.graph))];
            if let Some(e) = &row.entry {
                spans.extend(entry_spans(app, e));
                if moving == Some(e.change_id.as_str()) {
                    spans.push(Span::styled("  ◀ moving", Style::new().fg(Color::Yellow)));
                }
            }
            let line = Line::from(spans);
            if i == app.cursor && row.entry.is_some() {
                line.style(Style::new().add_modifier(Modifier::REVERSED))
            } else {
                line
            }
        })
        .collect();
    frame.render_widget(Paragraph::new(lines), area);
}

fn status_line(app: &App) -> Line<'_> {
    let prompt = |label: &'static str| {
        Line::from(vec![
            Span::styled(label, KEY),
            Span::raw(app.input.as_str()),
            Span::styled("▏", KEY),
        ])
    };
    match app.mode {
        Mode::Filter => return prompt("revset: "),
        Mode::Describe => return prompt("description: "),
        Mode::Bookmark => return prompt("bookmark: "),
        Mode::Command => {
            if let Some(message) = &app.message {
                return Line::styled(message.as_str(), Style::new().fg(Color::Red));
            }
            return prompt("jj ");
        }
        Mode::Confirm => {
            let question = match &app.confirm {
                Some(Confirm::Abandon(e)) => {
                    format!("Abandon {} {}?", e.short_change(), e.title())
                }
                Some(Confirm::Normalize) => {
                    "Rewrite the checked changes into their normal form, as one operation?".into()
                }
                None => String::new(),
            };
            return Line::styled(question, Style::new().fg(Color::Yellow));
        }
        Mode::Rebase | Mode::Squash => {
            let verb = if app.mode == Mode::Rebase {
                "rebase"
            } else {
                "squash"
            };
            let src = app.source.as_ref().map(Entry::short_change).unwrap_or("");
            let dst = app.selected().map(Entry::short_change).unwrap_or("");
            let word = if app.mode == Mode::Rebase {
                "onto"
            } else {
                "into"
            };
            return Line::styled(
                format!("{verb} {src} {word} {dst}"),
                Style::new().fg(Color::Yellow),
            );
        }
        _ => {}
    }
    if let Some(m) = &app.message {
        let first = m.lines().last().unwrap_or_default().to_owned();
        return Line::styled(first, DIM);
    }
    match app.selected() {
        Some(e) => {
            let found: Vec<&str> = findings(app, e)
                .iter()
                .filter(|l| !l.is_empty())
                .map(String::as_str)
                .collect();
            if let Some(first) = found.first() {
                Line::styled((*first).to_owned(), Style::new().fg(Color::Yellow))
            } else {
                Line::styled(format!("{} · {}", e.author, e.ago), DIM)
            }
        }
        None => Line::styled("No changes in this revset.", DIM),
    }
}

/// Wrap between shortcuts so each key stays beside its action.
fn hint_lines(mode: Mode, width: u16) -> Vec<Line<'static>> {
    let badge = format!(" {} ", mode.name());
    let hints = mode.hints();
    let width = usize::from(width);
    let mut used = badge.len();
    let mut spans = vec![Span::styled(badge, BADGE)];
    let mut lines = Vec::new();
    for &(key, label) in hints {
        let cost = key.chars().count() + label.len() + 3;
        if used + cost > width && !spans.is_empty() {
            lines.push(Line::from(std::mem::take(&mut spans)));
            used = 0;
        }
        spans.push(Span::styled(format!(" {key}"), KEY));
        spans.push(Span::raw(format!(" {label} ")));
        used += cost;
    }
    lines.push(Line::from(spans));
    lines
}

#[cfg(test)]
mod tests {
    use super::super::state::MODES;
    use super::*;

    fn text(line: &Line) -> String {
        line.spans.iter().map(|s| s.content.as_ref()).collect()
    }

    #[test]
    fn every_mode_fits_its_hints_in_190_columns() {
        for mode in MODES {
            let lines = hint_lines(mode, 190);
            assert_eq!(lines.len(), 1);
            let t = text(&lines[0]);
            assert!(t.starts_with(&format!(" {} ", mode.name())));
            assert!(t.chars().count() <= 190, "{t}");
            for (k, _) in mode.hints() {
                assert!(
                    t.contains(k),
                    "{} drops {k} at 190 columns: {t}",
                    mode.name()
                );
            }
        }
    }

    #[test]
    fn a_narrow_footer_keeps_every_shortcut() {
        for mode in MODES {
            let t = hint_lines(mode, 40)
                .iter()
                .map(text)
                .collect::<Vec<_>>()
                .join(" ");
            for (key, _) in mode.hints() {
                assert!(t.contains(key), "{}: {t}", mode.name());
            }
        }
    }
}
