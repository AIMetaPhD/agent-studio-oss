# Changelog

## 0.1.0 — 2026-12-07

First public release.

### Added

- Local-first React/Express workbench with a three-column editorial ledger UI and a progressive four-stage workflow (Interview → Review → Deploy → Verify).
- Real Designer interview through Codex CLI (Claude / Gemini / OpenAI-compatible HTTP backends implemented; fail-closed when no model is available).
- Canonical Subagent and Skill schemas with revision history, restore, export and natural-language revision.
- Project-level native adapters for Claude Code, Codex and Gemini CLI, with explicit tool and permission mapping.
- Deployment preflight: real diff, plan hash, approval gate, atomic write, backup, journal recovery, undo, and external-edit detection.
- Native verification with CLI version, discovery evidence, invocation evidence, output marker, source-file hashes and independent marker citation; current status is bound to the current revision and deployment hash.
- 65 automated tests, ESLint and TypeScript strict mode.

### Known limitations

- The Designer needs a real model; there is no mock fallback.
- Native verification depends on the user's installed CLIs and their login state; blocked hosts are reported as blocked.
- Some Codex versions do not load `.codex/agents/*.toml`; the file is generated for versions that do.
- A Skill is instructions, not a sandbox.
- Automations, schedules and multi-agent workflows are recognised but not executed in v0.1.
