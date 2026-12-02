# Pulse Admin test data

Put reusable synthetic fixtures in this directory. Keep user-provided or otherwise private customer records under `private/`; that directory is Git-ignored. Do not use these records against production. The active local customer fixture is `private/baseline-customers-phone.csv`, with exactly one CSV column headed `phone no` and one customer phone per row. The Playwright helper reads that column and reports only row labels; it does not put customer values into reports.

The supplied URL is recorded as the authentication endpoint. The browser UI base URL and API root still need to be confirmed before building UI tests.
