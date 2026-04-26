# Enterprise

For organizations ensuring code and data never leave their infrastructure.

## Trial

OpenCode is open source and does not store code or context data. All processing happens locally or through direct API calls to your AI provider.

### Data Handling

- OpenCode does not store code or context data
- Processing happens locally or via direct API calls to your AI provider
- Only caveat: optional `/share` feature sends data to opencode.ai

Disable sharing:
```json
{ "share": "disabled" }
```

### Code Ownership

You own all code produced by OpenCode. No licensing restrictions.

## Pricing

Per-seat model. No token charges if you have your own LLM gateway. Contact [contact@anoma.ly](mailto:contact@anoma.ly).

## Deployment Features

### Central Config

Single centralized config for the entire organization, integrating with SSO and ensuring all users access only the internal AI gateway.

### SSO Integration

OpenCode integrates with organization's SSO provider for authentication, obtaining credentials for internal AI gateway through existing identity management.

### Internal AI Gateway

Configure OpenCode to use only the internal AI gateway. Disable all other AI providers.

### Self-Hosting

Self-host share pages on your infrastructure (on roadmap). Contact [contact@anoma.ly](mailto:contact@anoma.ly).

## Private NPM Registry

OpenCode supports private npm registries through Bun's `.npmrc` file:

```bash
npm login --registry=https://your-company.jfrog.io/api/npm/npm-virtual/
```

Or manually configure `~/.npmrc`:

```
registry=https://your-company.jfrog.io/api/npm/npm-virtual/
//your-company.jfrog.io/api/npm/npm-virtual/:_authToken=${NPM_AUTH_TOKEN}
```

Must be logged in before running OpenCode.

## FAQ

**What is OpenCode Enterprise?**
For organizations ensuring code and data never leave their infrastructure via centralized config, SSO, and internal AI gateway.

**How to get started?**
Start with an internal trial. Contact [contact@anoma.ly](mailto:contact@anoma.ly) for pricing.

**How does pricing work?**
Per-seat pricing. No token charges with your own LLM gateway.

**Is data secure?**
Yes. OpenCode does not store code or context data. All processing is local or via direct API calls.

**Can we use our own private NPM registry?**
Yes, through Bun's native `.npmrc` support.
