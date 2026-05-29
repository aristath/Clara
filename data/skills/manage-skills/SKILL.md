---
name: manage-skills
description: Locate, inspect, edit, disable, reset, or delete Clara skills. Use this when Clara needs to manage existing skill files or their local overlays.
---

# Manage Skills

Use this for skill file operations. For designing the content of a new reusable skill, load `create-skill`.

## Locations

- Core skills: `data/skills/<skill-id>/SKILL.md`
- User/local overlay skills: `@/skills/<skill-id>/SKILL.md`

Overlay skills replace core skills with the same id. Create and edit overlays by default. Do not edit core skills unless the user explicitly asks to change the checked-in project files.

Use `@/skills` for overlays. For Core files, resolve the app root first because file tools expand `@/` and `~/`, not shell variables:

```
run_shell command="printf '%s\n' \"$CLARA_APP_ROOT\""
```

Example roots:

- Overlay root: `@/skills`
- Core root: `<CLARA_APP_ROOT>/data/skills`

## Inspect

List skills:

```
list_directory path="@/skills"
run_shell command="find \"$CLARA_APP_ROOT/data/skills\" -maxdepth 2 -name SKILL.md -print"
```

Read a skill:

```
read_file path="@/skills/<skill-id>/SKILL.md"
read_file path="<resolved-CLARA_APP_ROOT>/data/skills/<skill-id>/SKILL.md"
```

Prefer the overlay file when both exist.

## Create Or Update

Write the full `SKILL.md` file to the overlay directory:

```
run_shell command="mkdir -p ~/.clara/skills/<skill-id>"
write_file path="@/skills/<skill-id>/SKILL.md" content="..."
```

Use this frontmatter shape:

```yaml
---
name: skill-id
description: Clear trigger for when Clara should load this skill.
---
```

## Disable A Core Skill

To hide a bundled/core skill locally, create an overlay with `disabled: true`:

```yaml
---
name: skill-id
description: Disabled locally.
disabled: true
---

# Disabled
```

## Reset A Core Skill

Remove the overlay directory so the core skill is visible again:

```
run_shell command="rm -rf ~/.clara/skills/<skill-id>"
```

## Delete An Overlay Skill

Only delete overlay skills unless the user explicitly asks to change project files:

```
run_shell command="rm -rf ~/.clara/skills/<skill-id>"
```
