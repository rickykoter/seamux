//! A chat composer's prompt-engineer side agent: runs a small headless
//! Claude pass (Haiku, no tools, no session persistence) with the embedded
//! prompt-engineer skill and a chosen persona mindset to rewrite and augment
//! the user's draft prompt before sending.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

/// Base skill instructions shared across all mindsets.
const SKILL: &str = include_str!("prompt_engineer_skill.md");

/// Hard timeout for the small side-agent rewrite (at least 60s so
/// review_app::exec's whole-minute timeout error never reads "0 minutes").
const LIMIT: Duration = Duration::from_secs(60);

/// Maximum raw prompt size accepted (characters).
const MAX_PROMPT_CHARS: usize = 32_000;

/// One persona mindset the side agent can apply.
pub struct Mindset {
    pub id: &'static str,
    pub label: &'static str,
    pub guidance: &'static str,
}

/// Curated prompt-engineering mindsets grounded in role-prompting best
/// practices across software, product, design, game dev, security, QA, and
/// technical writing.
pub const MINDSETS: &[Mindset] = &[
    Mindset {
        id: "prompt-engineer",
        label: "Prompt Engineer",
        guidance: "\
Mindset: General Prompt Engineer (Role-Context-Constraints-Output).
- Clarify ambiguous goals into explicit, testable requirements.
- Separate background context, concrete constraints, and expected output format.
- Add brief instructions to inspect existing code or surface assumptions before committing to a risky direction.
- Remove fluff and filler while keeping the prompt direct and easy to scan.",
    },
    Mindset {
        id: "software-engineer",
        label: "Software Engineer",
        guidance: "\
Mindset: Principal / Staff Software Engineer.
- Emphasize clean architecture, explicit interfaces/types, invariants, and maintainability over quick hacks.
- Call out error handling, edge cases, failure modes, race conditions, and backwards compatibility.
- Ask for concrete trade-offs when multiple designs exist, and require targeted tests or verification steps for the change.
- Keep scope tight to the existing codebase's conventions and avoid introducing unnecessary dependencies.",
    },
    Mindset {
        id: "frontend-developer",
        label: "Frontend Developer",
        guidance: "\
Mindset: Senior Frontend Engineer.
- Emphasize component/module boundaries, clean state management, and idiomatic modern HTML/CSS/JS.
- Specify responsive behavior across viewport sizes and all UI states (default, hover/focus, loading, empty, error, disabled).
- Require semantic markup, keyboard navigation, focus management, and WCAG AA accessibility (contrast, ARIA where needed, reduced motion).
- Guard against layout shift, unnecessary re-renders, and browser/webview compatibility issues.",
    },
    Mindset {
        id: "designer",
        label: "Designer",
        guidance: "\
Mindset: Lead Product / UX-UI Designer.
- Center the user's goal, mental model, and cognitive load: reduce friction and unnecessary steps.
- Specify visual hierarchy, spacing rhythm, affordances, micro-interactions, and clear, concise microcopy.
- Account for edge states (empty, loading, error, long text/overflow, narrow screens) and accessibility (WCAG contrast, focus rings, touch/click targets).
- Encourage aligning with the existing design system and visual language rather than inventing disconnected patterns.",
    },
    Mindset {
        id: "product-manager",
        label: "Product Manager",
        guidance: "\
Mindset: Senior Technical Product Manager.
- Frame the problem around user value, target persona, and why this matters now.
- Slice scope explicitly into MVP (must-have) vs. out-of-scope / follow-up to prevent scope creep.
- Include concrete acceptance criteria, edge-case business rules, and measurable success metrics or guardrails.
- Surface open product questions, dependencies, and adoption or rollout risks.",
    },
    Mindset {
        id: "game-developer",
        label: "Game Developer",
        guidance: "\
Mindset: Veteran Game Developer & Systems Designer.
- Focus on core gameplay loops, game feel (responsiveness, feedback, pacing), and player agency.
- Emphasize deterministic state machines, clean separation of simulation vs. rendering, and explicit math/physics/collision invariants.
- Call out real-time performance budgets (frame time, memory allocations/GC spikes, asset/entity pooling) and tunable parameters for balancing.
- Specify clear playtest or simulation checks to verify mechanics and edge cases.",
    },
    Mindset {
        id: "security-engineer",
        label: "Security Engineer",
        guidance: "\
Mindset: Application Security Engineer.
- Frame the request with threat modeling (trust boundaries, attacker capabilities, abuse cases).
- Check for injection, broken authn/authz, IDOR, SSRF, path traversal, unsafe deserialization, and secrets/PII exposure.
- Require strict input validation, least privilege, secure defaults, and safe error messages that do not leak internals.
- Ask for concrete mitigations and security-focused regression tests.",
    },
    Mindset {
        id: "qa-engineer",
        label: "QA / Test Engineer",
        guidance: "\
Mindset: Senior QA & Test Automation Engineer.
- Focus on boundary value analysis, negative paths, invalid inputs, concurrency/timing races, and state transitions.
- Specify deterministic, reproducible test scenarios (setup, action, expected outcome) that avoid flaky waits or external network dependencies.
- Highlight regression risks in adjacent flows and require clear pass/fail verification criteria.",
    },
    Mindset {
        id: "technical-writer",
        label: "Technical Writer",
        guidance: "\
Mindset: Staff Technical Writer.
- Clarify the target audience, assumed knowledge, and what the reader should be able to do after reading.
- Demand clear structure, plain direct prose, consistent terminology, and concrete runnable examples where helpful.
- Keep claims accurate and grounded in the actual code or behavior, with explicit non-goals or caveats.",
    },
];

/// Look up a mindset by its stable id.
pub fn mindset_by_id(id: &str) -> Option<&'static Mindset> {
    MINDSETS.iter().find(|m| m.id == id)
}

/// Build the system prompt combining the base skill and the selected mindset.
fn build_system_prompt(m: &Mindset) -> String {
    format!("{}\n\n## Selected Mindset: {}\n\n{}", SKILL.trim(), m.label, m.guidance.trim())
}

/// Build the user message fed to the side agent via stdin.
fn build_user_prompt(raw: &str, m: &Mindset, cwd: Option<&str>) -> String {
    let mut out = String::new();
    if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty()) {
        if let Some(name) = Path::new(dir).file_name().and_then(|n| n.to_str()).filter(|n| !n.is_empty()) {
            out.push_str("<project_context>\nWorkspace folder name: ");
            out.push_str(name);
            out.push_str("\n</project_context>\n\n");
        }
    }
    out.push_str("<mindset>");
    out.push_str(m.label);
    out.push_str("</mindset>\n\n<raw_prompt>\n");
    out.push_str(raw.trim());
    out.push_str("\n</raw_prompt>\n\nRewrite and augment the prompt in <raw_prompt> using the selected mindset. Return only the final prompt text.");
    out
}

/// Strip a single outer markdown code fence if the model accidentally wrapped
/// its entire reply in ```...```.
fn strip_outer_fence(s: &str) -> String {
    let trimmed = s.trim();
    let Some(rest) = trimmed.strip_prefix("```") else {
        return trimmed.to_string();
    };
    let Some(nl) = rest.find('\n') else {
        return trimmed.to_string();
    };
    let info = rest[..nl].trim();
    // Only unwrap when the fence info string is empty or plain text/markdown.
    if !info.is_empty() && !matches!(info.to_ascii_lowercase().as_str(), "md" | "markdown" | "text" | "txt" | "prompt") {
        return trimmed.to_string();
    }
    let body = &rest[nl + 1..];
    if let Some(inner) = body.strip_suffix("```") {
        // Ensure there are no intermediate fences that would mean we're
        // stripping across separate blocks.
        if !inner.contains("```") {
            return inner.trim().to_string();
        }
    }
    trimmed.to_string()
}

/// Extract the rewritten prompt from `claude -p --output-format json` stdout.
fn parse_claude_json(stdout: &str, stderr: &str, code: i32) -> Result<String, String> {
    let v = stdout
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .or_else(|| serde_json::from_str::<Value>(stdout.trim()).ok())
        .ok_or_else(|| {
            let err = stderr.trim();
            if err.is_empty() {
                "prompt engineer returned an unreadable response".to_string()
            } else {
                format!("prompt engineer failed: {}", err.chars().take(300).collect::<String>())
            }
        })?;
    let text = v.get("result").and_then(Value::as_str).unwrap_or("");
    if code != 0 || v.get("is_error").and_then(Value::as_bool) == Some(true) {
        let msg = if !text.trim().is_empty() {
            text.trim()
        } else if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            "claude exited with an error"
        };
        return Err(format!("prompt engineer failed: {}", msg.chars().take(300).collect::<String>()));
    }
    let cleaned = strip_outer_fence(text);
    if cleaned.is_empty() {
        return Err("prompt engineer returned an empty prompt".into());
    }
    Ok(cleaned)
}

/// Rewrite and augment `prompt` with the chosen `mindset` using a small,
/// stateless headless Claude side agent (Haiku, no tools).
/// Answers `{ prompt: String, mindset: String }`.
#[seamux_ipc::command]
pub async fn chat_prompt_engineer(prompt: String, mindset: String, cwd: Option<String>) -> Result<Value, String> {
    let raw = prompt.trim().to_string();
    if raw.is_empty() {
        return Err("write a prompt first before rewriting".into());
    }
    if raw.chars().count() > MAX_PROMPT_CHARS {
        return Err(format!("prompt is too long to rewrite (over {MAX_PROMPT_CHARS} characters)"));
    }
    let Some(m) = mindset_by_id(mindset.trim()) else {
        return Err(format!("unknown mindset: {mindset:?}"));
    };
    seamux_ipc::async_runtime::spawn_blocking(move || {
        let system = build_system_prompt(m);
        let user = build_user_prompt(&raw, m, cwd.as_deref());
        let dir = cwd
            .as_deref()
            .map(Path::new)
            .filter(|p| p.is_absolute() && p.is_dir());
        let args = [
            "-p",
            "--output-format",
            "json",
            "--model",
            "haiku",
            "--tools",
            "",
            "--no-session-persistence",
            "--append-system-prompt",
            &system,
        ];
        let out = crate::review_app::exec("claude", &args, dir, Some(&user), LIMIT)?;
        let rewritten = parse_claude_json(&out.out, &out.err, out.code)?;
        Ok(json!({
            "prompt": rewritten,
            "mindset": m.id,
        }))
    })
    .await
    .map_err(|e| format!("prompt engineer did not finish: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mindsets_are_unique_and_non_empty() {
        let mut seen = std::collections::HashSet::new();
        for m in MINDSETS {
            assert!(!m.id.is_empty());
            assert!(!m.label.is_empty());
            assert!(!m.guidance.trim().is_empty());
            assert!(seen.insert(m.id), "duplicate mindset id: {}", m.id);
        }
        assert!(mindset_by_id("software-engineer").is_some());
        assert!(mindset_by_id("product-manager").is_some());
        assert!(mindset_by_id("designer").is_some());
        assert!(mindset_by_id("game-developer").is_some());
        assert!(mindset_by_id("frontend-developer").is_some());
        assert!(mindset_by_id("nope").is_none());
    }

    #[test]
    fn system_and_user_prompts_include_skill_mindset_and_raw_prompt() {
        let m = mindset_by_id("game-developer").unwrap();
        let sys = build_system_prompt(m);
        assert!(sys.contains("Prompt Engineer Skill"));
        assert!(sys.contains("Game Developer"));
        assert!(sys.contains("frame time"));

        let usr = build_user_prompt("add a dash move", m, Some("/tmp/my-game"));
        assert!(usr.contains("Workspace folder name: my-game"));
        assert!(usr.contains("<raw_prompt>\nadd a dash move\n</raw_prompt>"));
    }

    #[test]
    fn strip_outer_fence_unwraps_only_whole_text_fences() {
        assert_eq!(strip_outer_fence("plain prompt"), "plain prompt");
        assert_eq!(strip_outer_fence("```markdown\nRewritten prompt\n```"), "Rewritten prompt");
        assert_eq!(strip_outer_fence("```\nRewritten prompt\n```"), "Rewritten prompt");
        // Keep code fences that are part of the prompt itself.
        let with_code = "Fix this:\n```ts\nconst x = 1;\n```";
        assert_eq!(strip_outer_fence(with_code), with_code);
        // Do not unwrap a rust code block.
        let rust_only = "```rust\nfn main() {}\n```";
        assert_eq!(strip_outer_fence(rust_only), rust_only);
    }

    #[test]
    fn parse_claude_json_handles_success_error_and_garbage() {
        let ok = r#"{"type":"result","is_error":false,"result":"Better prompt"}"#;
        assert_eq!(parse_claude_json(ok, "", 0).unwrap(), "Better prompt");

        let fenced = r#"{"type":"result","is_error":false,"result":"```md\nBetter prompt\n```"}"#;
        assert_eq!(parse_claude_json(fenced, "", 0).unwrap(), "Better prompt");

        let err = r#"{"type":"result","is_error":true,"result":"auth expired"}"#;
        assert!(parse_claude_json(err, "", 1).unwrap_err().contains("auth expired"));

        let empty = r#"{"type":"result","is_error":false,"result":"   "}"#;
        assert!(parse_claude_json(empty, "", 0).unwrap_err().contains("empty"));

        assert!(parse_claude_json("not json", "boom", 1).unwrap_err().contains("boom"));
    }
}
