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
