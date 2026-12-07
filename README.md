# Agent Studio

**Design a capability once. Deploy it natively. Verify it with the real CLI.**

Agent Studio is a local-first web workbench for turning a repeated piece of work into a **Subagent** or a **Skill**, reviewing one canonical definition, deploying it as project-scoped native files for Claude Code, Codex and Gemini CLI, and checking the result with each host's own non-interactive interface.

It is not a bot runtime, a scheduler, a chat UI for a generic model, or a YAML generator.

![Agent Studio workbench: a Handoff Evidence Reviewer skill definition with the Interview → Review → Deploy → Verify stage bar and host dossier](docs/screenshots/agent-studio-workbench.png)

> **Version 0.1.0 · MIT · localhost-only.** The server binds to `127.0.0.1` and writes only inside the project directory you choose. It never touches `~/.claude`, `~/.codex`, `~/.gemini`, shell profiles, credentials or permission modes.

---

## Why

"Turn this into a reusable agent" usually produces one of two things: a prompt pasted into a chat, or a hand-written config file that drifts from the idea it was supposed to encode. There is no durable definition, no diff before a file lands on disk, and no honest evidence that the host actually loaded it.

Agent Studio treats a capability as a small product with one source of truth:

- **Interview** the work, so the object type (Subagent vs Skill) and the boundaries are decided before anything is written.
- **One canonical definition** with revisions, so edits never fork the identity.
- **Native deployment** with a real path, a real diff, and an approval hash — no silent overwrites.
- **Native verification** that records what the host actually did, instead of trusting the file that was written.

## How it works

```
project → interview → canonical definition → choose platforms → diff + approval
        → atomic write → native CLI verification → evidence → update / undo
```

1. **Interview.** A real model restates the goal, picks the object type, and asks only the questions that change responsibility, tone, boundaries, tools, inputs/outputs or acceptance criteria.
2. **Review.** An editable responsibility card (Subagent) or method card (Skill). Every edit creates a new revision; earlier revisions can be restored.
3. **Deploy.** Pick target hosts. The app shows the exact path and diff first, then writes with an atomic temp-file + rename. A plan hash computed from current file hashes rejects the write if the project changed between preview and approval.
4. **Verify.** Runs the host CLI in the target project and records the CLI version, discovery evidence, invocation evidence, an output marker, source-file hashes and a semantic excerpt. A missing or ambiguous signal is reported as **NOT RUN**, never upgraded to a PASS.
5. **Update / undo / conflict.** Updates create a new revision and a new diff. Undo only restores files this app wrote and that were not edited externally.

## Features

- Progressive four-stage workflow: **Interview → Review → Deploy → Verify**, one stage at a time, with the stage bar available at every width.
- Canonical Zod schemas for Subagent and Skill definitions, with a full revision ledger, natural-language revision and restore.
- Platform adapters for **Claude Code**, **Codex** and **Gemini CLI** (Subagent + Skill), with least-privilege tool mapping and an explicit permission-difference view before writing.
- Deployment preflight: real diff, plan hash, explicit approval checkbox, atomic write, per-write journal, backup of the pre-image, rollback on failure, and startup recovery of interrupted journals.
- External-edit detection: if a deployed file changed after the write, updates and undo stop instead of overwriting your work.
- Native verification bound to the **current** revision and deployment hash; undone or older-revision runs are never shown as current.
- Evidence is redacted for API keys, GitHub/Slack/bearer tokens and the local home path.

## Supported hosts

The app records the real status per platform and shows the exact remediation. It never claims equivalence between hosts.

| Host | Subagent | Skill | Notes |
|---|---|---|---|
| Claude Code | project discovery; native invocation depends on your CLI login | project discovery; native activation depends on your CLI login | `tools` are parsed; write-denial is not asserted as a guarantee |
| Codex | `.codex/agents/*.toml` is generated; whether the version you run loads it depends on that version | native discovery, activation and behavior (verified) | inherits the parent sandbox/approval; instructions only |
| Gemini CLI | documented `tools` list, vendor/account permitting | documented `tools` list, vendor/account permitting | account tier is decided by the vendor before any call |

Native verification depends on **your own** CLI login and account. Agent Studio does not copy, reuse or store those credentials; it runs the CLI you already have and reports what it returned.

## Quick start

Requirements: **Node.js 24+** (tested on 24.12), npm, and at least one of the target CLIs on `PATH`.

```bash
npm install
npm run build
npm start
```

Open <http://127.0.0.1:4317>. The server binds to `127.0.0.1` only.

Data (definitions, revisions, deployment records, evidence) lives in:

- Windows: `%LOCALAPPDATA%\AgentStudio`
- macOS/Linux: `~/.local/share/AgentStudio`
- override: `AGENT_STUDIO_DATA_DIR=/path/to/data`

Development:

```bash
npm run dev
```

This starts the API on `4317` and Vite on `5173`; the Vite server proxies `/api`.

## Architecture

```
server/          Express + TypeScript + node:sqlite (no native addon)
  core/designer  model interview (Codex / Claude / Gemini CLI or OpenAI-compatible HTTP)
  core/platforms canonical spec → native files, tool mapping, honest capabilities
  core/deploy    plan, diff, approval hash, atomic write, journal, undo
  core/verify    native CLI probes, output parsing, evidence, source hashes
web/             React + Vite, three-column editorial ledger UI
shared/          canonical Zod schemas and types
tests/           Vitest unit + integration (paths, serialization, deploy, undo, security)
```

The canonical definition is the source of truth. Platform files are regenerable artifacts.

## Security model

- Binds to `127.0.0.1`; no LAN exposure.
- Mutations require a per-process local token plus a local `Origin` / `Sec-Fetch-Site` check.
- JSON-only mutations, 1 MB body limit, security headers, strict path normalization.
- Writes are confined to `.claude/agents`, `.claude/skills`, `.codex/agents`, `.agents/skills`, `.gemini/agents` and `.gemini/skills` inside the chosen project.
- Symlink/junction escape and `..` traversal are rejected; the nearest existing ancestor is realpath-checked.
- Undo refuses if the file changed after deployment.

## Design

The UI direction is an editorial catalogue + archive index: a fog ground, ink type, a single oxide accent, a self-hosted display face, 44px targets and no horizontal overflow. The direction was developed with the open-source `awwwards-web-design` method and keeps task-first density over decoration. The method itself is not vendored here; see <https://github.com/owenisas/awwwards-web-design> (MIT).

## Verifying the product itself

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

`npm test` covers schema validation, all six platform paths, permission declarations, path traversal and symlink escape, create/update/conflict/undo, stale approval hashes, CSRF/origin rejection, and platform output parsing. Real native evidence is recorded under `<data>/evidence/<verification-id>/` (`command.txt`, `stdout.txt`, `stderr.txt`, `integrity.json`, `meta.json`).

## Known limitations

- The Designer needs a real model. Without one, the app fails closed with the exact reason; there is no mock fallback.
- Native verification is only as available as your installed CLIs and their login state. Blocked hosts are reported as blocked, not faked.
- Codex does not load custom Subagent TOMLs on every version; the file is generated for versions that do.
- A Skill is instructions, not a sandbox; the UI states this on every Skill.
- v0.1 does not execute automations, schedules or multi-agent workflows.
- The workbench is an interactive JavaScript app; it does not claim to work without JavaScript.

## 中文简介

Agent Studio 是一个**本地优先**的 AI 能力设计工作台：把一项重复性的工作，通过真实模型采访，沉淀为一份可审阅的 **Subagent / Skill 定义**；再以**项目级原生文件**部署到 Claude Code、Codex、Gemini CLI，并用各宿主**自己的非交互 CLI** 做真实验证，记录版本、发现、调用、输出标记与源码哈希。它不是机器人运行器、不是定时任务、不写全局配置、不碰凭据。所有写入都限定在你选择的项目目录内，且必须先看 diff、显式批准。

## License

MIT. See [`LICENSE`](LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
