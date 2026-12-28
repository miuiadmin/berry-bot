//! Session-list search (K1-2): matching and relevance scoring owned here so
//! the shell's TS fallback, the wasm core and the golden fixture answer the
//! same.
//!
//! The row is the slim shape the shell builds (`title`, `worktreeLabel`,
//! `summary`, `flavor`, `machine`, `paths`, `id`): fields the title and
//! worktree labels need (metadata, worktree paths) are resolved by the shell
//! once per row, then the weights, boundary bonus, phrase/exact-title bonus
//! and wildcard/substring rules live only here.

use serde::{Deserialize, Serialize};

/// Field weights: higher = more operator-facing.
pub const FIELD_WEIGHTS: [(&str, f64); 7] = [
    ("title", 10.0),
    ("worktreeLabel", 5.0),
    ("summary", 3.0),
    ("flavor", 2.0),
    ("machine", 2.0),
    ("path", 1.0),
    ("id", 0.5),
];
/// Extra multiplier when the query sits on an alphanumeric token boundary.
pub const BOUNDARY_BONUS: f64 = 1.75;
/// Contiguous full-query phrase in the title (multi-word).
pub const TITLE_PHRASE_BONUS: f64 = 25.0;
/// Exact title match (normalized).
pub const EXACT_TITLE_BONUS: f64 = 50.0;

/// One row as the search sees it (what the shell's list has).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchRow {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub worktree_label: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub flavor: String,
    #[serde(default)]
    pub machine: String,
    #[serde(default)]
    pub paths: Vec<String>,
}

/// One matched row's relevance score.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionSearchScore {
    pub id: String,
    pub score: f64,
}

/// Relevance scores for the rows that matched, in input order.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchIndex {
    /// Explicit match set — never infer membership from score > 0.
    pub matched_ids: Vec<String>,
    pub scores: Vec<SessionSearchScore>,
}

/// Whether a query is a wildcard pattern (`*` or `?`).
pub fn is_wildcard_search(query: &str) -> bool {
    query.contains('*') || query.contains('?')
}

fn matches_wildcard(value: &str, pattern: &str) -> bool {
    let input: Vec<char> = value.to_lowercase().chars().collect();
    let tokens: Vec<char> = pattern.to_lowercase().chars().collect();
    let mut input_index = 0usize;
    let mut token_index = 0usize;
    let mut star_index: Option<usize> = None;
    let mut retry_input_index = 0usize;

    while input_index < input.len() {
        let token = tokens.get(token_index).copied();
        if token.is_some_and(|t| t == '?' || t == input[input_index]) {
            input_index += 1;
            token_index += 1;
        } else if token == Some('*') {
            star_index = Some(token_index);
            token_index += 1;
            retry_input_index = input_index;
        } else if let Some(star) = star_index {
            token_index = star + 1;
            retry_input_index += 1;
            input_index = retry_input_index;
        } else {
            return false;
        }
    }
    while tokens.get(token_index) == Some(&'*') {
        token_index += 1;
    }
    token_index == tokens.len()
}

/// Substring semantics when there is no wildcard; `*`/`?` patterns otherwise.
pub fn matches_search_query(value: &str, query: &str) -> bool {
    let normalized_query = query.trim();
    if normalized_query.is_empty() {
        return true;
    }
    if !is_wildcard_search(normalized_query) {
        return value
            .to_lowercase()
            .contains(&normalized_query.to_lowercase());
    }
    matches_wildcard(value, normalized_query)
}

/// Whitespace-separated lowercased terms; empty when the query is blank.
pub fn tokenize_search_query(query: &str) -> Vec<String> {
    query
        .trim()
        .to_lowercase()
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

/// Plain substring (case-insensitive). Inclusion gate — not a score.
pub fn search_field_includes_query(value: &str, query: &str) -> bool {
    if query.is_empty() {
        return true;
    }
    value.to_lowercase().contains(&query.to_lowercase())
}

/// True when the query sits on an alphanumeric boundary (`home` matches
/// `Home Assistant`, not `homelab`).
pub fn search_field_has_boundary_match(value: &str, query: &str) -> bool {
    if query.is_empty() {
        return true;
    }
    let haystack = value.to_lowercase();
    let needle = query.to_lowercase();
    if needle.is_empty() {
        return true;
    }
    let mut from = 0usize;
    while let Some(offset) = haystack[from..].find(&needle) {
        let index = from + offset;
        let before_ok = haystack[..index]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let after = &haystack[index + needle.len()..];
        let after_ok = after
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        if before_ok && after_ok {
            return true;
        }
        // An overlapping match may start before this one ends; step by one char.
        let step = haystack[index..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        from = index + step;
        if from >= haystack.len() {
            break;
        }
    }
    false
}

fn field_values<'a>(row: &'a SessionSearchRow, field: &str) -> Vec<&'a str> {
    let values: Vec<&str> = match field {
        "title" => vec![row.title.as_str()],
        "worktreeLabel" => vec![row.worktree_label.as_str()],
        "summary" => vec![row.summary.as_str()],
        "flavor" => vec![row.flavor.as_str()],
        "machine" => vec![row.machine.as_str()],
        "path" => row.paths.iter().map(String::as_str).collect(),
        "id" => vec![row.id.as_str()],
        _ => Vec::new(),
    };
    values
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect()
}

fn all_values(row: &SessionSearchRow) -> Vec<&str> {
    FIELD_WEIGHTS
        .iter()
        .flat_map(|(field, _)| field_values(row, field))
        .collect()
}

fn field_values_match(values: &[&str], term: &str, wildcard: bool) -> bool {
    if values.is_empty() {
        return false;
    }
    if wildcard {
        values.iter().any(|value| matches_search_query(value, term))
    } else {
        values
            .iter()
            .any(|value| search_field_includes_query(value, term))
    }
}

fn field_values_have_boundary(values: &[&str], term: &str) -> bool {
    values
        .iter()
        .any(|value| search_field_has_boundary_match(value, term))
}

fn best_weighted_hit_for_term(row: &SessionSearchRow, term: &str, wildcard: bool) -> (f64, bool) {
    let mut best_weight = 0.0f64;
    let mut best_boundary = false;
    let mut best_contribution = 0.0f64;
    for (field, weight) in FIELD_WEIGHTS {
        let values = field_values(row, field);
        if !field_values_match(&values, term, wildcard) {
            continue;
        }
        let boundary = wildcard || field_values_have_boundary(&values, term);
        let contribution = weight * if boundary { BOUNDARY_BONUS } else { 1.0 };
        if contribution > best_contribution {
            best_contribution = contribution;
            best_weight = weight;
            best_boundary = boundary;
        }
    }
    (best_weight, best_boundary)
}

/// Exact title or contiguous multi-word phrase in the title.
pub fn title_phrase_bonus(title: &str, normalized_query: &str) -> f64 {
    if normalized_query.is_empty() {
        return 0.0;
    }
    let normalized_title = title.trim().to_lowercase();
    if normalized_title.is_empty() {
        return 0.0;
    }
    if normalized_title == normalized_query {
        return EXACT_TITLE_BONUS;
    }
    if normalized_query.contains(' ')
        && search_field_includes_query(&normalized_title, normalized_query)
    {
        return TITLE_PHRASE_BONUS;
    }
    0.0
}

/// Relevance score for one row; `matched` is false when any term hits no field.
pub fn score_session_search_row(
    row: &SessionSearchRow,
    terms: &[String],
    normalized_query: &str,
    wildcard: bool,
) -> (bool, f64) {
    if terms.is_empty() {
        return (true, 0.0);
    }
    let mut score = 0.0f64;
    let mut matched_terms = 0usize;
    for term in terms {
        let (weight, boundary) = best_weighted_hit_for_term(row, term, wildcard);
        if weight <= 0.0 {
            continue;
        }
        matched_terms += 1;
        let boundary_factor = if boundary { BOUNDARY_BONUS } else { 1.0 };
        score += weight * boundary_factor;
    }
    if matched_terms < terms.len() {
        return (false, 0.0);
    }
    if !wildcard {
        score += title_phrase_bonus(&row.title, normalized_query);
    }
    (true, score)
}

/// Build the relevance scores for a corpus — the shell's list, picker or
/// share filter.
pub fn build_session_search_index(rows: &[SessionSearchRow], query: &str) -> SessionSearchIndex {
    let normalized = query.trim().to_lowercase();
    if normalized.is_empty() {
        return SessionSearchIndex::default();
    }
    let wildcard = is_wildcard_search(&normalized);
    let terms = if wildcard {
        vec![normalized.clone()]
    } else {
        tokenize_search_query(&normalized)
    };
    if terms.is_empty() {
        return SessionSearchIndex::default();
    }
    let mut index = SessionSearchIndex::default();
    for row in rows {
        let (matched, score) = score_session_search_row(row, &terms, &normalized, wildcard);
        if !matched {
            continue;
        }
        index.matched_ids.push(row.id.clone());
        index.scores.push(SessionSearchScore {
            id: row.id.clone(),
            score,
        });
    }
    index
}

/// The shared boolean matcher (list filter, @-mentions, share picker).
/// Substring semantics — partial typing keeps working; boundary affinity is
/// a ranking bonus, not an exclusion gate. Multi-word ANDs across terms.
pub fn session_matches_query(row: &SessionSearchRow, query: &str) -> bool {
    if query.is_empty() {
        return true;
    }
    let values = all_values(row);
    if is_wildcard_search(query) {
        return values
            .iter()
            .any(|value| matches_search_query(value, query));
    }
    let terms = tokenize_search_query(query);
    if terms.is_empty() {
        return true;
    }
    terms.iter().all(|term| {
        values
            .iter()
            .any(|value| search_field_includes_query(value, term))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, title: &str) -> SessionSearchRow {
        SessionSearchRow {
            id: id.to_string(),
            title: title.to_string(),
            ..Default::default()
        }
    }

    const GOLDEN: &str = include_str!("../../../schema/session-search-golden.json");

    #[test]
    fn golden_session_search_cases_match() {
        let golden: serde_json::Value = serde_json::from_str(GOLDEN).expect("golden json");
        let cases = golden["cases"].as_array().expect("cases");
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap_or("case");
            let query = case["query"].as_str().unwrap();
            let rows: Vec<SessionSearchRow> =
                serde_json::from_value(case["rows"].clone()).expect("golden rows");
            let expected = &case["expected"];
            let expected_ids: Vec<String> =
                serde_json::from_value(expected["matchedIds"].clone()).expect("matchedIds");
            let expected_scores: Vec<SessionSearchScore> =
                serde_json::from_value(expected["scores"].clone()).expect("scores");
            let index = build_session_search_index(&rows, query);
            assert_eq!(index.matched_ids, expected_ids, "{name}: matched ids");
            assert_eq!(index.scores, expected_scores, "{name}: scores");
            if !query.trim().is_empty() {
                for row in &rows {
                    let expected_match = expected_ids.iter().any(|id| id == &row.id);
                    assert_eq!(
                        session_matches_query(row, query),
                        expected_match,
                        "{name}: matches {}",
                        row.id
                    );
                }
            }
        }
    }

    #[test]
    fn boundary_and_phrase_bonuses_rank_the_title_first() {
        let rows = vec![
            SessionSearchRow {
                id: "a".into(),
                title: "Home Assistant".into(),
                paths: vec!["/repo/homelab".into()],
                ..Default::default()
            },
            SessionSearchRow {
                id: "b".into(),
                title: "homelab notes".into(),
                paths: vec![],
                ..Default::default()
            },
        ];
        let index = build_session_search_index(&rows, "home");
        assert_eq!(index.matched_ids, vec!["a", "b"]);
        // "a": title hit on a boundary (10 * 1.75); "b": mid-token (10) and no
        // phrase bonus (single word).
        assert_eq!(index.scores[0].score, 17.5);
        assert_eq!(index.scores[1].score, 10.0);
    }

    #[test]
    fn multi_word_queries_need_every_term_and_phrase_bonus_the_title() {
        let rows = vec![
            row("t", "Deploy gateway now"),
            row("p", "deploy notes for gateway"),
            row("x", "deploy only"),
        ];
        let index = build_session_search_index(&rows, "deploy gateway");
        assert_eq!(index.matched_ids, vec!["t", "p"]);
        // "t": both terms on title boundaries (35) + contiguous phrase (25).
        assert_eq!(index.scores[0].score, 60.0);
        assert_eq!(index.scores[1].score, 17.5 + 17.5);
    }

    #[test]
    fn wildcard_queries_match_and_never_get_phrase_bonus() {
        let rows = vec![row("w", "Feature-123 review"), row("n", "other")];
        let index = build_session_search_index(&rows, "feature-*");
        assert_eq!(index.matched_ids, vec!["w"]);
        assert_eq!(index.scores[0].score, 17.5);
        assert!(session_matches_query(&rows[0], "feature-?23*"));
        assert!(!session_matches_query(&rows[1], "feature-?23*"));
    }

    #[test]
    fn exact_title_outranks_a_phrase_and_matches_are_substring() {
        let rows = vec![row("e", "Status"), row("ph", "Status report")];
        let index = build_session_search_index(&rows, "status");
        assert_eq!(
            index.scores[0].score,
            10.0 * BOUNDARY_BONUS + EXACT_TITLE_BONUS
        );
        assert_eq!(index.scores[1].score, 10.0 * BOUNDARY_BONUS);
        assert!(session_matches_query(&rows[0], "tat"));
        assert!(session_matches_query(&rows[0], "  "));
        assert!(
            build_session_search_index(&rows, "   ")
                .matched_ids
                .is_empty()
        );
    }
}
