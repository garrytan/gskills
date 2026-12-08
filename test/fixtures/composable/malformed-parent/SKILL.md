---
name: malformed-parent
description: Fixture demonstrating a malformed composes declaration that must fail closed at ingestion.
composes:
  - skill: INVALID_UPPERCASE_SLUG
    mode: mandatory
    extra_key: disallowed
---

# Malformed Parent
This fixture should be rejected as invalid_composes rather than indexed as a plain parent.
