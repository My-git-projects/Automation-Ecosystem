# web-animations

Website UI motion: entrances, upload/delete feedback, alert heads-ups. Use when adding or reviewing animation/interaction motion in a web UI. Do not use for rendered MP4 video (Remotion) or raw Playwright test recordings. Do not use to justify a JS animation library.

## When to Use
- Page/section entrances, login success/error feedback
- Upload progress/success, delete/move exit motion, undo affordances
- Toast, banner, badge, or bell heads-up attention cues

## Core Principles
1. **CSS/WAAPI first, no library** — keyframes/transitions in the theme stylesheets, `element.animate()` only for one-shot JS-triggered pulses. This repo's sites are build-free (e.g. home-server Go-served vanilla JS/CSS); do not add React/bundler/GSAP/Lottie without explicit approval
2. **Animate `transform`/`opacity` only** — GPU-cheap, no layout thrash; mandatory on low-power targets (Centrino home-server, phones)
3. **Short and finite** — 150–350ms ease-out for feedback; one-shot attention cues (badge pop, bell wiggle), never infinite loops except a genuinely pending state
4. **Reduced motion is a hard gate** — non-essential motion must vanish under `prefers-reduced-motion: reduce` (global kill rules already exist in `styles-day.css`/`styles-night.css`); JS-driven motion must check `matchMedia` itself
5. **Never block or fake state** — exit animations await completion (`animationend`/WAAPI `finished`), never a blind timer; the underlying action must work identically with animations disabled
6. **Live over refresh** — attention cues must fire on arrival without a page reload: prefer server push (SSE `EventSource` → re-fetch → animate on the change event) over polling; keep a slow poll only as fallback. home-server: `/api/notifications/stream` (`handleNotificationsStream`), publish on create/delete/read

## Project-Specific
- **home-server:** identical keyframes in both `styles-day.css` and `styles-night.css` (colors via existing CSS vars, never duplicated per theme); existing patterns to reuse — login `.shake`, night toast slide-up, FAB rotate
- **Tests:** Playwright — assert end state (visible/gone/read), emulate `reducedMotion: 'reduce'` to prove nothing breaks, mask animated regions in visual-regression baselines

## Verification
- `node --check` on edited JS; existing Go/Playwright suites still pass
- Screenshots (day + night, desktop + phone) showing the motion's rest state; no horizontal overflow
