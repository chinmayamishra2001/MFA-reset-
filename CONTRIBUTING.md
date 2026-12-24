# Contributing

This is a private, proprietary project. Changes are made by authorised team members only.

## Workflow

1. Create a branch from `main`: `git checkout -b feature/<short-name>` or `fix/<short-name>`.
2. Make the change. Keep the existing behaviour unless the change is meant to alter it. Freshservice, Dataverse and the MFA reset flow depend on the current responses.
3. Run the tests: `npm test`. All tests must pass.
4. Add or update tests for the changed behaviour (in `test/`, using `node:test`).
5. Update the documentation in `docs/` and `.env.example` if you add or change a setting.
6. Commit with a clear message (see below), push, and open a pull request for review.

## Commit messages

Use the form `type: short summary`, for example:

```
fix: keep reply matching working when Dataverse is unreachable
feat: add configurable daily rate limit
docs: describe outbox retry rules
```

Types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`.

## Rules

- **Never commit secrets** (`.env`, keys, passwords, signed Power Automate URLs, certificates) or runtime data (`logs/`, `data/`, `.wwebjs_auth/`). Check `git status` and `git diff --cached` before every commit.
- Do not log personal data or secret values. Use `maskPhone()` and the logger's redaction.
- A retry must never be able to send the same write or notification twice (see `src/utils/resilientHttp.js` and `src/utils/outbox.js`).
- Do not change the API response format without agreeing it with the Freshservice workflow owner.
- Test on a non-production WhatsApp account where possible.

## Code style

- CommonJS modules, 4-space indentation, double quotes.
- Configuration through `process.env` with a safe default, documented in `.env.example`.
- Keep modules small and focused, following the layout in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
