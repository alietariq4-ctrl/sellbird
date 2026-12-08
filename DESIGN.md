# VeloReach Design System

Workspace (`sellbird/web/app.css`) & Showcase (`/static/welcome.html`); `>=4.5:1` AA, `4px` grid.

## Colors

- **Light Platinum:** `--bg` `#F1F3F6`, `--rail-bg` `#F6F7FA`, `--surface` `#F7F8FA`, `--surface-2` `#FCFCFE`, `--surface-subtle` `#E8EBF0`, `--text` `#15171C`, `--text-2` `#434852`.
- **Dark Obsidian:** `--bg` `#121417`, `--rail-bg` `#14171B`, `--surface` `#181B20`, `--surface-2` `#1F2329`, `--text` `#F3F1EC`, `--text-2` `#C2C0B8`.
- **Terracotta:** Light `--accent` `#B24622` (`#96391A` hover); Dark `#E07A55` (`#B84923` fill); `--accent-text` `#FAF9F6`.
- **Semantic:** Light `--good` `#0B6848`, `--wait` `#854100`, `--bad` `#B42323`, `--active` `#0B5C85`, `--note` `#853E08`; Dark `#34C78D`, `#EAA832`, `#F07575`, `#38BDF8`, `#F59E0B`.
- **Showcase:** `#0b0b0d` dark / `#f1f3f6` light paper, `#d9734f` accent; Hero SVG signal topology + `IntersectionObserver` idle animation pause.

## Typography

`Archivo` display, `IBM Plex Sans` (`14px` body, `>=12px` caption), `IBM Plex Mono` (`tabular-nums`); `cubic-bezier(0.23,1,0.32,1)` + `prefers-reduced-motion`.

## Components

- **Buttons:** `.btn` (`7px`), `.btn-primary`, `.btn-secondary`, `.btn-ghost`, `.btn-danger`.
- **Tables/Split-Pane:** Static `th`; sticky facets + People/Kanban (`#prospects`); 3-pane Unibox (`#conversations`).
- **Cards/Hairline Lists:** Single `--surface` (`12px`) or hairline rows.
- **Nav Rail:** `244px` `.sidebar`, sticky `.app-topbar`.
- **Modals/Badges:** `--surface-solid` dialogs (`#campaign-builder-dialog`); `.email-tag`, `.status-chip`, `.nav-count`.
