# Formatters

OpenCode auto-formats files after writes/edits using language-specific formatters.

## Built-in Formatters

| Formatter | Extensions | Requirements |
|-----------|------------|--------------|
| air | .R | `air` command |
| biome | .js, .jsx, .ts, .tsx, .html, .css, .md, .json, .yaml+ | `biome.json(c)` config |
| cargofmt | .rs | `cargo fmt` |
| clang-format | .c, .cpp, .h, .hpp, .ino+ | `.clang-format` config |
| cljfmt | .clj, .cljs, .cljc, .edn | `cljfmt` command |
| dart | .dart | `dart` command |
| dfmt | .d | `dfmt` command |
| gleam | .gleam | `gleam` command |
| gofmt | .go | `gofmt` command |
| htmlbeautifier | .erb, .html.erb | `htmlbeautifier` command |
| ktlint | .kt, .kts | `ktlint` command |
| mix | .ex, .exs, .eex, .heex, .leex, .neex, .sface | `mix` command |
| nixfmt | .nix | `nixfmt` command |
| ocamlformat | .ml, .mli | `ocamlformat` + `.ocamlformat` config |
| ormolu | .hs | `ormolu` command |
| oxfmt (experimental) | .js, .jsx, .ts, .tsx | `oxfmt` in `package.json` + `OPENCODE_EXPERIMENTAL_OXFMT=true` |
| pint | .php | `laravel/pint` in `composer.json` |
| prettier | .js, .jsx, .ts, .tsx, .html, .css, .md, .json, .yaml+ | `prettier` in `package.json` |
| rubocop | .rb, .rake, .gemspec, .ru | `rubocop` command |
| ruff | .py, .pyi | `ruff` command with config |
| rustfmt | .rs | `rustfmt` command |
| shfmt | .sh, .bash | `shfmt` command |
| standardrb | .rb, .rake, .gemspec, .ru | `standardrb` command |
| terraform | .tf, .tfvars | `terraform` command |
| uv | .py, .pyi | `uv` command |
| zig | .zig, .zon | `zig` command |

Detection: if your project has `prettier` in `package.json`, OpenCode auto-detects and uses it.

## Configuration

```json
{ "formatter": {} }
```

### Options per formatter

| Property | Type | Description |
|----------|------|-------------|
| `disabled` | boolean | Set to `true` to disable |
| `command` | string[] | Command to run for formatting |
| `environment` | object | Environment variables |
| `extensions` | string[] | File extensions to handle |

### Disable all formatters

```json
{ "formatter": false }
```

### Disable specific formatter

```json
{ "formatter": { "prettier": { "disabled": true } } }
```

### Custom formatter

```json
{
  "formatter": {
    "prettier": {
      "command": ["npx", "prettier", "--write", "$FILE"],
      "environment": { "NODE_ENV": "development" },
      "extensions": [".js", ".ts", ".jsx", ".tsx"]
    },
    "custom-markdown-formatter": {
      "command": ["deno", "fmt", "$FILE"],
      "extensions": [".md"]
    }
  }
}
```

`$FILE` placeholder is replaced with the file path.
