---
name: web-animations
description: Use when adding UI motion/micro-interactions to a website (entrances, upload/delete feedback, toast/banner/bell heads-ups). Do not use for rendered MP4 video (Remotion) or raw Playwright test recordings, and do not use to justify a JS animation library.
metadata:
  opencode/autoinvoke: true
---

# web-animations
- CSS/WAAPI first, no library — keyframes/transitions in the theme stylesheets, `element.animate()` only for one-shot JS-triggered pulses. This repo's sites are build-free (e.g. home-server Go-served vanilla JS/CSS); do not add React/bundler/GSAP/Lottie without explicit approval.
- Animate `transform`/`opacity` only — GPU-cheap, no layout thrash; mandatory on low-power targets (Centrino home-server, phones).
- Short and finite — 150–350ms ease-out for feedback; one-shot attention cues (badge pop, bell wiggle), never infinite loops except a genuinely pending state.
- Reduced motion is a hard gate — non-essential motion must vanish under `prefers-reduced-motion: reduce` (global kill rules already exist in `styles-day.css`/`styles-night.css`); JS-driven motion must check `matchMedia` itself.
- Never block or fake state — exit animations await completion (`animationend`/WAAPI `finished`), never a blind timer; the underlying action must work identically with animations disabled.
- Live over refresh — attention cues must fire on arrival without a page reload: prefer server push (SSE `EventSource` → re-fetch → animate on the change event) over polling; keep a slow poll only as fallback. home-server: `/api/notifications/stream`, publish on create/delete/read.
- home-server: identical keyframes in both `styles-day.css` and `styles-night.css` (colors via existing CSS vars, never duplicated per theme); reuse existing patterns — login `.shake`, night toast slide-up, FAB rotate.
- Verify with Playwright end-state assertions + `reducedMotion: 'reduce'` emulation; mask animated regions in visual-regression baselines.
