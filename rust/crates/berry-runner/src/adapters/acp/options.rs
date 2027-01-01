//! The config options an ACP agent states for a session, and what the runner
//! does with two of them. dsh implements neither `session/set_model` nor a
//! reasoning-effort method of its own: its model and its reasoning effort
//! ("thought level") are config options, changed with
//! `session/set_config_option`. Their values are opaque strings — a model is
//! a JSON-encoded provider-and-model pair — sent back exactly as they came.
//!
//! The options arrive in the answer to `session/new`, `session/resume`,
//! `session/load`, and to every set: `configOptions: [{id, category?,
//! currentValue?, options?}]`. Most agents list a flat `options: [{value,
//! name?}]`; some nest them one level (`{group, name, options: [...]}`), so
//! the leaves are flattened.

use serde_json::Value;

/// One choice of a config option, as the agent stated it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub value: String,
    pub name: Option<String>,
}

/// One config option, as the agent stated it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigOption {
    pub id: String,
    pub category: Option<String>,
    pub current_value: Option<String>,
    pub choices: Vec<Choice>,
}

/// The options of one session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConfigOptions {
    pub options: Vec<ConfigOption>,
}

/// The categories Berry reads.
pub const MODEL: &str = "model";
pub const THOUGHT_LEVEL: &str = "thought_level";

impl ConfigOptions {
    /// The options an answer stated, or `None` when it stated none.
    pub fn capture(response: &Value) -> Option<Self> {
        let raw = response.get("configOptions")?.as_array()?;
        Some(Self {
            options: raw
                .iter()
                .filter_map(|entry| {
                    let id = entry.get("id")?.as_str()?.trim();
                    if id.is_empty() {
                        return None;
                    }
                    Some(ConfigOption {
                        id: id.to_string(),
                        category: non_blank(entry.get("category")),
                        current_value: entry
                            .get("currentValue")
                            .and_then(Value::as_str)
                            .map(String::from),
                        choices: entry
                            .get("options")
                            .and_then(Value::as_array)
                            .map(|raw| flatten_choices(raw))
                            .unwrap_or_default(),
                    })
                })
                .collect(),
        })
    }

    /// The option of a `category`, or the one named by that id where the agent
    /// files its models under a fixed id (opencode's `model`) and states no
    /// category.
    pub fn of_category(&self, category: &str) -> Option<&ConfigOption> {
        self.options
            .iter()
            .find(|option| option.category.as_deref() == Some(category))
            .or_else(|| {
                self.options
                    .iter()
                    .find(|option| option.category.is_none() && option.id == category)
            })
    }
}

fn non_blank(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(String::from)
}

/// The leaves of an option's choices: a flat list as it is, a grouped one
/// flattened. Entries with no value and nothing nested are dropped.
pub fn flatten_choices(raw: &[Value]) -> Vec<Choice> {
    let mut choices = Vec::new();
    for entry in raw {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        if let Some(value) = non_blank(entry.get("value")) {
            choices.push(Choice {
                value,
                name: non_blank(entry.get("name")),
            });
            continue;
        }
        if let Some(nested) = entry.get("options").and_then(Value::as_array) {
            choices.extend(flatten_choices(nested));
        }
    }
    choices
}

/// Canonical ascending reasoning-effort intensity rank shared across Runner,
/// Hub catalog, and Web pickers:
///   off/none/disabled (0) -> minimal (1) -> low (2) -> medium (3) -> high (4)
///   -> xhigh (5) -> max (6) -> ultra (7) -> unknown (100).
fn effort_intensity_rank(value: &str) -> i64 {
    match value.trim().to_ascii_lowercase().as_str() {
        "off" | "none" | "disabled" => 0,
        "minimal" | "min" => 1,
        "low" => 2,
        "medium" | "med" | "normal" => 3,
        "high" => 4,
        "xhigh" | "extra_high" | "extra-high" => 5,
        "max" | "maximum" => 6,
        "ultra" => 7,
        _ => 100,
    }
}

/// The option lists nothing to choose from: what is wanted goes as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoChoices;

impl ConfigOption {
    /// The choices that are efforts, lowest first; `""` (the provider's
    /// default) is not one of them.
    fn efforts_low_to_high(&self) -> Vec<&str> {
        let mut efforts: Vec<(i64, usize, &str)> = self
            .choices
            .iter()
            .enumerate()
            .filter(|(_, choice)| !choice.value.is_empty())
            .map(|(index, choice)| {
                (
                    effort_intensity_rank(&choice.value),
                    index,
                    choice.value.as_str(),
                )
            })
            .collect();
        efforts.sort_by_key(|(rank, index, _)| (*rank, *index));
        efforts.into_iter().map(|(_, _, value)| value).collect()
    }

    /// Whether the session's effort is this option's to set.
    pub fn is_thought_level(&self) -> bool {
        self.category.as_deref() == Some(THOUGHT_LEVEL)
    }

    /// What to ask for when the session wants `requested`:
    /// - `Ok(None)` — nothing: "default" is no switch (a blank value is no
    ///   choice, as the old runner flattened them; dsh would else reject `""`
    ///   every turn where the model declares a default);
    /// - `Ok(Some(value))` — `requested` when the model offers it, else the
    ///   highest effort it offers (many a model has no `max`);
    /// - `Err(NoChoices)` — the option lists nothing to choose from: `requested`
    ///   goes as it is and the model says whether it takes it.
    pub fn effort_to_ask(&self, requested: &str) -> Result<Option<String>, NoChoices> {
        if self.choices.is_empty() {
            return Err(NoChoices);
        }
        if self.choices.iter().any(|choice| choice.value == requested) {
            return Ok(Some(requested.to_string()));
        }
        if requested.is_empty() {
            // Not a switch: the session keeps the effort it has.
            return Ok(None);
        }
        Ok(Some(
            self.efforts_low_to_high()
                .last()
                .map(|value| value.to_string())
                .unwrap_or_else(|| requested.to_string()),
        ))
    }

    /// What to ask for instead once `refused` came back with "unknown
    /// effort": the effort the session has now, else the highest one other
    /// than `refused`. `None` when there is nothing else to try.
    pub fn effort_instead_of(&self, refused: &str) -> Option<&str> {
        if let Some(current) = self.current_value.as_deref()
            && !current.is_empty()
            && current != refused
            && self.choices.iter().any(|choice| choice.value == current)
        {
            return Some(current);
        }
        self.efforts_low_to_high()
            .into_iter()
            .rev()
            .find(|value| *value != refused)
    }

    /// Whether `value` is among the option's choices. An option that lists
    /// none takes what it is given.
    pub fn accepts(&self, value: &str) -> bool {
        self.choices.is_empty() || self.choices.iter().any(|choice| choice.value == value)
    }
}

/// The effort the session asks for, in the option's terms: "auto" and
/// "default" are the provider's default (`""`), anything else a level.
pub fn effort_wanted(requested: &str) -> String {
    match requested.trim() {
        "auto" | "default" => String::new(),
        other => other.to_string(),
    }
}

/// Whether an agent's refusal of an effort means "this model does not take
/// that level". Providers word it differently; any of them means the same
/// thing, and the runner falls back once instead of failing every turn.
pub fn is_unknown_effort(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("unknown reasoning effort")
        || lower.contains("unsupported reasoning effort")
        || lower.contains("unsupported effort")
        || lower.contains("unsupported value")
        || (lower.contains("not supported with the") && lower.contains("model"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn options() -> ConfigOptions {
        ConfigOptions::capture(&json!({"configOptions": [
            {"id": "m", "category": "model", "currentValue": "[\"p\",\"a\"]", "options": [
                {"value": "[\"p\",\"a\"]", "name": "A"},
                {"group": "p2", "name": "P2", "options": [{"value": "[\"p2\",\"b\"]", "name": "B"}]},
                "junk"
            ]},
            {"id": "thought", "category": "thought_level", "currentValue": "high", "options": [
                {"value": "", "name": "Provider default"},
                {"value": "max", "name": "Max"},
                {"value": "high", "name": "High"},
                {"value": "low", "name": "Low"}
            ]}
        ]}))
        .unwrap()
    }

    #[test]
    fn options_are_read_and_grouped_choices_flattened() {
        let options = options();
        assert!(ConfigOptions::capture(&json!({})).is_none());
        let model = options.of_category(MODEL).unwrap();
        assert_eq!(model.id, "m");
        assert_eq!(model.current_value.as_deref(), Some("[\"p\",\"a\"]"));
        assert_eq!(
            model.choices,
            vec![
                Choice {
                    value: "[\"p\",\"a\"]".into(),
                    name: Some("A".into())
                },
                Choice {
                    value: "[\"p2\",\"b\"]".into(),
                    name: Some("B".into())
                }
            ]
        );
        // A fixed id stands in for a category the agent does not state.
        let by_id = ConfigOptions::capture(&json!({"configOptions": [{"id": "model"}]})).unwrap();
        assert_eq!(by_id.of_category(MODEL).unwrap().id, "model");
        assert!(options.of_category("mode").is_none());
    }

    #[test]
    fn an_effort_the_model_does_not_offer_becomes_its_highest_and_default_may_be_no_switch() {
        let stated = options();
        let thought = stated.of_category(THOUGHT_LEVEL).unwrap();
        assert!(thought.is_thought_level());
        assert_eq!(thought.effort_to_ask("high"), Ok(Some("high".to_string())));
        // `max` for a model that has none of it: its highest.
        let lower = ConfigOptions::capture(
            &json!({"configOptions": [{"id": "t", "category": "thought_level", "options": [
                {"value": "high"}, {"value": "low"}
            ]}]}),
        )
        .unwrap();
        let lower = lower.of_category(THOUGHT_LEVEL).unwrap();
        assert_eq!(lower.effort_to_ask("max"), Ok(Some("high".to_string())));
        assert_eq!(lower.effort_to_ask("medium"), Ok(Some("high".to_string())));
        // "default" is no switch: as the old runner flattened them, a blank
        // value is no choice, so the provider's default is never asked for.
        assert_eq!(lower.effort_to_ask(""), Ok(None));
        assert_eq!(
            thought.effort_to_ask(""),
            Ok(None),
            "a blank value is no choice: default is never asked for"
        );
        // An option that lists nothing: asked as it is.
        let bare = ConfigOptions::capture(
            &json!({"configOptions": [{"id": "t", "category": "thought_level"}]}),
        )
        .unwrap();
        assert_eq!(
            bare.of_category(THOUGHT_LEVEL)
                .unwrap()
                .effort_to_ask("max"),
            Err(NoChoices)
        );
    }

    #[test]
    fn a_refused_effort_falls_back_to_the_current_one_else_the_highest_other() {
        let stated = options();
        let thought = stated.of_category(THOUGHT_LEVEL).unwrap();
        assert_eq!(
            thought.effort_instead_of("max"),
            Some("high"),
            "the current one"
        );
        let mut elsewhere = thought.clone();
        elsewhere.current_value = Some("max".into());
        assert_eq!(
            elsewhere.effort_instead_of("max"),
            Some("high"),
            "the highest other"
        );
        elsewhere.choices.retain(|choice| choice.value == "max");
        assert_eq!(
            elsewhere.effort_instead_of("max"),
            None,
            "nothing else to try"
        );
        assert!(thought.accepts("low") && !thought.accepts("medium"));
        // An option that lists none takes what it is given.
        let bare = ConfigOptions::capture(&json!({"configOptions": [{"id": "t"}]}))
            .unwrap()
            .options
            .remove(0);
        assert!(bare.accepts("anything"));
    }

    #[test]
    fn refusals_are_recognized_however_worded() {
        for message in [
            "Invalid params: unknown reasoning effort …: max",
            "Unsupported reasoning effort: max",
            "unsupported effort max",
            "Unsupported value: max is not supported with the deepseek-v4 model",
            "max is not supported with the deepseek model",
        ] {
            assert!(is_unknown_effort(message), "{message}");
        }
        assert!(!is_unknown_effort("session not found"));
    }
}
