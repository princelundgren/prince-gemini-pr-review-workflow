# prince-gemini-pr-review-workflow — instructions for agents

This repository is public: everything in it, its commits and its pull requests are public. Write
nothing about the maintainer's own machines, accounts, private repositories or employer.

- **Tests:** `npm ci && node --test && npx tsc --noEmit -p .`
- **The prompt's shared sections** come from `review-prompt.md` in
  `princelundgren/prince-claude-pr-review-workflow`, at a pinned commit SHA.
- **The review lives in the `review` action**: `gemini-review.yml` dispatches public pull requests
  to an external review runner, and private repositories run `.github/actions/review` directly with
  `call: antigravity` (defaulting to `gemini-4-neon-xhigh,gemini-4-carbon-high` via Antigravity
  CLI, configurable as a single model or comma-separated multi-model list). Pull requests merge with
  a merge commit.
- **Lint** with `actionlint`, and shellcheck the action's `run:` blocks and
  `.github/actions/review/*.sh` as `lint.yml` does, since actionlint skips a composite action's
  steps.
