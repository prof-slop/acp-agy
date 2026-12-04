# Project Instructions

## Git & Version Control

- **No push without approval:** Never run `git push` (or force-push, delete remote branches, or rewrite shared history) without explicit user approval.
- **Keep commits atomic:** Stage and commit one logical change at a time. Review `git status` and `git diff` before committing.
- **Protect sensitive files:** Never commit secrets, API keys, credentials, `.env` files, or OS/editor clutter (e.g., `.DS_Store`).

## Commit Message Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional scope>): <short imperative summary>
```

- **Types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`
- **Subject line:** Imperative mood ("add", "fix", "update"), lowercase, no trailing period, ideally 50–72 characters.
- **Body (when needed):** Leave a blank line after the subject and explain *why* the change was made, not just *what* changed.
- **Breaking changes:** Append `!` after the type/scope (e.g., `feat!: ...`) or include a `BREAKING CHANGE:` footer.

## Verification

- Verify changes (tests, linters, or builds, once present) before committing or claiming work is complete.
