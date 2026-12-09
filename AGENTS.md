# Project Instructions

## Git & Version Control

- **No push without approval:** Never run `git push` (or force-push, delete remote branches, or rewrite shared history) without explicit user approval.
- **Keep commits atomic:** Stage and commit one logical change at a time. Review `git status` and `git diff` before committing.
- **Protect sensitive files:** Never commit secrets, API keys, credentials, `.env` files, or OS/editor clutter (e.g., `.DS_Store`).

## Public Repository Cleanliness & Hygiene

This is a public repository. Keep every commit, test fixture, doc, and script free of personal or machine-specific data:

- **No personal identifiers or hardcoded local paths:** Never hardcode local usernames, absolute home-directory paths (e.g., `/Users/<user>/...`, `/home/<user>/...`, `C:\Users\<user>\...`), personal email addresses, machine hostnames, or references to unrelated private/local projects in code, tests, scripts, docs, specs, plans, or GitHub issues and comments. Use generic placeholder paths (e.g., `/workspace/acp-agy`), `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`, or runtime resolution (`os.homedir()`, `os.tmpdir()`).
- **No secrets, build outputs, or scratch clutter:** Never commit credentials, OAuth tokens, logs (`*.log`), coverage outputs, screenshots, `dist/`, temporary worktrees, or local tool directories (`.claude/`, `.playwright-mcp/`, `.DS_Store`). Update `.gitignore` whenever new local/generated artifacts are introduced.
- **Portable scripts & paths:** Avoid hardcoding OS-specific paths (such as macOS-only caches) without cross-platform fallbacks or environment-variable overrides.
- **Keep public docs & manifests in sync:** Whenever built-in providers, MCP tools, configuration paths, or user-visible behavior change, update `README.md`, `plugin.json`, `package.json`, and `CHANGELOG.md`.
- **Pre-commit hygiene check:** Review `git status` and `git diff --cached` before committing to ensure no personal identifiers, absolute local paths, secrets, or stray untracked files slip in.

## Commit Message Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional scope>): <short imperative summary>
```

- **Types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`
- **Subject line:** Imperative mood ("add", "fix", "update"), lowercase, no trailing period, ideally 50–72 characters.
- **Body (when needed):** Leave a blank line after the subject and explain *why* the change was made, not just *what* changed.
- **Issue references:** Reference the tracked GitHub issue (`Fixes #<id>` or `Refs #<id>`) in the subject or footer.
- **Breaking changes:** Append `!` after the type/scope (e.g., `feat!: ...`) or include a `BREAKING CHANGE:` footer.

## Issue-Driven Workflow (GitHub Issues)

All bugs, audits, performance issues, and feature requests live in **GitHub Issues** (`prof-slop/acp-agy`), managed via `scripts/gh-issues.mjs` (or `npm run issues -- <cmd>`):

```bash
node scripts/gh-issues.mjs list [--label P0] [--state open|closed|all]
node scripts/gh-issues.mjs view <number>
node scripts/gh-issues.mjs create --title "..." --body "..." --labels "bug,P0,server"
node scripts/gh-issues.mjs comment <number> --body "..."
node scripts/gh-issues.mjs close <number> --commit <sha> --note "..."
```

- **Track before fixing:** Every bug or improvement must correspond to a GitHub issue. If none exists yet, create one first with appropriate priority (`P0`, `P1`, `P2`) and area (`server`, `ui`, `perf`, `security`, `bug`, `enhancement`) labels.
- **Close with evidence:** After fixing and verifying an issue, close it with `scripts/gh-issues.mjs close <id> --commit <sha> --note "<verification summary>"`.

## Documentation Commit After Every Fix (Mandatory)

Every bug fix or behavior change requires **two atomic commits in order**:

1. **Code & test commit:** `fix(<scope>): <summary> (Fixes #<id>)` — includes the reproducing regression test (TDD) and minimal code change.
2. **Documentation commit:** `docs: document fix for #<id> in changelog` — immediately updates `CHANGELOG.md` under `## [Unreleased]` (linking `#<id>` and the fix summary), plus `README.md` whenever user-visible behavior, tool contracts, configuration, or architecture changed.

Do not fold unrelated code changes into documentation commits, and do not skip the documentation commit after a fix.

## Verification

- Before committing any code change or closing an issue, run:
  ```bash
  npm run build && npx tsc --noEmit && npm test
  ```
- Keep the distributable plugin bundle under 2 MiB, including `dist/app.html` and excluding development tests, separately installed dependencies, and local artifacts.
- Confirm `dist/app.html` stays self-contained and at most 1 MiB, `tsc --noEmit` exits with 0 errors, and all tests pass.
- Run browser testing (`npm run dogfood:e2e`, or Playwright MCP against `npm run dogfood:ui`) in a visible (headed) browser — never headless — so the run can be watched live, and close the browser when the test finishes.
- After modifying server or UI code for a locally linked plugin (`~/.gemini/config/plugins/acp-agy`), rebuild `dist/app.html` (`npm run build`) and note when `acp-agy_acp_panel` should be restarted in Antigravity's Customizations tab.
