#!/usr/bin/env node
import { auditSources } from "../../../lib/css-audit.mjs";
import { cssCheck } from "../../../lib/css-check.mjs";

process.exitCode = await cssCheck("visual-design-eval", "css-precheck.mjs", auditSources);
