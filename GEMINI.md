# Agent Rules

## Commit Message Preferences
When the user asks for a commit message:
- **Generate text only:** Output the commit message for the user to copy and paste — do **not** run any git commands.
- **Format:** Use `<type>(<module-or-scope>): <short summary>` where `<type>` is `feat`, `fix`, or `enhancement`, followed by concise `- ` bullet points describing each task/change.
- **Task-focused:** Describe only the actual feature/fix changes; exclude build artifacts or generated files (e.g., `mix-manifest.json`, compiled `app.js`, etc.).
- **Simple & non-technical:** Keep wording clear, direct, and easy for non-technical readers to understand; avoid unnecessary technical jargon, file names, or low-level implementation details.
