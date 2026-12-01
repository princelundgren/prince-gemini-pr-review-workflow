# prince-gemini-pr-review-workflow

[![Lint workflows](https://github.com/princelundgren/prince-gemini-pr-review-workflow/actions/workflows/lint.yml/badge.svg)](https://github.com/princelundgren/prince-gemini-pr-review-workflow/actions/workflows/lint.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A GitHub Actions workflow in which Gemini reviews a pull request with the same prompt as
[`prince-claude-pr-review-workflow`](https://github.com/princelundgren/prince-claude-pr-review-workflow)
and posts one comment review.

## How to call

Call the workflow from a pull request workflow of your own, granting `id-token: write` and passing
`CI_SECRETS_AWS_ACCOUNT`. It reviews a pull request when the maintainer adds the `gemini-review`
label, which the repository needs, then takes the label off; adding it again reviews the new head:

```yaml
name: Gemini review

on:
  pull_request:
    types: [labeled]

permissions: {}

# Any other label, or this one from anyone but the maintainer, gets a group of its own, so it can't
# cancel or hold back a review: the called job skips it.
concurrency:
  group: gemini-review-${{ github.event.pull_request.number }}${{ (github.event.label.name != 'gemini-review' || github.event.sender.id != 4346800) && format('-{0}', github.run_id) || '' }}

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

## License

[MIT](LICENSE)
