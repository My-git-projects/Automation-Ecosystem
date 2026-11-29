# Changelog

## Unreleased — Test analytics dashboard

### Added
- Project selection with Functional, Non-functional, and Both test views, plus module, test-attempt, and case-search filters.
- Summary cards for checked, passed, failed, and needs-review cases.
- Run and retest timelines, raised concerns, and expandable case evidence.
- Module summaries showing test method and safe descriptions of the data used.
- Dark theme and triangular atom mark with the Automation-Ecosystem name.
- A project catalog that maps Playwright spec files to project and module context without exposing configured credentials.

### Updated
- The local reporting adapter converts Playwright JSON reports into dashboard history, preserving initial attempts and retries, classifying skipped outcomes for review, and masking common secrets in error text.
- The dashboard reads local JSON files; no separate backend service was added.

### Validation
- Dashboard files and data mappings were updated. The dashboard has not yet been previewed locally against a fresh report, and no dashboard UI tests were run for this change.
