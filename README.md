# prince-gemini-pr-review-workflow

[![Lint workflows](https://github.com/princelundgren/prince-gemini-pr-review-workflow/actions/workflows/lint.yml/badge.svg)](https://github.com/princelundgren/prince-gemini-pr-review-workflow/actions/workflows/lint.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A GitHub Actions workflow and composite action that reviews pull requests across
configured Antigravity models (by default `gemini-4-neon-xhigh,gemini-4-carbon-high`; comma-separated multi-model
lists run in parallel and merge into one review) using
the same review checklist as [`prince-claude-pr-review-workflow`](https://github.com/princelundgren/prince-claude-pr-review-workflow)
and posts one combined comment review (`## AI review of <sha>`) listing the models used.

## How to call

Call the workflow from a pull request workflow of your own, granting `id-token: write` and passing
`CI_SECRETS_AWS_ACCOUNT`. It reviews each ready pull request push from the maintainer by reading
`GEMINI_DISPATCH_TOKEN` and `GEMINI_DISPATCH_REPO` from Parameter Store (`/ci/gemini`) and sending
a `repository_dispatch` (`public-gemini-review`) event to an external review runner. Callers that
prefer opt-in reviews per pull request can
create a `gemini-review` label and trigger on `types: [labeled]` instead, adding
`github.event.label.name != 'gemini-review' ||` to the `concurrency.group` check so unrelated labels
don't cancel an in-progress review (the workflow removes `gemini-review` after the run):

```yaml
name: Gemini review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions: {}

# An event from anyone but the maintainer gets a group of its own, so it can't cancel or hold back
# a review: the called job skips it.
concurrency:
  group: gemini-review-${{ github.event.pull_request.number }}${{ github.event.sender.id != 4346800 && format('-{0}', github.run_id) || '' }}
  cancel-in-progress: true

jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    uses: princelundgren/prince-gemini-pr-review-workflow/.github/workflows/gemini-review.yml@v1
    secrets:
      CI_SECRETS_AWS_ACCOUNT: ${{ secrets.CI_SECRETS_AWS_ACCOUNT }}
```

It runs beside the Claude review and needs the `CI_SECRETS_AWS_ACCOUNT` secret and a reader role
that trusts the calling repository.

### Private repositories, through Antigravity CLI

A private repository can run the review action itself with `call: antigravity`, on a self-hosted
macOS runner whose user has signed Antigravity CLI (`agy`) in from the desktop, so the review is
paid by that user's subscription and reads no key.

Sign `agy` in with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` (required for the default multi-model
configuration, or whenever running multiple models in parallel). When
`~/.gemini/antigravity-cli/antigravity-oauth-token` exists, it takes precedence over the login
keychain: each model gets its own `0600` copy (removed on step exit) and the keychain is not
linked, avoiding macOS Keychain write races during OAuth token refresh.

```yaml
name: Gemini review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions: {}

concurrency:
  group: gemini-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    # A person's ready pull request from a branch here; bots' pull requests stay off the runner.
    if: >-
      github.event.pull_request.draft == false
      && github.event.pull_request.head.repo.full_name == github.repository
      && github.event.pull_request.user.type == 'User'
    runs-on: [self-hosted, gemini-review]
    timeout-minutes: 20
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: princelundgren/prince-gemini-pr-review-workflow/.github/actions/review@v1
        with:
          call: antigravity
```

agy runs with a home directory of its own that holds only the review's settings, an agent whose
one tool is `finish`, and either a copy of the runner's file-based OAuth token or a symlink to
`Library/Keychains`. `finish` returns the answer in the schema the API call uses (`--json-schema`).
agy still offers it `manage_task`, but any other tool step fails the run before anything is posted,
as does a start without the review's settings and agent.

The runner runs as its user, with that user's keys and signed-in sessions, and under `pull_request`
the workflow is the branch's own: anyone who can push a branch, people, apps and bots alike, can run
their own steps on it. So, before registering one:

- Register it to the one repository, or to a runner group that only selected private repositories
  can use.
- Keep "Run workflows from fork pull requests" off for those repositories.
- Install it outside any git repository: agy loads agent files from every folder up to a
  repository's root, and the action refuses to run there.

## License

[MIT](LICENSE)
