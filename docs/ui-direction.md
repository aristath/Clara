# UI direction: self-contained HTML and Web Components

This records the agreed direction for Clara's replacement UI. Its initial
skeleton is in `apps/clara-ui`, served locally on port 3001.
The visual design and page organization can change substantially; the existing
UI is not the blueprint.

## Purpose

Keep the UI small, readable, and self-contained. A component's markup,
appearance, and behavior belong together, so understanding or changing it does
not require following companion files through several directories.

The preferred combination is Alpine.js and custom Web Components, using ordinary
HTML and inline styles. Lit remains an optional helper for implementing the
components; it has not been selected as a requirement. Each dependency should
provide a concrete benefit.

## Component ownership

Each custom Web Component contains its own:

- HTML template.
- Inline styles.
- Behavior and local state.
- Public properties, attributes, and events needed to communicate with its surroundings.

Do not split a component into an HTML file, a CSS file, and a separate controller.
A component can occupy one source file containing all three concerns. The
browser entry point loads and registers the components; this does not require
putting every component into one enormous source file.

Components are useful for reusable or involved behavior, such as a message
composer, speech player, or media viewer. Ordinary HTML remains appropriate for
simple structure and controls.

## Pages and styles

Start with a blank black chat page. Do not add menus, headers, footers,
placeholder content, or other pages without discussing them first. Build the
interface from scratch as directed. The font stack is `'IBM Plex Mono',
ui-monospace, SFMono-Regular, Consolas, monospace`.

Use separate HTML files for individual pages and components. Each file owns its
markup, styling, and local behavior. Go composes the shared layout with the
requested page; navigation uses ordinary links rather than a JavaScript router.

Page HTML expresses layout directly through inline `style` attributes. There
are no separate application CSS files, companion stylesheets, or CSS-module
files in this design.

For example, this is illustrative page composition, not an implemented API:

```html
<main style="max-width:80rem;margin:auto;padding:1rem;">
  <clara-chat></clara-chat>
  <clara-media-library></clara-media-library>
</main>
```

Component-specific selectors, responsive rules, and animations belong in the
component's own inline style block or style template. Inline styling does not
mean losing responsive layouts, focus styling, or accessibility.

Shared colours, spacing, and typography can use CSS custom properties defined
inline at the document level and inherited by components. This keeps visual
values consistent without introducing an external stylesheet.

## Alpine and scripts

Alpine provides bindings and straightforward interactions directly in HTML:
forms, visibility, menus, conditions, and repeated content. Small expressions
belong in the markup. More involved component behavior stays inside the
component definition.

The shared entry point loads Alpine and shared backend communication. Page
behavior belongs in its own HTML file, using Alpine bindings or inline scripts
where needed. Avoid companion controller files or a parallel UI framework.

Use Alpine where it simplifies the page. A custom component that already owns
an interaction does not also need Alpine to manage that same interaction.

## State and communication

Give each piece of state and rendered content one owner. Alpine can manage the
surrounding page while a custom component manages its own internals. They should
not both update the same DOM subtree or keep competing copies of the same state.

Use explicit component properties, attributes, and ordinary DOM events for
communication. Keep the network connection and subscription handling shared
rather than creating an independent connection inside every component.

Go owns persistent application state, permissions, and execution. The browser
owns immediate interaction such as drafts, focus, scrolling, and playback.
Organize backend communication so the same UI can initially use an explicit
mock implementation and later connect to Go. Exact API contracts remain to be
designed.

Go serves the frontend assets. A separate production Node server is not part
of this direction. The browser JavaScript client and composer helpers are bundled
with `npm run ui:assets`; HTML components are served directly from disk. Further
build tooling remains open;
self-contained source and a single component entry point do not depend on that
choice.

## Remaining choices

- Whether native component APIs are sufficient or Lit earns its place.
- Shadow DOM versus light DOM where appropriate.
- Navigation, backend request/event contracts, and asset packaging.
- Visual design, reusable component boundaries, and page composition.

These choices should preserve the central requirement: readable HTML and
components whose appearance and behavior can be understood together.
