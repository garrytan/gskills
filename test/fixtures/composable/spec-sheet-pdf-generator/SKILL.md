---
name: spec-sheet-pdf-generator
description: Generate a structured engineering spec sheet and SVG blueprint from a component JSON payload.
triggers:
  - generate component spec sheet
  - render mechanical spec blueprint
composes:
  - skill: open-drafting-standard
    mode: required
    sections:
      - "§1"
      - "§4"
    role: "normative drafting and tolerance rules"
---

# Spec Sheet PDF Generator

Generate a structured specification sheet and vector drawing from component parameters.
Follow the composed drafting standard for all projection, datum, and tolerance rules.
