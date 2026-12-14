# Karta evaluations

## Run focused checks

From the [repository root](../README.md), install dependencies and run `pnpm build` first. These commands use local fixtures and need no model downloads or API keys.

```powershell
pnpm test packages/core/src/chat.test.ts packages/core/src/chat-router.test.ts packages/core/src/site-policy.test.ts packages/core/src/recipes-portals.test.ts
pnpm exec vitest run --config bench/mock-portals/vitest.config.ts
pnpm karta bench list
```

The last command lists the 90 benchmark tasks. To see a single read-only train search in Microsoft Edge, run `pnpm demo`. The [local server](../bench/mock-portals/) supplies sample results.

## Read the results

| Report | What it measures |
| --- | --- |
| [Karta Bench v0](karta-bench/reports/karta-bench-v0-report.md) | 48 recipe tasks and 42 open-ended tasks across six categories |
| [Browser](browser-suite/reports/week3-5-browser-eval-report.md) | Edge navigation and task completion on a local test site |
| [Windows desktop](week6-7-suite/reports/week6-7-report.md) | Desktop automation, permissions and redaction |
| [Voice and OCR](week8-9-suite/reports/week8-9-report.md) | Speech recognition, commands, memory use and text recognition |
| [Packaging and remote control](week10-11-suite/reports/week10-11-report.md) | Portable startup, session handling, stopping tasks and Telegram integration |
| [Portal workflows](week12-13-suite/reports/week12-13-report.md) | Mock portal searches and submissions, approvals, handovers and MCP sandboxes |

Each report records a particular run. Portal tests use simulated data. Live site behavior and seat availability can differ. The cloud profile in the saved v0 benchmark was skipped.

## Broader tests

- `pnpm test` includes Windows integration suites. Some launch desktop applications, interact with test windows, or use local voice and model files. Use a dedicated interactive Windows session for these runs.
- Build the native host and addon with `cargo build --workspace`. Run Rust tests with `cargo test --workspace`.
- The [desktop frontend](../app/) has its own workspace. The [HV2A guide](../bench/hv2a/) covers Python dependencies and local audio.
- Review regenerated reports before committing. Replace absolute paths with repository-relative paths and redact Windows user identifiers in both JSON and Markdown.
