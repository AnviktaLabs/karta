# Karta (कर्ता)

**A Hindi-first, open-source Windows assistant that uses Microsoft Edge.** Ask in Hinglish or English, watch Karta work in a separate browser window, and ask follow-up questions about the page. Simple calculations stay in chat.

> “Kal New Delhi se Jaipur ki trains dekho. 3A mein seats available hain? Fare bhi batao.”

Karta can run local models without a cloud API key. Web searches still visit websites, and live results depend on the site and the model.

## Try the demo

Use Windows, Microsoft Edge, Git, Node.js 24 and pnpm 12. Run these commands in PowerShell.

```powershell
git clone https://github.com/AnviktaLabs/karta.git
cd karta
pnpm install --frozen-lockfile
pnpm build
pnpm demo
```

The [demo](examples/train-search.ts) calculates `15% of 2400`, finds the train-search link in Edge, fills in a New Delhi → Jaipur search and prints the departure times, fares, 3A availability and elapsed browser time. Press Enter to close Edge.

**The demo uses a built-in recipe and a [local IRCTC replica](bench/mock-portals/).** The trains and seat counts are sample data. You can run it without a model download, API key or railway account.

## Use your own prompts

```powershell
pnpm karta setup
pnpm start
```

Choose **Local-only** in the wizard to set up `llama-server` and a GGUF model. You can also select an existing local server or configure an optional cloud provider. The repository includes no model weights. Run `pnpm karta models list` for the model catalogue and licence details.

| Try typing this in chat | What Karta can do |
| --- | --- |
| `15% of 2400` | Reply `15% of 2400 = 360` without opening a browser. |
| `Search the web for ISRO Chandrayaan missions` | Open a search page and look for matching links. |
| `Open https://example.com and list the visible links with their URLs` | Read link labels and destinations on the page. |
| `Kal New Delhi se Jaipur ki trains dekho` | Open IRCTC and search by station and journey date. |
| `Fastest train ka schedule dikhao` | Reuse the results page to check timings and duration. |
| `3A seat availability aur fare refresh karo` | Check the class-specific status and fare displayed on the results page. |

Use `/debug` to see routing and elapsed time, `/status` to see the current page and models, `/new` for a fresh browser session and `/exit` to quit. Press `Ctrl+C` to stop a running task.

**Live sites can change.** A model may miss a result or choose the wrong control. Check train details on IRCTC before relying on them. Karta can ask for approval before a submission and pause for you to handle login, CAPTCHA, OTP or payment in Edge. Keep sensitive details out of chat. The demo makes no bookings.

## CLI reference

| Command | Purpose |
| --- | --- |
| `pnpm karta brain status` | Check the hardware tier and which models are active. |
| `pnpm karta brain test` | Test the configured models. |
| `pnpm start --debug` | Start interactive chat with timing details enabled. |
| `pnpm karta run "Delhi se Jaipur trains dekho"` | Parse the request and print its intent and details. |
| `pnpm karta run "List the visible links on this page with their URLs. Read only. Do not click." --execute --headed --url https://example.com` | Execute a single task in a visible Edge window. |
| `pnpm karta audit list` | Inspect recent browser runs. |
| `pnpm karta --help` | List commands for configuration, OCR, voice, the daemon and more. |

The default config and SQLite audit log live in `%APPDATA%\Karta`. Browser sessions use a temporary Edge profile. If you enable cloud models, prompts and page content may be sent to the configured provider.

## Explore the project

- [Browser and portal recipes](recipes/) cover 10 browser workflows and 15 portal workflows. Tests for IRCTC, GST, DigiLocker, UMANG and Parivahan use local replicas.
- [Desktop app](app/) contains the Tauri and React interface. Use `pnpm start` for interactive browser tasks. The standalone UI preview uses sample data.
- [Windows drivers](packages/drivers/src/) and [native components](native/) support desktop automation, OCR and voice. These features require additional setup.
- [Evaluations](evals/) include a 90-task benchmark and [recorded results](evals/karta-bench/reports/karta-bench-v0-report.md). [HV2A](bench/hv2a/) covers Hinglish voice commands.
- [Windows packaging](installer/) describes the portable runtime and installer.

After building, run the focused checks below. See [evaluations](evals/) for additional suites and prerequisites.

```powershell
pnpm typecheck
pnpm test packages/core/src/chat.test.ts packages/core/src/chat-router.test.ts packages/core/src/site-policy.test.ts packages/core/src/executor.test.ts
pnpm exec vitest run --config bench/mock-portals/vitest.config.ts
pnpm demo --headless
```

## Licences

[Apache-2.0](LICENSE) covers the code. [CC BY 4.0](LICENSE-DATA) covers Karta-authored benchmark data and evaluation outputs. Third-party models and [datasets](bench/hv2a/ATTRIBUTION.md) have their own terms.
