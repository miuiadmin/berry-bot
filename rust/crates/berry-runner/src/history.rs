//! The conversation a prompt carries for the agent's context. When an agent
//! is to begin a native session of its own in the middle of a conversation —
//! after a fork, or a rewind back to a message — the hub states the turns
//! the session kept before the prompt, and the runner puts them before the
//! prompt's text: as what was said, not as a request to answer. An agent
//! that resumes its own session carries no history (it knows it).

use berry_protocol::PromptHistory;

/// The prompt with the conversation before it.
pub fn with_history(prompt: &str, history: &[PromptHistory]) -> String {
    if history.is_empty() {
        return prompt.to_string();
    }
    let mut said = String::with_capacity(history.len() * 64 + prompt.len());
    for message in history {
        let who = if message.role == "assistant" {
            "assistant"
        } else {
            "user"
        };
        said.push_str(who);
        said.push_str(": ");
        said.push_str(message.text.trim());
        said.push('\n');
    }
    format!(
        "The conversation so far, for context — it is not a request to answer to:\n\
         <conversation>\n{said}</conversation>\n\n\
         Now the request:\n{prompt}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_conversation_precedes_the_prompt() {
        let history = vec![
            PromptHistory {
                role: "user".into(),
                text: "fix the login".into(),
            },
            PromptHistory {
                role: "assistant".into(),
                text: "Done.".into(),
            },
        ];
        let prompt = with_history("now the logout", &history);
        assert!(prompt.starts_with("The conversation so far"));
        assert!(
            prompt
                .contains("<conversation>\nuser: fix the login\nassistant: Done.\n</conversation>")
        );
        assert!(prompt.ends_with("Now the request:\nnow the logout"));
        assert_eq!(with_history("plain", &[]), "plain");
    }
}
