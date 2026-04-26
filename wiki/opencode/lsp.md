# LSP Servers

OpenCode integrates with Language Server Protocol (LSP) servers to provide code intelligence to the LLM via diagnostics.

## Built-in LSP Servers

| LSP Server | Extensions | Requirements |
|------------|------------|--------------|
| astro | .astro | Auto-installs for Astro projects |
| bash | .sh, .bash, .zsh, .ksh | Auto-installs bash-language-server |
| clangd | .c, .cpp, .cc, .cxx, .c++, .h, .hpp, .hh, .hxx, .h++ | Auto-installs for C/C++ projects |
| csharp | .cs, .csx | `.NET SDK` installed |
| clojure-lsp | .clj, .cljs, .cljc, .edn | `clojure-lsp` command |
| dart | .dart | `dart` command |
| deno | .ts, .tsx, .js, .jsx, .mjs | `deno` command (auto-detects deno.json/deno.jsonc) |
| elixir-ls | .ex, .exs | `elixir` command |
| eslint | .ts, .tsx, .js, .jsx, .mjs, .cjs, .mts, .cts, .vue | `eslint` dependency |
| fsharp | .fs, .fsi, .fsx, .fsscript | `.NET SDK` installed |
| gleam | .gleam | `gleam` command |
| gopls | .go | `go` command |
| hls | .hs, .lhs | `haskell-language-server-wrapper` command |
| jdtls | .java | `Java SDK 21+` installed |
| julials | .jl | `julia` and `LanguageServer.jl` installed |
| kotlin-ls | .kt, .kts | Auto-installs for Kotlin projects |
| lua-ls | .lua | Auto-installs for Lua projects |
| nixd | .nix | `nixd` command |
| ocaml-lsp | .ml, .mli | `ocamllsp` command |
| oxlint | .ts, .tsx, .js, .jsx, .mjs, .cjs, .mts, .cts, .vue, .astro, .svelte | `oxlint` dependency |
| php intelephense | .php | Auto-installs for PHP projects |
| prisma | .prisma | `prisma` command |
| pyright | .py, .pyi | `pyright` dependency |
| razor | .razor, .cshtml | `.NET SDK` + VS Code C# extension |
| ruby-lsp (rubocop) | .rb, .rake, .gemspec, .ru | `ruby` and `gem` commands |
| rust | .rs | `rust-analyzer` command |
| sourcekit-lsp | .swift, .objc, .objcpp | `swift` installed (`xcode` on macOS) |
| svelte | .svelte | Auto-installs for Svelte projects |
| terraform | .tf, .tfvars | Auto-installs from GitHub releases |
| tinymist | .typ, .typc | Auto-installs from GitHub releases |
| typescript | .ts, .tsx, .js, .jsx, .mjs, .cjs, .mts, .cts | `typescript` dependency |
| vue | .vue | Auto-installs for Vue projects |
| yaml-ls | .yaml, .yml | Auto-installs Red Hat yaml-language-server |
| zls | .zig, .zon | `zig` command |

Auto-enabled when file extensions are detected and requirements are met.

Disable auto-download: `OPENCODE_DISABLE_LSP_DOWNLOAD=true`

## Configuration

```json
{ "lsp": {} }
```

### Options per LSP server

| Property | Type | Description |
|----------|------|-------------|
| `disabled` | boolean | Set to `true` to disable |
| `command` | string[] | Command to start the LSP server |
| `extensions` | string[] | File extensions to handle |
| `env` | object | Environment variables |
| `initialization` | object | Initialization options for the LSP server |

### Environment Variables

```json
{ "lsp": { "rust": { "env": { "RUST_LOG": "debug" } } } }
```

### Initialization Options

```json
{
  "lsp": {
    "typescript": {
      "initialization": {
        "preferences": { "importModuleSpecifierPreference": "relative" }
      }
    }
  }
}
```

### Disable All LSP Servers

```json
{ "lsp": false }
```

### Disable Specific LSP Server

```json
{ "lsp": { "typescript": { "disabled": true } } }
```

### Custom LSP Server

```json
{
  "lsp": {
    "custom-lsp": {
      "command": ["custom-lsp-server", "--stdio"],
      "extensions": [".custom"]
    }
  }
}
```

## PHP Intelephense License

Place license key in:
- macOS/Linux: `$HOME/intelephense/license.txt`
- Windows: `%USERPROFILE%/intelephense/license.txt`

File should contain only the license key.
