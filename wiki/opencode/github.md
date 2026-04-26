# GitHub

Use OpenCode in GitHub issues and pull requests. Mention `/opencode` or `/oc` in comments.

## Features

- **Triage issues**: Ask OpenCode to explain an issue
- **Fix and implement**: OpenCode creates a new branch and submits a PR
- **Secure**: Runs inside GitHub Actions runners

## Installation

```bash
opencode github install
```

Walks through GitHub app installation, workflow creation, and secrets setup.

## Manual Setup

### 1. Install GitHub App

Install [opencode-agent](https://github.com/apps/opencode-agent) on the target repository.

### 2. Add Workflow

`.github/workflows/opencode.yml`:

```yaml
name: opencode
on:
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]
jobs:
  opencode:
    if: |
      contains(github.event.comment.body, '/oc') ||
      contains(github.event.comment.body, '/opencode')
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 1
          persist-credentials: false
      - uses: anomalyco/opencode/github@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          model: anthropic/claude-sonnet-4-20250514
```

### 3. Store API Keys in Secrets

Add API keys under **Settings** → **Secrets and variables** → **Actions**.

## Configuration

| Option | Required | Description |
|--------|----------|-------------|
| `model` | Yes | Model ID (`provider/model`) |
| `agent` | No | Primary agent name. Falls back to `default_agent` or `"build"` |
| `share` | No | Share sessions (default: `true` for public repos) |
| `prompt` | No | Custom prompt to override default behavior |
| `token` | No | GitHub PAT for operations. Defaults to app installation token |

### Using GITHUB_TOKEN

Without the GitHub App, use the runner's built-in `GITHUB_TOKEN`:

```yaml
permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
```

## Supported Events

| Event | Trigger | Details |
|-------|---------|---------|
| `issue_comment` | Comment on issue or PR | Mention `/opencode` or `/oc` |
| `pull_request_review_comment` | Comment on PR code lines | File path, line numbers, diff context |
| `issues` | Issue opened/edited | Requires `prompt` input |
| `pull_request` | PR opened/updated | Auto-reviews if no `prompt` given |
| `schedule` | Cron | Requires `prompt` input |
| `workflow_dispatch` | Manual trigger | Requires `prompt` input |

### Schedule Example

```yaml
name: Scheduled OpenCode Task
on:
  schedule:
    - cron: "0 9 * * 1"
jobs:
  opencode:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: write
      pull-requests: write
      issues: write
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: anomalyco/opencode/github@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          model: anthropic/claude-sonnet-4-20250514
          prompt: |
            Review the codebase for TODO comments and create a summary.
```

### PR Review Example

```yaml
name: opencode-review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: read
      pull-requests: read
      issues: read
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: anomalyco/opencode/github@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        with:
          model: anthropic/claude-sonnet-4-20250514
          use_github_token: true
          prompt: |
            Review this pull request:
            - Check for code quality issues
            - Look for potential bugs
            - Suggest improvements
```

### Issue Triage Example

```yaml
name: Issue Triage
on:
  issues:
    types: [opened]
jobs:
  triage:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: write
      pull-requests: write
      issues: write
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: anomalyco/opencode/github@latest
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          model: anthropic/claude-sonnet-4-20250514
          prompt: |
            Review this issue. If there's a clear fix or relevant docs:
            - Provide documentation links
            - Add error handling guidance
```

## Examples

- **Explain an issue**: `/opencode explain this issue`
- **Fix an issue**: `/opencode fix this` — creates branch and PR
- **Review PRs**: `Delete the attachment from S3 when the note is removed /oc`
- **Review specific code lines**: Comment on code lines in PR's "Files" tab with `/oc add error handling here`
