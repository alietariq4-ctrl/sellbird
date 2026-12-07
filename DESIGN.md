# VeloReach Design System (`DESIGN.md`)

A unified design token & component standard synthesizing Linear's precision monochrome craft, Resend's razor-sharp developer contrast, Clay's dense lead-data legibility, and Impeccable's `craft-floor.md` engineering quality bar.

## 1. Visual Surfaces & Modes

- **Primary Mode (Workspace / Operate):** Crisp Mineral Platinum Daylight (`--bg: #F1F3F6`, `--rail-bg: #F6F7FA`, `--surface: #F7F8FA`, `--surface-solid: #F7F8FA`, `--surface-2: #FCFCFE`, `--surface-subtle: #E8EBF0`) paired with Crisp Charcoal Obsidian Dark Mode (`--bg: #121417`, `--rail-bg: #14171B`, `--surface: #181B20`, `--surface-solid: #181B20`, `--surface-2: #1F2329`, `--surface-subtle: #14171B`).
- **Editorial Mode (Showcase / Persuade at `/static/welcome.html`):** Deep Obsidian (`#09090b`) and elevated `#111114` surfaces with hairline `1px solid rgba(255, 255, 255, 0.08)` framing and high-contrast `#f4f4f5` ink.
- **Accent:** Unified Warm Terracotta (`#B24622` light primary/fill & `#96391A` hover; `#B84923` dark button fill with `#E07A55` dark ink & active indicators) paired with `#FAF9F6` contrast ink (`--accent-text`, `--bad-ink`) so primary buttons, error toasts, and active controls meet WCAG AA (`>= 4.5:1`).

## 2. Typography & Scale

- **Display (`--font-display`):** Self-hosted `Archivo` (`500–700`, `clamp(1.625rem, 2.2vw, 1.95rem)`) for primary page headings (`h1`, `.section-head h1, .section-head h2`) with balanced wrapping (`text-wrap: balance`) and `font-synthesis: none`.
- **UI Sans (`--sans`):** Self-hosted `IBM Plex Sans` (`400/700`, `latin` + `latin-ext`), `14px` body, `>= 12px` caption floor (`--fs-caption`) across all chips, badges, helper copy, and metadata.
- **Numeric / Data Mono (`--mono`):** Self-hosted `IBM Plex Mono` (`400/500/600`), always paired with `font-variant-numeric: tabular-nums` across scores, caps, counts, DNS records, and timestamps.
- **Hierarchy Restraint:** Clear display-to-body ratio (`>= 1.85x`), maximum two text scales per card, zero uppercase eyebrow clutter on status badges, and zero multi-stop gradient text fills.

## 3. Borders, Surface Ladder & Spatial Discipline

- **6-Rung Surface Ladder:** Distinct elevation tiers prevent uniform boxed cards:
  1. **Canvas** (`--bg`)
  2. **Hairline Rows** (border-only or `1px` dividers without card fill)
  3. **Recessed Wells** (`--surface-subtle`, inset panels and static table headers)
  4. **Subtle Chips** (`--chip-bg`, pill badges and inline indicators)
  5. **Primary Cards** (`--surface`, crisp `1px solid var(--line)` containers)
  6. **Elevated Workspaces & Overlays** (`--surface-2` / `--surface-solid`, sticky `.app-topbar`, drawers, dialogs, and composers)
- **Clean Chrome Discipline:** Single elevation per container (no card-in-card grey boxes); one sticky topbar (`.app-topbar` with `position: sticky; top: 0` paired with a fixed desktop sidebar and static `th`); no left side-stripe tabs, no decorative pulsing animations, no pseudo-element status dots, and no `::backdrop` blur outside the topbar.
- **Whitespace:** Strict `4px` grid discipline (`4 / 8 / 12 / 16 / 20 / 28 / 44px` cadence); non-wrapping action buttons and clean column sizing in data tables and inbox lists.
- **Accessible Contrast:** Minimum `4.5:1` contrast across primary text, `--accent-text`, `--bad-ink`, and muted labels (`--text-2`).

## 4. Motion Choreography & Reduced Motion

- **Curve:** Snappy Quintic Deceleration `cubic-bezier(0.23, 1, 0.32, 1)` (`140ms–220ms` micro-interactions, subtle `0.985` active press feedback).
- **Accessibility:** Full `@media (prefers-reduced-motion: reduce)` override neutralizing transitions and keyframe animations across both Workspace and Showcase surfaces.

## 5. Domain-Specific Modules

- **Apollo Split-Facet Explorer & Pipeline Board (`#prospects`):** 2-pane split layout pairing a sticky vertical facet sidebar (live counts from `GET /api/apollo/facets`, Seniority, Verification, ICP Score thresholds, Location, Industry, Tech Stack + Saved Smart Lists) with a full-height People table and a 5-stage Kanban Pipeline Board (`New` -> `Queued` -> `Contacted` -> `Replied` -> `Interested/Meeting`) plus bulk **Waterfall Enrich** and **Enroll in Campaign**.
- **Instantly Fleet Command & Deliverability Health (`#inboxes`):** 4-KPI Fleet Capacity strip, batch domain health check (`POST /api/deliverability/audit-batch`), per-mailbox cached DNS readiness pills, quick Pause/Resume toggles, and per-domain MX/SPF/DKIM/DMARC/DNSBL/RDAP inspection.
- **Instantly 3-Pane Unibox CRM (`#conversations`):** Conversation list rail, central email thread + Cal.com booking composer, and sticky right-hand **Lead & Deal Context** panel for instant stage updates.
- **Campaign Spintax, Delivery Schedule & Linter (`#campaign-builder-dialog`):** Deterministic `{variant A|variant B}` spintax, `{{first_name|there}}` fallbacks, live `POST /api/campaigns/preview` anti-slop style linting, and Instantly-style Delivery Schedule guardrails (`schedule_json`: days, send hours, timezone, daily cap, stop-on-reply, text-only).
