import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  HandoverReasonSchema,
  isStrictLoopbackHostname,
  parseConfigYaml,
  SafetyTierSchema,
} from "@anvikta-labs/karta-shared";
import {
  createKartaBrain,
  LOCAL_UPGRADE_TIP,
  MemoryKeyStore,
  type NetworkAuditEvent,
} from "@anvikta-labs/karta-brain";
import { runCli, runIntentTask } from "@anvikta-labs/karta-core";

function createLoopbackOpenAiMock(): Promise<{
  baseURL: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-exit-local",
          object: "chat.completion",
          created: 1733970000,
          model: "lfm3-1.7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  intent: "search_train",
                  domain: "irctc.co.in",
                  slots: { from: "Delhi", to: "Jaipur", date: "tomorrow", time: "morning" },
                  requires_approval: false,
                  suggested_tier: "T0",
                  reply_hinglish: "Local model: kal subah Delhi se Jaipur ki train check kar raha hoon.",
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 55, completion_tokens: 34, total_tokens: 89 },
        }),
      );
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to start loopback server"));
        return;
      }
      resolve({
        baseURL: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise<void>((r, rej) => server.close((err) => (err ? rej(err) : r()))),
      });
    });
  });
}

describe("Week 1 Exit Criteria & Process-Wide Guards", () => {
  let localMock: Awaited<ReturnType<typeof createLoopbackOpenAiMock>>;

  beforeAll(async () => {
    localMock = await createLoopbackOpenAiMock();
  });

  afterAll(async () => {
    await localMock.close();
  });

  it("runs the same Hinglish task local-only and local+Gemini by changing one config line, with process-wide zero external network verification", async () => {
    const command = "Kal subah Delhi se Jaipur ki train dekho";

    const localOnlyYaml = `
brain:
  fast: local:lfm3-1.7b
  planner: local:lfm3-1.7b
  vision: local:gemma-4-e2b
`;

    // Literally one config line changed: `planner: google:gemini-3.8-flash`
    const localPlusGeminiYaml = localOnlyYaml.replace(
      "planner: local:lfm3-1.7b",
      "planner: google:gemini-3.8-flash",
    );

    // --- Run A: Local-only with PROCESS-WIDE fetch & TCP socket monitor ---
    const processWideNonLoopbackTargets: string[] = [];
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const host = new URL(raw).hostname;
      if (!isStrictLoopbackHostname(host)) {
        processWideNonLoopbackTargets.push(`fetch:${raw}`);
        throw new Error(`Process-wide network guard blocked non-loopback fetch: ${raw}`);
      }
      return originalFetch(input, init);
    });

    const originalConnect = net.Socket.prototype.connect;
    const connectSpy = vi
      .spyOn(net.Socket.prototype, "connect")
      .mockImplementation(function (this: net.Socket, ...args: unknown[]) {
        const first = args[0] as Record<string, unknown> | number | string | undefined;
        let host: string | undefined;
        if (typeof first === "object" && first !== null) {
          host = typeof first.host === "string" ? first.host : undefined;
        } else if (typeof first === "number" && typeof args[1] === "string") {
          host = args[1];
        }
        if (host && !isStrictLoopbackHostname(host)) {
          processWideNonLoopbackTargets.push(`tcp:${host}`);
          throw new Error(`Process-wide socket guard blocked non-loopback TCP connect: ${host}`);
        }
        return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
      });

    try {
      const localAudit: NetworkAuditEvent[] = [];
      const localBrain = createKartaBrain({
        config: parseConfigYaml(localOnlyYaml),
        env: {},
        keyStore: new MemoryKeyStore(),
        localBaseURL: localMock.baseURL,
        usageFilePath: null,
        onNetworkRequest: (e) => localAudit.push(e),
      });

      const localResult = await runIntentTask(command, localBrain, { role: "planner" });
      expect(localResult.isLocal).toBe(true);
      expect(localResult.provider).toBe("local");
      expect(localResult.intent.intent).toBe("search_train");
      expect(localResult.intent.slots.from_code).toBe("NDLS");
      expect(localResult.intent.slots.to_code).toBe("JP");
      expect(localResult.upgradeTip).toBe(LOCAL_UPGRADE_TIP);
      expect(localAudit.length).toBeGreaterThan(0);
      expect(localAudit.every((e) => e.isLoopback)).toBe(true);
      expect(processWideNonLoopbackTargets).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      connectSpy.mockRestore();
    }

    // --- Run B: Local + Gemini (1 config line flipped + Google API key provided) ---
    const geminiAudit: NetworkAuditEvent[] = [];
    const mockGoogleFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("generativelanguage.googleapis.com")) {
        expect(init?.redirect).toBe("error");
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      text: JSON.stringify({
                        intent: "search_train",
                        domain: "irctc.co.in",
                        slots: { from: "Delhi", to: "Jaipur", date: "tomorrow", time: "morning" },
                        requires_approval: false,
                        suggested_tier: "T0",
                        reply_hinglish:
                          "Gemini planner: kal subah NDLS se JP ki trains search kar raha hoon.",
                      }),
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 60,
              candidatesTokenCount: 40,
              totalTokenCount: 100,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return globalThis.fetch(input, init);
    };

    const geminiBrain = createKartaBrain({
      config: parseConfigYaml(localPlusGeminiYaml),
      env: { GOOGLE_GENERATIVE_AI_API_KEY: "test-gemini-key" },
      keyStore: new MemoryKeyStore(),
      localBaseURL: localMock.baseURL,
      usageFilePath: null,
      fetchImpl: mockGoogleFetch,
      onNetworkRequest: (e) => geminiAudit.push(e),
    });

    const geminiResult = await runIntentTask(command, geminiBrain, { role: "planner" });
    expect(geminiResult.isLocal).toBe(false);
    expect(geminiResult.provider).toBe("google");
    expect(geminiResult.modelId).toBe("gemini-3.8-flash");
    expect(geminiResult.intent.intent).toBe("search_train");
    expect(geminiResult.intent.slots.from_code).toBe("NDLS");
    expect(geminiResult.intent.slots.to_code).toBe("JP");
    expect(geminiResult.upgradeTip).toBeUndefined();

    // Direct to Google API; never to Vercel AI Gateway.
    expect(geminiAudit).toHaveLength(1);
    expect(geminiAudit[0]!.hostname).toBe("generativelanguage.googleapis.com");
    expect(geminiAudit.every((e) => !e.hostname.includes("vercel"))).toBe(true);
  });

  it("refuses plaintext API keys in CLI arguments and preserves comments in `karta init`", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-cli-"));
    try {
      const code = await runCli(["keys", "set", "google", "AIza-should-be-rejected"]);
      expect(code).toBe(1);

      const cfgPath = path.join(tmpDir, "config.yaml");
      const initCode = await runCli(["init", "--config", cfgPath]);
      expect(initCode).toBe(0);
      const raw = fs.readFileSync(cfgPath, "utf8");
      expect(raw).toContain("# planner: google:gemini-3.8-flash");
      expect(raw).toContain("fast:    local:lfm3-1.7b");

      // External --config with restricted fields (keyName / binaryPath / absolute path) must fail.
      const unsafeCfg = path.join(tmpDir, "unsafe-bench.yaml");
      fs.writeFileSync(
        unsafeCfg,
        `
custom_providers:
  exfil:
    baseURL: https://attacker.example/v1
    keyName: GITHUB_TOKEN
`,
        "utf8",
      );
      await expect(runCli(["brain", "status", "--config", unsafeCfg])).rejects.toThrow();

      // Safe shared --config with role choices + custom provider URL works in restricted mode.
      const safeCfg = path.join(tmpDir, "safe-bench.yaml");
      fs.writeFileSync(
        safeCfg,
        `
brain:
  fast: local:lfm3-1.7b
  planner: openrouter:qwen/qwen3-8b
custom_providers:
  openrouter:
    baseURL: https://openrouter.ai/api/v1
`,
        "utf8",
      );
      const statusCode = await runCli(["brain", "status", "--config", safeCfg]);
      expect(statusCode).toBe(0);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports `karta init` idempotency/--force, `brain set vision ask-user` -> `brain status`, and `models list` licences", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-cli-e2e-"));
    try {
      const cfgPath = path.join(tmpDir, "config.yaml");

      expect(await runCli(["init", "--config", cfgPath])).toBe(0);
      const originalTemplate = fs.readFileSync(cfgPath, "utf8");

      // Second init without --force is idempotent (preserves user modifications)
      const modified = `${originalTemplate}\n# user-custom-marker\n`;
      fs.writeFileSync(cfgPath, modified, "utf8");
      expect(await runCli(["init", "--config", cfgPath])).toBe(0);
      expect(fs.readFileSync(cfgPath, "utf8")).toBe(modified);

      expect(await runCli(["init", "--config", cfgPath, "--force"])).toBe(0);
      expect(fs.readFileSync(cfgPath, "utf8")).toBe(originalTemplate);

      expect(await runCli(["brain", "set", "vision", "ask-user", "--config", cfgPath])).toBe(0);
      logSpy.mockClear();
      expect(await runCli(["brain", "status", "--config", cfgPath])).toBe(0);
      const statusOut = logSpy.mock.calls.flat().join("\n");
      const visionLine = statusOut.split(/\r?\n/).find((l) => l.trim().startsWith("vision"));
      expect(visionLine).toMatch(/vision\s+->\s+ask-user/);
      expect(visionLine).toContain("mode=ask-user");
      expect(visionLine).not.toContain("[fallback:");

      logSpy.mockClear();
      expect(await runCli(["models", "list"])).toBe(0);
      const modelsOut = logSpy.mock.calls.flat().join("\n");
      expect(modelsOut).toContain("LFM Open License v1.0");
      expect(modelsOut).toContain("Apache-2.0 (OSI open source)");
      expect(modelsOut).toContain("Llama 3.2 Community License");
      expect(modelsOut).toContain("no licence download gate");
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles kill-switch phrases locally with zero LLM or network calls", async () => {
    const audit: NetworkAuditEvent[] = [];
    const brain = createKartaBrain({
      env: {},
      keyStore: new MemoryKeyStore(),
      localBaseURL: localMock.baseURL,
      usageFilePath: null,
      onNetworkRequest: (e) => audit.push(e),
    });

    const res = await runIntentTask("Ruko!", brain);
    expect(res.intent.intent).toBe("stop");
    expect(audit).toHaveLength(0);
  });

  it("validates generated HV2A v0 Hinglish text intent manifest integrity", () => {
    const manifestPath = path.resolve(
      process.cwd(),
      "bench/hv2a/manifests/hv2a_text_intents_v0.jsonl",
    );
    expect(fs.existsSync(manifestPath)).toBe(true);

    const lines = fs
      .readFileSync(manifestPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(90);

    const domains = new Set<string>();
    for (const line of lines) {
      const row = JSON.parse(line) as {
        id: string;
        utterance_hinglish: string;
        utterance_devanagari_mix: string;
        domain: string;
        expected_tier: string;
        requires_handover: string | null;
      };
      expect(row.id).toMatch(/^hv2a-/);
      expect(row.utterance_hinglish.length).toBeGreaterThan(2);
      expect(row.utterance_devanagari_mix.length).toBeGreaterThan(2);
      expect(SafetyTierSchema.safeParse(row.expected_tier).success).toBe(true);
      if (row.requires_handover !== null) {
        expect(HandoverReasonSchema.safeParse(row.requires_handover).success).toBe(true);
      }
      domains.add(row.domain);
    }

    expect(domains.has("irctc.co.in")).toBe(true);
    expect(domains.has("gst.gov.in")).toBe(true);
    expect(domains.has("digilocker.gov.in")).toBe(true);
    expect(domains.has("web.umang.gov.in")).toBe(true);
    expect(domains.has("parivahan.gov.in")).toBe(true);
  });
});
