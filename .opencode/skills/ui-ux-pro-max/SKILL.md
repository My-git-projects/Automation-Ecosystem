---
name: ui-ux-pro-max
description: Use when designing, building, reviewing, or fixing web/mobile UI, accessibility, responsive layout, or visual consistency. Do not use for backend-only changes.
metadata:
  opencode/autoinvoke: true
---

# ui-ux-pro-max

UI/UX design intelligence for web, mobile, and desktop. Use when designing, building, reviewing, or fixing interfaces — pages, components, design systems, accessibility, interaction, responsive layout, typography, color, charts, and stack-specific UI implementation.

## When to Use
- Building new UI components or pages
- Fixing visual/accessibility issues
- Design system decisions
- Cross-platform consistency (web + Android)
- Axe/Lighthouse audits (non-functional tests)

## Core Principles
1. **Accessibility first** — Semantic HTML, ARIA only when needed, WCAG AA minimum
2. **Responsive by default** — Mobile-first, fluid layouts, container queries
3. **Consistent patterns** — Reuse design tokens, components, spacing scale
4. **Performance aware** — CLS, LCP, INP budgets; lazy load, optimize assets
5. **Platform conventions** — Web follows web patterns; Android follows Material 3

## Project-Specific
- **Web:** Playwright + `@axe-core/playwright`, `playwright-lighthouse`
- **Android:** WebdriverIO + Appium, ADB vitals for frame/memory
- **Cross-Platform:** Shared design tokens where possible

## Verification
- Run `tests/non-functional/lighthouse-a11y/` for audits
- Check Android vitals: `tests/non-functional/android-vitals/`
- Visual regression if configured