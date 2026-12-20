//! The menu bar's numbers, from the engine's `GET /api/app/summary.json`.

use serde::Deserialize;

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Summary {
    pub currency: String,
    pub today: Today,
    pub live: Live,
    /// Older engines do not send it: no alerts.
    #[serde(default)]
    pub alerts: Alerts,
    /// Today's biggest project and model. Older engines do not send it.
    #[serde(default)]
    pub top: Top,
    /// The 7-day and month figures. Older engines, or a history that could not be read, do not send it.
    #[serde(default)]
    pub history: Option<History>,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Top {
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct History {
    pub week: Week,
    pub month: Month,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Week {
    pub days: Vec<WeekDay>,
    pub cost: f64,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct WeekDay {
    pub cost: f64,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Month {
    pub cost: f64,
    #[serde(default)]
    pub estimated_cost: f64,
    pub previous_cost: f64,
    /// Last month up to the same day of the month as today.
    pub previous_to_date: f64,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Alerts {
    /// Alerts that fired in the last 24 hours.
    #[serde(default)]
    pub recent: u64,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Today {
    pub cost: f64,
    /// The part of `cost` that is an estimate (Cursor). Older engines do not send it: 0.
    #[serde(default)]
    pub estimated_cost: f64,
    pub calls: u64,
    pub sessions: u64,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Live {
    pub count: u64,
    pub sessions: Vec<LiveSession>,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    /// Older engines do not send it: the row is not clickable.
    #[serde(default)]
    pub session_id: String,
    pub project: String,
    pub model: String,
    pub cost_usd: f64,
    #[serde(default)]
    pub estimated_cost_usd: f64,
}

/// "≈" before a cost that is wholly or partly estimated, as in the engine's dashboards.
fn mark(estimated: f64) -> &'static str {
    if estimated > 0.0 { "≈" } else { "" }
}

pub fn parse(body: &str) -> Result<Summary, String> {
    serde_json::from_str(body).map_err(|e| e.to_string())
}

/// "$1.23", "€0.40", "JPY 120": the symbol for common currencies, else the ISO code.
pub fn money(amount: f64, currency: &str) -> String {
    let (prefix, decimals) = match currency {
        "USD" | "" => ("$".to_string(), 2),
        "EUR" => ("€".to_string(), 2),
        "GBP" => ("£".to_string(), 2),
        "JPY" | "KRW" => (format!("{currency} "), 0),
        other => (format!("{other} "), 2),
    };
    format!("{prefix}{amount:.decimals$}")
}

/// The text next to the menu bar icon (macOS only: other platforms have no tray titles).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn title(s: &Summary) -> String {
    let badge = if s.alerts.recent > 0 { format!(" ⚠{}", s.alerts.recent) } else { String::new() };
    format!("{}{}{badge}", mark(s.today.estimated_cost), money(s.today.cost, &s.currency))
}

/// The menu row for alerts that fired in the last 24 hours, or None when there were none.
pub fn alerts_line(s: &Summary) -> Option<String> {
    match s.alerts.recent {
        0 => None,
        1 => Some("⚠ 1 alert in the last 24 hours".to_string()),
        n => Some(format!("⚠ {n} alerts in the last 24 hours")),
    }
}

const BLOCKS: [char; 8] = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

/// One block per value, scaled to the largest (all-zero values give the lowest block).
pub fn sparkline(values: &[f64]) -> String {
    let max = values.iter().cloned().fold(0.0_f64, f64::max);
    values
        .iter()
        .map(|v| {
            if max <= 0.0 || *v <= 0.0 {
                BLOCKS[0]
            } else {
                BLOCKS[(((v / max) * 7.0).round() as usize).min(7)]
            }
        })
        .collect()
}

/// "Last 7 days: ▁▃▂▅▇▄▆ $12.40", or None without history.
pub fn week_line(s: &Summary) -> Option<String> {
    let h = s.history.as_ref()?;
    let costs: Vec<f64> = h.week.days.iter().map(|d| d.cost).collect();
    Some(format!("Last 7 days: {} {}", sparkline(&costs), money(h.week.cost, &s.currency)))
}

/// "This month: $48.10 · ▲ 12% vs last month so far", or None without history.
pub fn month_line(s: &Summary) -> Option<String> {
    let m = &s.history.as_ref()?.month;
    let mark = mark(m.estimated_cost);
    let now = format!("This month: {mark}{}", money(m.cost, &s.currency));
    if m.previous_to_date <= 0.0 {
        return Some(now);
    }
    let pct = ((m.cost - m.previous_to_date) / m.previous_to_date * 100.0).round();
    let cmp = if pct == 0.0 {
        "level with last month so far".to_string()
    } else if pct > 0.0 {
        format!("▲ {pct}% vs last month so far")
    } else {
        format!("▼ {}% vs last month so far", -pct)
    };
    Some(format!("{now} · {cmp}"))
}

/// "Top today: me/work/web · Sonnet 4.5", or None when there is no usage today.
pub fn top_line(s: &Summary) -> Option<String> {
    let parts: Vec<&str> = [s.top.project.as_str(), s.top.model.as_str()].into_iter().filter(|p| !p.is_empty()).collect();
    if parts.is_empty() { None } else { Some(format!("Top today: {}", parts.join(" · "))) }
}

/// A session id that is safe to put into the dashboard's address: letters, digits, `_` and `-` only.
pub fn safe_session_id(id: &str) -> Option<&str> {
    let ok = !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok { Some(id) } else { None }
}

pub fn today_line(s: &Summary) -> String {
    let calls = if s.today.calls == 1 { "call" } else { "calls" };
    let estimated = if s.today.estimated_cost > 0.0 {
        format!(" (≈{} estimated)", money(s.today.estimated_cost, &s.currency))
    } else {
        String::new()
    };
    format!("Today: {}{} · {} {calls}{estimated}", mark(s.today.estimated_cost), money(s.today.cost, &s.currency), s.today.calls)
}

pub fn live_line(s: &Summary) -> String {
    match s.live.count {
        0 => "No live sessions".to_string(),
        1 => "1 live session".to_string(),
        n => format!("{n} live sessions"),
    }
}

/// One menu row per live session (at most `max`): "alpha · sonnet-4.5 · $0.50" (session costs are USD).
pub fn live_rows(s: &Summary, max: usize) -> Vec<String> {
    s.live
        .sessions
        .iter()
        .take(max)
        .map(|x| {
            let project = if x.project.is_empty() { "(no project)" } else { &x.project };
            format!("{project} · {} · {}{}", x.model, mark(x.estimated_cost_usd), money(x.cost_usd, "USD"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const BODY: &str = r#"{"generated":"2026-12-15T12:55:50.011Z","currency":"EUR","today":{"cost":3.256,"calls":40,"sessions":2},
      "live":{"count":2,"sessions":[{"sessionId":"a","project":"alpha","model":"sonnet-4.5","costUsd":0.5,"status":"live","lastTs":"x"},
      {"sessionId":"b","project":"","model":"opus","costUsd":1,"status":"live","lastTs":"x"}]}}"#;

    #[test]
    fn parses_the_engine_payload() {
        let s = parse(BODY).unwrap();
        assert_eq!(title(&s), "€3.26");
        assert_eq!(today_line(&s), "Today: €3.26 · 40 calls");
        assert_eq!(live_line(&s), "2 live sessions");
        assert_eq!(live_rows(&s, 5), vec!["alpha · sonnet-4.5 · $0.50", "(no project) · opus · $1.00"]);
        assert_eq!(live_rows(&s, 1).len(), 1);
    }

    #[test]
    fn marks_estimated_costs() {
        let body = r#"{"currency":"USD","today":{"cost":4.2,"estimatedCost":3.1,"calls":5,"sessions":1},
          "live":{"count":1,"sessions":[{"project":"web","model":"Auto (Sonnet est.)","costUsd":3.1,"estimatedCostUsd":3.1}]}}"#;
        let s = parse(body).unwrap();
        assert_eq!(title(&s), "≈$4.20");
        assert_eq!(today_line(&s), "Today: ≈$4.20 · 5 calls (≈$3.10 estimated)");
        assert_eq!(live_rows(&s, 5), vec!["web · Auto (Sonnet est.) · ≈$3.10"]);
    }

    #[test]
    fn shows_alerts_from_newer_engines_and_none_from_older_ones() {
        let old = parse(BODY).unwrap();
        assert_eq!(old.alerts.recent, 0);
        assert_eq!(alerts_line(&old), None);
        let body = r#"{"currency":"USD","today":{"cost":1.5,"calls":2,"sessions":1},"alerts":{"recent":2},"live":{"count":0,"sessions":[]}}"#;
        let s = parse(body).unwrap();
        assert_eq!(title(&s), "$1.50 ⚠2");
        assert_eq!(alerts_line(&s), Some("⚠ 2 alerts in the last 24 hours".to_string()));
        let one = parse(&body.replace("\"recent\":2", "\"recent\":1")).unwrap();
        assert_eq!(alerts_line(&one), Some("⚠ 1 alert in the last 24 hours".to_string()));
    }

    #[test]
    fn sparkline_scales_to_the_biggest_day() {
        assert_eq!(sparkline(&[0.0, 1.0, 4.0, 8.0]), "▁▂▅█");
        assert_eq!(sparkline(&[0.0, 0.0]), "▁▁");
        assert_eq!(sparkline(&[]), "");
    }

    const HISTORY: &str = r#"{"currency":"USD","today":{"cost":1,"calls":1,"sessions":1},"live":{"count":0,"sessions":[]},
      "top":{"project":"me/work/web","model":"Sonnet 4.5"},
      "history":{"week":{"days":[{"date":"a","cost":0},{"date":"b","cost":2},{"date":"c","cost":4}],"cost":6.5},
      "month":{"cost":56.0,"estimatedCost":0,"previousCost":90,"previousToDate":50}}}"#;

    #[test]
    fn shows_history_and_top_from_newer_engines_and_nothing_from_older_ones() {
        let s = parse(HISTORY).unwrap();
        assert_eq!(week_line(&s), Some("Last 7 days: ▁▅█ $6.50".to_string()));
        assert_eq!(month_line(&s), Some("This month: $56.00 · ▲ 12% vs last month so far".to_string()));
        assert_eq!(top_line(&s), Some("Top today: me/work/web · Sonnet 4.5".to_string()));
        let old = parse(BODY).unwrap();
        assert_eq!((week_line(&old), month_line(&old), top_line(&old)), (None, None, None));
    }

    #[test]
    fn month_comparison_edge_cases() {
        let mut s = parse(HISTORY).unwrap();
        let m = &mut s.history.as_mut().unwrap().month;
        m.cost = 40.0;
        assert_eq!(month_line(&s), Some("This month: $40.00 · ▼ 20% vs last month so far".to_string()));
        let m = &mut s.history.as_mut().unwrap().month;
        m.cost = 50.0;
        assert_eq!(month_line(&s), Some("This month: $50.00 · level with last month so far".to_string()));
        let m = &mut s.history.as_mut().unwrap().month;
        m.previous_to_date = 0.0;
        m.estimated_cost = 1.0;
        assert_eq!(month_line(&s), Some("This month: ≈$50.00".to_string()));
    }

    #[test]
    fn top_line_with_one_part_and_session_id_safety() {
        let mut s = parse(HISTORY).unwrap();
        s.top.project.clear();
        assert_eq!(top_line(&s), Some("Top today: Sonnet 4.5".to_string()));
        s.top.model.clear();
        assert_eq!(top_line(&s), None);
        assert_eq!(safe_session_id("agent-1_ab"), Some("agent-1_ab"));
        assert_eq!(safe_session_id(""), None);
        assert_eq!(safe_session_id("a'; alert(1); '"), None);
    }

    #[test]
    fn money_formats() {
        assert_eq!(money(0.0, "USD"), "$0.00");
        assert_eq!(money(120.4, "JPY"), "JPY 120");
        assert_eq!(money(2.5, "CHF"), "CHF 2.50");
    }

    #[test]
    fn empty_payload_is_an_error() {
        assert!(parse("not json").is_err());
    }
}
