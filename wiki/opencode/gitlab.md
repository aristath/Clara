# GitLab

Use OpenCode in GitLab issues and merge requests. Runs on GitLab runners.

## GitLab CI

OpenCode works in a regular GitLab pipeline as a [CI component](https://docs.gitlab.com/ee/ci/components/).

### Community Component

[nagyv/gitlab-opencode](https://gitlab.com/nagyv/gitlab-opencode):

```yaml
include:
  - component: $CI_SERVER_FQDN/nagyv/gitlab-opencode/opencode@2
    inputs:
      config_dir: ${CI_PROJECT_DIR}/opencode-config
      auth_json: $OPENCODE_AUTH_JSON
      command: optional-custom-command
      message: "Your prompt here"
```

### Setup

1. Store OpenCode auth JSON as File-type CI variable (Settings → CI/CD → Variables, mark "Masked and hidden")
2. Add the CI component to `.gitlab-ci.yml`

### Features

- Custom config per job (`config_dir` input)
- Minimal setup
- Flexible inputs

## GitLab Duo

Mention `@opencode` in comments. Requires Premium or Ultimate GitLab subscription.

### Setup

OpenCode runs in GitLab CI/CD pipeline. See [GitLab docs](https://docs.gitlab.com/user/duo_agent_platform/agent_assistant/) for detailed instructions.

Requires:
1. GitLab environment configured
2. CI/CD set up
3. AI model provider API key
4. Service account created
5. CI/CD variables configured
6. Flow config file

### Flow Config Example

```yaml
image: node:22-slim
commands:
  - echo "Installing opencode"
  - npm install --global opencode-ai
  - echo "Installing glab"
  - export GITLAB_TOKEN=$GITLAB_TOKEN_OPENCODE
  - apt-get update --quiet && apt-get install --yes curl wget gpg git
  - echo "Configuring glab"
  - echo "Creating OpenCode auth configuration"
  - mkdir --parents ~/.local/share/opencode
  - |
    cat > ~/.local/share/opencode/auth.json << EOF
    {
      "anthropic": { "type": "api", "key": "$ANTHROPIC_API_KEY" }
    }
    EOF
  - echo "Configuring git"
  - git config --global user.email "opencode@gitlab.com"
  - git config --global user.name "OpenCode"
  - echo "Running OpenCode"
  - |
    opencode run "
    You are an AI assistant helping with GitLab operations.
    Context: $AI_FLOW_CONTEXT
    Task: $AI_FLOW_INPUT
    Event: $AI_FLOW_EVENT
    Please use the glab CLI to access data from GitLab.
    "
  - git checkout --branch $CI_WORKLOAD_REF origin/$CI_WORKLOAD_REF
  - |
    if ! git diff --quiet || ! git diff --cached --quiet; then
      git add .
      git commit --message "Codex changes"
      git push https://gitlab-ci-token:$GITLAB_TOKEN@$GITLAB_HOST/$CI_PROJECT_PATH.git $CI_WORKLOAD_REF
    fi
variables:
  - ANTHROPIC_API_KEY
  - GITLAB_TOKEN_OPENCODE
  - GITLAB_HOST
```

## Examples

- **Explain an issue**: `@opencode explain this issue`
- **Fix an issue**: `@opencode fix this` — creates branch and MR
- **Review MRs**: `@opencode review this merge request`

> Note: Trigger phrase can be customized (default: `@opencode`).
