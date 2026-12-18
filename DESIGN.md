# Design

The dashboard is a calm, dark vault: mint on deep teal, rounded surfaces, and a quiet orbital backdrop. It should feel private and trustworthy, not like an admin console.

## Principles

- **One theme.** Every screen uses the mint-on-teal palette; there is no light mode.
- **Content first.** Files are the hero. Decoration stays fixed behind content and never takes clicks.
- **Touch is first-class.** Everything works on iPhone, in Safari and as a Home Screen app.
- **Honest states.** Loading, empty, error and signed-out states are designed, never blank.

## Color

Tokens live in `frontend/app/globals.css`. Its `@theme` block remaps Tailwind's `cyan`, `indigo` and `neutral` scales onto the palette, so stock utilities stay on-theme. Reuse these; don't add hues.

- Background `#0a1114`; panels `#101b20`; cards a `#152126` → `#101b1f` gradient.
- Mint accent (`--mint`) `#a3efd0`, with dark text `#12281f` on mint fills.
- Text `#edf5f3`; muted text (`--muted`) `#8eaaa5`; hairline borders `#ffffff0d`.

Mint marks the primary action, active nav item, focus rings and hover borders (at low alpha, e.g. `#a3efd040`).

## Typography

- Geist Sans for UI and Geist Mono for code, loaded via `next/font`.
- Small and dense: 12–13px body, 17px section headings with tight tracking.
- Uppercase micro-labels (9–10px, wide letter-spacing) for file types and captions.
- Tabular numerals for sizes, counts and dates.

## Shape and depth

- Radius: 13–14px for buttons and inputs, 20px for cards and lists, 24px for empty states.
- Depth comes from layered dark surfaces and 1px translucent borders, not heavy shadows.
- Hover brightens the border or lifts 1–4px; press scales to 0.985.

## Layout

- Desktop: a left sidebar (Vault, Inbox, Trash, System) and a header with breadcrumbs, search and actions.
- Files appear in a grid (`minmax(175px, 1fr)`) or a list, switched by a segmented control.
- Under 768px the sidebar becomes a drawer, a bottom **mobile dock** takes over navigation, the grid drops to two columns, and the header stacks.
- At 768px and up the whole UI renders at 90% (`--ui-scale` via CSS `zoom`). Full-height layouts use `--screen-h` so they still reach the edge.
- Respect safe areas (`env(safe-area-inset-*)`) for the Dynamic Island and home indicator.

## Components

- **Buttons:** `.primary-button` (mint fill) and `.secondary-button` (dark fill), both 46px tall. Icon buttons are 44×44.
- **File cards:** type label, haloed icon, name, size and date; actions in a `<details>` menu.
- **Viewer:** a full-screen overlay (`.viewer-overlay`) with a shared toolbar for every file type.
- **Upload drawer:** floats bottom-right, above the dock on mobile.
- **Icons:** `lucide-react`, stroke 1.7, 16–21px.

## Accessibility and motion

- Touch targets are at least 44px. Mobile inputs use 16px text so iOS doesn't zoom on focus. Pinch zoom stays enabled.
- Focus is always visible: a 2px mint outline, 4px offset.
- Icon-only controls carry an `aria-label`; nav links set `aria-current`.
- Motion is slow and ambient (50s orbit ring, 1.6s skeleton shimmer, 0.15–0.25s hovers). `prefers-reduced-motion` turns it all off.
