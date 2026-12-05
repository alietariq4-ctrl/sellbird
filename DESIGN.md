# VeloReach Design System (`DESIGN.md`)

A unified design token & component standard synthesizing Linear's precision monochrome craft, Resend's razor-sharp developer contrast, Clay's dense lead-data legibility, and Impeccable's `craft-floor.md` engineering quality bar.

## 1. Visual Surfaces & Modes

- **Primary Mode (Workspace / Operate):** Crisp Alabaster Daylight (`--bg: #f6f6f3`, `--surface: #ffffff`, `--surface-2: #f0f0ec`) paired with True Obsidian Dark Mode (`--bg: #0c0c0b`, `--surface: #141413`, `--surface-2: #1c1c1a`).
- **Editorial Mode (Showcase / Persuade at `/static/welcome.html`):** Deep Obsidian (`#09090b`) and elevated `#111114` surfaces with hairline `1px solid rgba(255, 255, 255, 0.08)` framing and high-contrast `#f4f4f5` ink.
- **Accent:** Warm Terracotta (`#c85d38` light / `#d9734f` dark) reserved exclusively for primary actions, live focus rings, active tab indicators, and editorial emphasis.

## 2. Typography & Scale

- **Display / Editorial Serif (`--serif`):** `Newsreader` (optical serif) for marquee headlines and showcase contrast.
- **UI Sans (`--sans`):** `Geist`, system fallback stack, `14px` body, `-0.015em` tight display tracking.
- **Numeric / Data Mono (`--mono`):** `Geist Mono`, always paired with `font-variant-numeric: tabular-nums` across scores, caps, counts, DNS records, and timestamps.
- **Hierarchy Restraint:** Maximum two text scales per card; zero decorative eyebrows/kickers; zero multi-stop gradient text fills.

## 3. Borders, Elevation & Spatial Discipline

- **Single Elevation Rule:** Interactive cards use either a clean `1px solid var(--line)` border OR a calibrated shadow—never stacked nested cards (`card-in-card`) where borders multiply noise.
- **Whitespace:** `8px` grid discipline (`4 / 8 / 12 / 16 / 24 / 32px` cadence); generous table row breathing room (`11px 14px` padding).
- **Accessible Contrast:** Minimum `4.5:1` contrast on primary and muted readable labels (`--text-2` / `--muted`).

## 4. Motion Choreography & Reduced Motion

- **Curve:** Snappy Quintic Deceleration `cubic-bezier(0.23, 1, 0.32, 1)` (`140ms–220ms` micro-interactions, subtle `0.985` active press feedback).
- **Accessibility:** Full `@media (prefers-reduced-motion: reduce)` override neutralizing transitions and keyframe animations across both Workspace and Showcase surfaces.

## 5. Domain-Specific Modules

- **Apollo Split-Facet Explorer & Pipeline Board (`#prospects`):** 2-pane split layout pairing a sticky vertical facet sidebar (live counts from `GET /api/apollo/facets`, Seniority, Verification, ICP Score thresholds, Location, Industry, Tech Stack + Saved Smart Lists) with a full-height People table and a 5-stage Kanban Pipeline Board (`New` -> `Queued` -> `Contacted` -> `Replied` -> `Interested/Meeting`) plus bulk **Waterfall Enrich** and **Enroll in Campaign**.
- **Instantly Fleet Command & Deliverability Health (`#inboxes`):** 4-KPI Fleet Capacity strip, batch domain health check (`POST /api/deliverability/audit-batch`), per-mailbox cached DNS readiness pills, quick Pause/Resume toggles, and per-domain MX/SPF/DKIM/DMARC/DNSBL/RDAP inspection.
- **Instantly 3-Pane Unibox CRM (`#conversations`):** Conversation list rail, central email thread + Cal.com booking composer, and sticky right-hand **Lead & Deal Context** panel for instant stage updates.
- **Campaign Spintax, Delivery Schedule & Linter (`#campaign-builder-dialog`):** Deterministic `{variant A|variant B}` spintax, `{{first_name|there}}` fallbacks, live `POST /api/campaigns/preview` anti-slop style linting, and Instantly-style Delivery Schedule guardrails (`schedule_json`: days, send hours, timezone, daily cap, stop-on-reply, text-only).
