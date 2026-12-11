use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use crate::protocol::PresenceStatus;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedVoiceStatus {
    pub status: PresenceStatus,
    pub location: String,
    pub custom_note: String,
    pub return_at: Option<DateTime<Utc>>,
    pub duration_minutes: Option<i64>,
}

/// Zero-AI, zero-dependency deterministic parser that turns spoken transcripts
/// from the built-in Web Speech API into structured presence, location, and return timers.
pub fn parse_voice_transcript(raw_transcript: &str, now: DateTime<Utc>) -> ParsedVoiceStatus {
    let cleaned = clean_transcript(raw_transcript);
    let lower = cleaned.to_lowercase();

    let status = detect_status(&lower);
    let location = detect_location(&lower, &status);
    let duration_minutes = extract_duration_minutes(&lower);
    let return_at = duration_minutes.map(|mins| now + Duration::minutes(mins));

    let custom_note = if cleaned.is_empty() {
        default_note_for_status(&status).to_string()
    } else {
        capitalize_first(&cleaned)
    };

    ParsedVoiceStatus {
        status,
        location,
        custom_note,
        return_at,
        duration_minutes,
    }
}

fn clean_transcript(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let mut result = trimmed.to_string();
    let prefixes = [
        "set my status to ",
        "update my status to ",
        "my status is ",
        "hey ",
        "um ",
        "uh ",
        "like ",
    ];

    let lower = result.to_lowercase();
    for prefix in prefixes {
        if lower.starts_with(prefix) {
            result = result[prefix.len()..].trim().to_string();
            break;
        }
    }

    result
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

fn detect_status(lower: &str) -> PresenceStatus {
    let afk_terms = [
        "afk",
        "away from keyboard",
        "brb",
        "be right back",
        "stepped away",
        "stepping away",
        "grabbing food",
        "getting food",
        "dinner",
        "lunch",
        "breakfast",
        "shower",
    ];
    if afk_terms.iter().any(|t| lower.contains(t)) {
        return PresenceStatus::Afk;
    }

    let out_terms = [
        "heading to",
        "going to",
        "going out",
        "heading out",
        "outside",
        "commuting",
        "driving",
        "on my way",
        "at the gym",
        "gym",
        "cafe",
        "coffee shop",
        "store",
        "mall",
        "class",
        "university",
        "work",
        "errand",
    ];
    if out_terms.iter().any(|t| lower.contains(t)) {
        return PresenceStatus::Out;
    }

    let busy_terms = [
        "busy",
        "in a meeting",
        "on a call",
        "studying",
        "focusing",
        "deep work",
        "do not disturb",
        "dnd",
        "coding",
        "sleeping",
        "going to sleep",
        "bed",
    ];
    if busy_terms.iter().any(|t| lower.contains(t)) {
        return PresenceStatus::Busy;
    }

    let idle_terms = ["idle", "chilling", "relaxing", "watching", "lurking"];
    if idle_terms.iter().any(|t| lower.contains(t)) {
        return PresenceStatus::Idle;
    }

    let offline_terms = ["going offline", "signing off", "logging off", "goodnight", "good night"];
    if offline_terms.iter().any(|t| lower.contains(t)) {
        return PresenceStatus::Offline;
    }

    PresenceStatus::Online
}

fn detect_location(lower: &str, status: &PresenceStatus) -> String {
    let location_map: &[(&[&str], &str)] = &[
        (&["gym", "workout", "training"], "At Gym"),
        (&["cafe", "coffee"], "Grabbing Coffee"),
        (&["car", "driving", "bus", "train", "commuting", "on my way"], "Commuting"),
        (&["game", "gaming", "match", "ranked", "valorant", "minecraft", "cs2"], "Gaming"),
        (&["study", "studying", "exam", "library", "class", "university"], "Studying"),
        (&["sleep", "sleeping", "bed", "nap"], "Sleeping"),
        (&["kitchen", "food", "dinner", "lunch", "eating", "eat"], "Grabbing Food"),
        (&["outside", "out", "walk", "walking", "store", "shop", "mall"], "Outside"),
        (&["desk", "pc", "computer", "back", "here"], "At Desk"),
    ];

    for (keywords, label) in location_map {
        if keywords.iter().any(|k| lower.contains(k)) {
            return (*label).to_string();
        }
    }

    match status {
        PresenceStatus::Out => "Outside".to_string(),
        PresenceStatus::Afk => "Away".to_string(),
        PresenceStatus::Busy => "Focused".to_string(),
        PresenceStatus::Idle => "At Desk".to_string(),
        PresenceStatus::Offline => "Offline".to_string(),
        PresenceStatus::Online => "At Desk".to_string(),
    }
}

fn extract_duration_minutes(lower: &str) -> Option<i64> {
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    for (i, token) in tokens.iter().enumerate() {
        let number = token.parse::<i64>().ok().or_else(|| word_to_number(token));
        if let Some(val) = number {
            if let Some(unit) = tokens.get(i + 1) {
                if unit.starts_with("min") || *unit == "m" {
                    return Some(val.clamp(1, 720));
                }
                if unit.starts_with("hour") || unit.starts_with("hr") || *unit == "h" {
                    return Some((val * 60).clamp(1, 720));
                }
            }
        }
    }

    if lower.contains("half an hour") || lower.contains("half hour") {
        return Some(30);
    }
    if lower.contains("an hour") || lower.contains("one hour") {
        return Some(60);
    }

    None
}

fn word_to_number(word: &str) -> Option<i64> {
    match word {
        "one" | "a" | "an" => Some(1),
        "two" => Some(2),
        "three" => Some(3),
        "four" => Some(4),
        "five" => Some(5),
        "ten" => Some(10),
        "fifteen" => Some(15),
        "twenty" => Some(20),
        "thirty" => Some(30),
        "forty" => Some(40),
        "fortyfive" => Some(45),
        "fifty" => Some(50),
        "sixty" => Some(60),
        _ => None,
    }
}

fn default_note_for_status(status: &PresenceStatus) -> &'static str {
    match status {
        PresenceStatus::Online => "Available to chat",
        PresenceStatus::Idle => "Idle at desk",
        PresenceStatus::Afk => "Away from keyboard",
        PresenceStatus::Busy => "Busy right now",
        PresenceStatus::Out => "Stepped out",
        PresenceStatus::Offline => "Offline",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_afk_with_minutes() {
        let now = Utc::now();
        let res = parse_voice_transcript("I'm going AFK for 20 minutes", now);
        assert_eq!(res.status, PresenceStatus::Afk);
        assert_eq!(res.duration_minutes, Some(20));
        assert!(res.return_at.is_some());
    }

    #[test]
    fn parses_heading_to_gym() {
        let now = Utc::now();
        let res = parse_voice_transcript("Heading to the gym for an hour", now);
        assert_eq!(res.status, PresenceStatus::Out);
        assert_eq!(res.location, "At Gym");
        assert_eq!(res.duration_minutes, Some(60));
    }

    #[test]
    fn parses_idle_status() {
        let now = Utc::now();
        let res = parse_voice_transcript("Set my status to idle watching a stream", now);
        assert_eq!(res.status, PresenceStatus::Idle);
        assert_eq!(res.custom_note, "Idle watching a stream");
    }
}
