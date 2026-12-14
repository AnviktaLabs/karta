import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CANCEL_SYMBOL } from "@clack/prompts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const promptMocks = vi.hoisted(() => ({
  select: vi.fn(),
  text: vi.fn(),
  confirm: vi.fn(),
  password: vi.fn(),
  spinner: vi.fn(),
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
  note: vi.fn(),
  log: {
    info: vi.fn(),
    success: vi.fn(),
    step: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...actual,
    select: (...args: unknown[]) => promptMocks.select(...args),
    text: (...args: unknown[]) => promptMocks.text(...args),
    confirm: (...args: unknown[]) => promptMocks.confirm(...args),
    password: (...args: unknown[]) => promptMocks.password(...args),
    spinner: (...args: unknown[]) => promptMocks.spinner(...args),
    intro: (...args: unknown[]) => promptMocks.intro(...args),
    outro: (...args: unknown[]) => promptMocks.outro(...args),
    cancel: (...args: unknown[]) => promptMocks.cancel(...args),
    note: (...args: unknown[]) => promptMocks.note(...args),
    log: promptMocks.log,
  };
});

import {
  findLocalModelEntry,
  loadConfig,
  parseExternalConfigYaml,
  resolveHardwareProfile,
  saveConfig,
  serializeConfigYaml,
} from "@anvikta-labs/karta-shared";
import {
  createKartaBrain,
  findInstalledLlamaServer,
  MemoryKeyStore,
} from "@anvikta-labs/karta-brain";
import { runCli } from "./cli.js";
import {
  buildSetupConfig,
  runSetupWizard,
  sanitizeAliasFromFilename,
  stripWrappingQuotes,
} from "./setup.js";
import {
  assertSafeHttpsDownloadUrl,
  buildHuggingFaceResolveUrl,
  downloadAndInstallLlamaZip,
  downloadFileWithProgress,
  downloadHuggingFaceFile,
  extractZipSafeWindows,
  findLatestLlamaWindowsAsset,
  findWingetBinary,
  getWindowsPowerShellPath,
} from "./setup-downloads.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a real PKZIP (STORE / method 0) archive buffer with exact entry names for security tests. */
function createTestZipBuffer(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const checksum = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("interactive setup config builder & download guards", () => {
  it("builds local-only config with ask-user vision fallback when vision download is skipped", () => {
    const lfm3 = findLocalModelEntry("lfm3-1.7b")!;
    const cfg = buildSetupConfig({
      hardwareTier: "auto",
      mode: "local-only",
      coreModelChoice: { kind: "catalog", entry: lfm3 },
      visionModelChoice: "ask-user",
    });

    expect(cfg.brain.fast).toBe("local:lfm3-1.7b");
    expect(cfg.brain.planner).toBe("local:lfm3-1.7b");
    expect(cfg.brain.vision).toBe("ask-user");
    expect(cfg.local.baseURL).toBe("auto");
    expect(cfg.local.models["lfm3-1.7b"]?.file).toBe("LFM3-1.7B-Q4_K_M.gguf");
    expect(Object.keys(cfg.custom_providers)).toHaveLength(0);

    const brain = createKartaBrain({
      config: cfg,
      env: {},
      keyStore: new MemoryKeyStore(),
      hardwareProfile: resolveHardwareProfile("standard", 16 * 1024 ** 3),
      usageFilePath: null,
    });
    expect(brain.isLocalOnly).toBe(true);
    const vision = brain.resolveRole("vision");
    expect(vision.mode).toBe("ask-user");
    expect(vision.fallbackUsed).toBe(false);
  });

  it("builds local-only config with verified Gemma 4 E2B mmproj Q8_0 and custom on-disk GGUF", () => {
    const gemmaCfg = buildSetupConfig({
      hardwareTier: "standard",
      mode: "local-only",
      coreModelChoice: { kind: "catalog", entry: findLocalModelEntry("lfm3-1.7b-q8")! },
      visionModelChoice: "gemma-4-e2b",
    });
    expect(gemmaCfg.brain.fast).toBe("local:lfm3-1.7b-q8");
    expect(gemmaCfg.brain.vision).toBe("local:gemma-4-e2b");
    expect(gemmaCfg.local.models["gemma-4-e2b"]).toEqual({
      file: "gemma-4-E2B-it-Q4_0.gguf",
      mmproj: "mmproj-gemma-4-E2B-it-Q8_0.gguf",
      keep_resident: false,
      idle_unload_seconds: 120,
    });

    const customCfg = buildSetupConfig({
      hardwareTier: "auto",
      mode: "local-only",
      coreModelChoice: {
        kind: "custom-file",
        filePath: "D:\\Models\\my-custom.gguf",
        alias: "my-custom",
      },
      visionModelChoice: "ask-user",
    });
    expect(customCfg.brain.fast).toBe("local:my-custom");
    expect(customCfg.local.model).toBe("D:\\Models\\my-custom.gguf");
    expect(customCfg.local.models["my-custom"]?.file).toBe("D:\\Models\\my-custom.gguf");
  });

  it("builds local+cloud configs (built-in Gemini and custom OpenRouter) while keeping fast local", () => {
    const geminiCfg = buildSetupConfig({
      hardwareTier: "auto",
      mode: "local-plus-cloud",
      coreModelChoice: { kind: "catalog", entry: findLocalModelEntry("lfm3-1.7b")! },
      visionModelChoice: "cloud",
      cloud: {
        providerId: "google",
        modelId: "gemini-3.8-flash",
        roles: "planner+vision",
      },
    });
    expect(geminiCfg.brain.fast).toBe("local:lfm3-1.7b");
    expect(geminiCfg.brain.planner).toBe("google:gemini-3.8-flash");
    expect(geminiCfg.brain.vision).toBe("google:gemini-3.8-flash");

    const openRouterCfg = buildSetupConfig({
      hardwareTier: "auto",
      mode: "local-plus-cloud",
      coreModelChoice: { kind: "default" },
      visionModelChoice: "ask-user",
      cloud: {
        providerId: "openrouter",
        modelId: "qwen/qwen3-8b",
        roles: "planner",
        customBaseURL: "https://openrouter.ai/api/v1",
      },
    });
    expect(openRouterCfg.brain.fast).toBe("local:lfm3-1.7b");
    expect(openRouterCfg.brain.planner).toBe("openrouter:qwen/qwen3-8b");
    expect(openRouterCfg.brain.vision).toBe("ask-user");
    expect(openRouterCfg.custom_providers.openrouter?.baseURL).toBe("https://openrouter.ai/api/v1");
  });

  it("builds existing-server loopback config and rejects remote local.baseURL", () => {
    const okCfg = buildSetupConfig({
      hardwareTier: "auto",
      mode: "existing-server",
      existingServerUrl: "http://127.0.0.1:11434/v1",
      existingServerModel: "qwen2.5:3b",
      coreModelChoice: { kind: "default" },
      visionModelChoice: "ask-user",
    });
    expect(okCfg.local.baseURL).toBe("http://127.0.0.1:11434/v1");
    expect(okCfg.brain.fast).toBe("local:qwen2.5:3b");

    expect(() =>
      buildSetupConfig({
        hardwareTier: "auto",
        mode: "existing-server",
        existingServerUrl: "https://attacker.example/v1",
        existingServerModel: "evil",
        coreModelChoice: { kind: "default" },
        visionModelChoice: "ask-user",
      }),
    ).toThrow(/loopback/i);
  });

  it("blocks non-HTTPS, loopback, private-IP URLs and path-traversal model filenames", () => {
    expect(() => assertSafeHttpsDownloadUrl("http://huggingface.co/file.gguf")).toThrow(/HTTPS/i);
    expect(() => assertSafeHttpsDownloadUrl("https://127.0.0.1/file.gguf")).toThrow(/private|loopback/i);
    expect(() => assertSafeHttpsDownloadUrl("https://169.254.169.254/latest")).toThrow(/private|loopback/i);
    expect(() => assertSafeHttpsDownloadUrl("https://10.0.0.1/file.gguf")).toThrow(/private|loopback/i);
    expect(() => assertSafeHttpsDownloadUrl("https://192.168.1.5/file.gguf")).toThrow(/private|loopback/i);
    expect(() => assertSafeHttpsDownloadUrl("https://[::1]/file.gguf")).toThrow(/private|loopback/i);
    expect(assertSafeHttpsDownloadUrl("https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf").hostname).toBe("huggingface.co");

    expect(() => buildHuggingFaceResolveUrl("LiquidAI/LFM3-1.7B-GGUF", "../escape.gguf")).toThrow(/unsafe/i);
    expect(() => buildHuggingFaceResolveUrl("LiquidAI/LFM3-1.7B-GGUF", "C:\\evil.gguf")).toThrow(/unsafe/i);
    expect(() => buildHuggingFaceResolveUrl("bad repo/name", "model.gguf")).toThrow(/Invalid Hugging Face/i);
  });

  it("strips Authorization on cross-origin HTTPS redirects, blocks unsafe redirects, and writes atomically", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-dl-"));
    try {
      const seenHeaders: Array<{ url: string; auth: string | null }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        seenHeaders.push({ url, auth: headers.get("authorization") });

        if (url === "https://huggingface.co/test/repo/resolve/main/model.gguf") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn-lfs.hf.co/blobs/abc123" },
          });
        }
        if (url === "https://cdn-lfs.hf.co/blobs/abc123") {
          return new Response("gguf-bytes", {
            status: 200,
            headers: { "content-length": "10" },
          });
        }
        if (url === "https://huggingface.co/evil-redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://127.0.0.1:8080/internal" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const destPath = path.join(tmpDir, "model.gguf");
      const result = await downloadFileWithProgress(
        "https://huggingface.co/test/repo/resolve/main/model.gguf",
        destPath,
        {
          fetchImpl: mockFetch,
          initialOriginAuth: "Bearer secret-hf-token",
        },
      );

      expect(result.bytesWritten).toBe(10);
      expect(fs.readFileSync(destPath, "utf8")).toBe("gguf-bytes");
      expect(fs.existsSync(`${destPath}.part`)).toBe(false);
      // Auth token sent ONLY to initial origin, stripped on CDN redirect
      expect(seenHeaders[0]?.auth).toBe("Bearer secret-hf-token");
      expect(seenHeaders[1]?.auth).toBeNull();

      await expect(
        downloadFileWithProgress("https://huggingface.co/evil-redirect", path.join(tmpDir, "bad.gguf"), {
          fetchImpl: mockFetch,
        }),
      ).rejects.toThrow(/private|loopback/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("picks Windows CPU/Vulkan archive from GitHub releases list even when top semantic release has no zips", async () => {
    const mockReleases = [
      { tag_name: "v1.1.1", draft: false, assets: [] },
      {
        tag_name: "b13171",
        draft: false,
        assets: [
          {
            name: "llama-b13171-bin-win-cpu-x64.zip",
            size: 25_000_000,
            browser_download_url:
              "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cpu-x64.zip",
          },
          {
            name: "llama-b13171-bin-win-vulkan-x64.zip",
            size: 38_000_000,
            browser_download_url:
              "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-vulkan-x64.zip",
          },
        ],
      },
    ];

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(mockReleases), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const cpu = await findLatestLlamaWindowsAsset("cpu", { arch: "x64", fetchImpl: mockFetch });
    expect(cpu.tag).toBe("b13171");
    expect(cpu.name).toBe("llama-b13171-bin-win-cpu-x64.zip");

    const vulkan = await findLatestLlamaWindowsAsset("vulkan", { arch: "x64", fetchImpl: mockFetch });
    expect(vulkan.name).toBe("llama-b13171-bin-win-vulkan-x64.zip");
  });

  it("discovers llama-server.exe in %APPDATA%\\Karta\\bin and WinGet Links without needing PATH refresh", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-bin-"));
    try {
      const appData = path.join(tmpDir, "Roaming");
      const localAppData = path.join(tmpDir, "Local");
      const managedExe = path.join(appData, "Karta", "bin", "llama-server.exe");
      const wingetExe = path.join(localAppData, "Microsoft", "WinGet", "Links", "llama-server.exe");

      fs.mkdirSync(path.dirname(wingetExe), { recursive: true });
      fs.writeFileSync(wingetExe, "stub");

      expect(
        findInstalledLlamaServer({
          platform: "win32",
          env: { APPDATA: appData, LOCALAPPDATA: localAppData, PATH: "" },
        }),
      ).toBe(wingetExe);

      fs.mkdirSync(path.dirname(managedExe), { recursive: true });
      fs.writeFileSync(managedExe, "stub");

      // Karta's own managed bin directory takes precedence over WinGet links.
      expect(
        findInstalledLlamaServer({
          platform: "win32",
          env: { APPDATA: appData, LOCALAPPDATA: localAppData, PATH: "" },
        }),
      ).toBe(managedExe);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks IPv4-mapped IPv6, localhost./*.localhost, CGNAT, multicast, ULA, link-local, and NAT64 SSRF targets", () => {
    const blocked = [
      "https://[::ffff:127.0.0.1]/x",
      "https://[::ffff:7f00:1]/x",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
      "https://[::ffff:a9fe:a9fe]/latest",
      "https://[::ffff:10.0.0.1]/x",
      "https://[::ffff:172.16.0.1]/x",
      "https://[::ffff:192.168.1.1]/x",
      "https://[::ffff:100.64.0.1]/x",
      "https://[::ffff:0.0.0.1]/x",
      "https://[::ffff:224.0.0.1]/x",
      "https://[::ffff:240.0.0.1]/x",
      "https://localhost/x",
      "https://localhost./x",
      "https://sub.localhost/x",
      "https://a.b.localhost./x",
      "https://100.64.0.1/x",
      "https://172.16.0.1/x",
      "https://172.31.255.254/x",
      "https://0.0.0.0/x",
      "https://224.0.0.1/x",
      "https://240.0.0.1/x",
      "https://255.255.255.255/x",
      "https://[::]/x",
      "https://[fc00::1]/x",
      "https://[fd12:3456::1]/x",
      "https://[fe80::1]/x",
      "https://[ff02::1]/x",
      "https://[64:ff9b::127.0.0.1]/x",
      "https://[64:ff9b::7f00:1]/x",
    ];
    for (const url of blocked) {
      expect(() => assertSafeHttpsDownloadUrl(url), `expected blocked: ${url}`).toThrow(
        /private|loopback/i,
      );
    }

    expect(assertSafeHttpsDownloadUrl("https://1.1.1.1/file.gguf").hostname).toBe("1.1.1.1");
    expect(assertSafeHttpsDownloadUrl("https://[2606:4700::6810:85e5]/file.gguf").hostname).toBe(
      "[2606:4700::6810:85e5]",
    );
  });

  it("rejects . / .. segments in HF repo IDs and unsafe filenames, and resolves PowerShell/WinGet safely", () => {
    expect(() => buildHuggingFaceResolveUrl("../api", "model.gguf")).toThrow(/Invalid Hugging Face/i);
    expect(() => buildHuggingFaceResolveUrl("org/..", "model.gguf")).toThrow(/Invalid Hugging Face/i);
    expect(() => buildHuggingFaceResolveUrl("./org", "model.gguf")).toThrow(/Invalid Hugging Face/i);
    expect(() => buildHuggingFaceResolveUrl("org/.", "model.gguf")).toThrow(/Invalid Hugging Face/i);
    expect(() => buildHuggingFaceResolveUrl("org/repo", ".")).toThrow(/unsafe/i);
    expect(() => buildHuggingFaceResolveUrl("org/repo", "model.gguf:ads")).toThrow(/unsafe/i);

    expect(getWindowsPowerShellPath({ SystemRoot: "D:\\Windows" })).toBe(
      path.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-winget-"));
    try {
      const fakeDirAsExe = path.join(tmpDir, "dirbin", "winget.exe");
      fs.mkdirSync(fakeDirAsExe, { recursive: true });
      const realDir = path.join(tmpDir, "realbin");
      fs.mkdirSync(realDir, { recursive: true });
      const realWinget = path.join(realDir, "winget.exe");
      fs.writeFileSync(realWinget, "stub");

      // Non-absolute PATH entries (like ".") and directory named winget.exe must be skipped.
      expect(
        findWingetBinary("win32", {
          LOCALAPPDATA: path.join(tmpDir, "missing-local"),
          PATH: `.${path.delimiter}${path.join(tmpDir, "dirbin")}`,
        }),
      ).toBeUndefined();

      // Quoted absolute PATH entry with real file is resolved to its absolute path.
      expect(
        findWingetBinary("win32", {
          LOCALAPPDATA: path.join(tmpDir, "missing-local"),
          PATH: `"${realDir}"`,
        }),
      ).toBe(realWinget);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates download completeness, cleans .part on truncation/error/abort, drops auth permanently across redirects, and handles HF skip/re-download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-dl-edge-"));
    try {
      // Truncated download (Content-Length 100, stream returns 10 bytes)
      const truncDest = path.join(tmpDir, "trunc.gguf");
      await expect(
        downloadFileWithProgress("https://huggingface.co/test/repo/resolve/main/trunc.gguf", truncDest, {
          fetchImpl: async () =>
            new Response("0123456789", { status: 200, headers: { "content-length": "100" } }),
        }),
      ).rejects.toThrow(/Incomplete download/i);
      expect(fs.existsSync(truncDest)).toBe(false);
      expect(fs.existsSync(`${truncDest}.part`)).toBe(false);

      // 0-byte download rejected & cleaned up
      const emptyDest = path.join(tmpDir, "empty.gguf");
      await expect(
        downloadFileWithProgress("https://huggingface.co/test/repo/resolve/main/empty.gguf", emptyDest, {
          fetchImpl: async () => new Response(new Uint8Array(0), { status: 200 }),
        }),
      ).rejects.toThrow(/0 bytes/i);
      expect(fs.existsSync(emptyDest)).toBe(false);
      expect(fs.existsSync(`${emptyDest}.part`)).toBe(false);

      // Mid-stream read error surfaces original error and cleans up .part
      const errDest = path.join(tmpDir, "err.gguf");
      await expect(
        downloadFileWithProgress("https://huggingface.co/test/repo/resolve/main/err.gguf", errDest, {
          fetchImpl: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                },
                pull(controller) {
                  controller.error(new Error("simulated-socket-reset"));
                },
              }),
              { status: 200 },
            ),
        }),
      ).rejects.toThrow(/simulated-socket-reset/);
      expect(fs.existsSync(errDest)).toBe(false);
      expect(fs.existsSync(`${errDest}.part`)).toBe(false);

      // Mid-stream abort cleans up .part
      const abortDest = path.join(tmpDir, "abort.gguf");
      const ac = new AbortController();
      await expect(
        downloadFileWithProgress("https://huggingface.co/test/repo/resolve/main/abort.gguf", abortDest, {
          signal: ac.signal,
          fetchImpl: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new Uint8Array([9, 8, 7]));
                  ac.abort();
                },
              }),
              { status: 200 },
            ),
        }),
      ).rejects.toThrow(/abort/i);
      expect(fs.existsSync(abortDest)).toBe(false);
      expect(fs.existsSync(`${abortDest}.part`)).toBe(false);

      // Cross-origin bounce A -> B -> A permanently drops initialOriginAuth
      const bounceAuth: Array<{ url: string; auth: string | null }> = [];
      const bounceDest = path.join(tmpDir, "bounce.gguf");
      const bounceFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        bounceAuth.push({ url, auth: new Headers(init?.headers).get("authorization") });
        if (url === "https://huggingface.co/start") {
          return new Response(null, { status: 302, headers: { location: "https://cdn.hf.co/mid" } });
        }
        if (url === "https://cdn.hf.co/mid") {
          return new Response(null, { status: 302, headers: { location: "https://huggingface.co/final" } });
        }
        return new Response("ok-data", { status: 200, headers: { "content-length": "7" } });
      };
      await downloadFileWithProgress("https://huggingface.co/start", bounceDest, {
        fetchImpl: bounceFetch,
        initialOriginAuth: "Bearer secret-token",
      });
      expect(bounceAuth).toEqual([
        { url: "https://huggingface.co/start", auth: "Bearer secret-token" },
        { url: "https://cdn.hf.co/mid", auth: null },
        { url: "https://huggingface.co/final", auth: null },
      ]);

      // Redirect loop bound, HTTPS->HTTP downgrade, and HTTP 404
      await expect(
        downloadFileWithProgress("https://huggingface.co/loop", path.join(tmpDir, "loop.gguf"), {
          fetchImpl: async () =>
            new Response(null, { status: 302, headers: { location: "https://huggingface.co/loop" } }),
        }),
      ).rejects.toThrow(/Too many redirects/i);

      await expect(
        downloadFileWithProgress("https://huggingface.co/downgrade", path.join(tmpDir, "dg.gguf"), {
          fetchImpl: async () =>
            new Response(null, { status: 302, headers: { location: "http://cdn.hf.co/plain" } }),
        }),
      ).rejects.toThrow(/HTTPS/i);

      await expect(
        downloadFileWithProgress("https://huggingface.co/missing", path.join(tmpDir, "404.gguf"), {
          fetchImpl: async () => new Response("nope", { status: 404, statusText: "Not Found" }),
        }),
      ).rejects.toThrow(/HTTP 404/i);

      // downloadHuggingFaceFile skips existing non-empty file and re-downloads 0-byte file
      const modelsDir = path.join(tmpDir, "models");
      fs.mkdirSync(modelsDir, { recursive: true });
      fs.writeFileSync(path.join(modelsDir, "existing.gguf"), "non-empty");
      let fetchCalls = 0;
      const hfFetch: typeof fetch = async () => {
        fetchCalls++;
        return new Response("fresh-weights", { status: 200, headers: { "content-length": "13" } });
      };
      const skippedRes = await downloadHuggingFaceFile("LiquidAI/LFM3-1.7B-GGUF", "existing.gguf", modelsDir, {
        fetchImpl: hfFetch,
      });
      expect(skippedRes.skipped).toBe(true);
      expect(fetchCalls).toBe(0);

      fs.writeFileSync(path.join(modelsDir, "zero.gguf"), "");
      const redownloadedRes = await downloadHuggingFaceFile("LiquidAI/LFM3-1.7B-GGUF", "zero.gguf", modelsDir, {
        fetchImpl: hfFetch,
      });
      expect(redownloadedRes.skipped).toBe(false);
      expect(redownloadedRes.bytesWritten).toBe(13);
      expect(fetchCalls).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe.runIf(process.platform === "win32")("Windows safe zip extraction & Zip-Slip protection", () => {
    it("flattens single-root llama.cpp zip and cleans temporary zip in downloadAndInstallLlamaZip", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-zip-ok-"));
      try {
        const goodZip = createTestZipBuffer([
          { name: "llama-b13171/llama-server.exe", content: "MZ-fake-llama" },
          { name: "llama-b13171/ggml.dll", content: "MZ-fake-dll" },
          { name: "llama-b13171/sub/readme.txt", content: "hello" },
        ]);

        const mockFetch: typeof fetch = async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes("api.github.com")) {
            return new Response(
              JSON.stringify([
                {
                  tag_name: "b13171",
                  draft: false,
                  assets: [
                    {
                      name: `llama-b13171-bin-win-cpu-${process.arch === "arm64" ? "arm64" : "x64"}.zip`,
                      size: goodZip.byteLength,
                      browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama.zip",
                    },
                  ],
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(new Uint8Array(goodZip), {
            status: 200,
            headers: { "content-length": String(goodZip.byteLength) },
          });
        };

        const binDir = path.join(tmpDir, "bin");
        const installed = await downloadAndInstallLlamaZip("cpu", { binDir, fetchImpl: mockFetch });
        expect(installed.tag).toBe("b13171");
        expect(installed.binaryPath).toBe(path.join(binDir, "llama-server.exe"));
        expect(fs.readFileSync(path.join(binDir, "llama-server.exe"), "utf8")).toBe("MZ-fake-llama");
        expect(fs.readFileSync(path.join(binDir, "ggml.dll"), "utf8")).toBe("MZ-fake-dll");
        expect(fs.readFileSync(path.join(binDir, "sub", "readme.txt"), "utf8")).toBe("hello");
        // Temp zip removed in finally
        expect(fs.readdirSync(binDir).filter((f) => f.endsWith(".zip"))).toEqual([]);

        // Missing llama-server.exe throws clear error and still cleans up temp zip
        const noBinZip = createTestZipBuffer([{ name: "llama-b13171/other.dll", content: "dll" }]);
        const binDir2 = path.join(tmpDir, "bin2");
        await expect(
          downloadAndInstallLlamaZip("cpu", {
            binDir: binDir2,
            fetchImpl: async (input) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              if (url.includes("api.github.com")) return mockFetch(input);
              return new Response(new Uint8Array(noBinZip), {
                status: 200,
                headers: { "content-length": String(noBinZip.byteLength) },
              });
            },
          }),
        ).rejects.toThrow(/llama-server\.exe was not found/i);
        expect(fs.readdirSync(binDir2).filter((f) => f.endsWith(".zip"))).toEqual([]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects Zip-Slip, colon/stale-$targetPath overwrite, unsafe single-root prefixes, and count/size caps without partial extraction", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-zip-evil-"));
      try {
        const cases: Array<{ label: string; entries: Array<{ name: string; content: string }> }> = [
          {
            label: "dotdot-posix",
            entries: [
              { name: "good.exe", content: "ok" },
              { name: "../escape.txt", content: "pwned" },
            ],
          },
          {
            label: "dotdot-win",
            entries: [
              { name: "good.exe", content: "ok" },
              { name: "..\\escape-win.txt", content: "pwned" },
            ],
          },
          {
            label: "colon-stale-target",
            entries: [
              { name: "good.exe", content: "ORIGINAL" },
              { name: "bad:colon.txt", content: "OVERWRITTEN" },
            ],
          },
          {
            label: "shared-dotdot-root",
            entries: [
              { name: "../shared/a.txt", content: "pwned" },
              { name: "../shared/b.txt", content: "pwned" },
            ],
          },
          {
            label: "leading-slash",
            entries: [{ name: "/leading/a.txt", content: "pwned" }],
          },
        ];

        for (const tc of cases) {
          const zipPath = path.join(tmpDir, `${tc.label}.zip`);
          const destDir = path.join(tmpDir, `out-${tc.label}`);
          fs.writeFileSync(zipPath, createTestZipBuffer(tc.entries));

          let caughtError: Error | undefined;
          try {
            extractZipSafeWindows(zipPath, destDir);
          } catch (err) {
            caughtError = err instanceof Error ? err : new Error(String(err));
          }
          expect(caughtError, `expected ${tc.label} to throw`).toBeDefined();
          // Concise error should NOT dump PowerShell script body
          expect(caughtError!.message).not.toContain("Add-Type -AssemblyName");
          // 2-pass validation: zero partial files extracted (including good.exe!)
          expect(fs.readdirSync(destDir)).toEqual([]);
          expect(fs.existsSync(path.join(tmpDir, "escape.txt"))).toBe(false);
          expect(fs.existsSync(path.join(tmpDir, "escape-win.txt"))).toBe(false);
        }

        // Entry count & uncompressed size caps
        const capZip = path.join(tmpDir, "cap.zip");
        fs.writeFileSync(
          capZip,
          createTestZipBuffer([
            { name: "a.txt", content: "1234567890" },
            { name: "b.txt", content: "1234567890" },
            { name: "c.txt", content: "1234567890" },
          ]),
        );
        expect(() => extractZipSafeWindows(capZip, path.join(tmpDir, "cap-count"), { maxEntries: 2 })).toThrow(
          /maximum entry limit/i,
        );
        expect(() => extractZipSafeWindows(capZip, path.join(tmpDir, "cap-size"), { maxTotalBytes: 15 })).toThrow(
          /uncompressed size limit/i,
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it("sanitizes reserved JS aliases, strips single/double quotes, and enforces re-run/mode-switch & external trust rules", () => {
    expect(sanitizeAliasFromFilename("__proto__.gguf")).toBe("custom-gguf");
    expect(sanitizeAliasFromFilename("constructor.gguf")).toBe("custom-gguf");
    expect(sanitizeAliasFromFilename("prototype.gguf")).toBe("custom-gguf");
    expect(sanitizeAliasFromFilename("My Custom (Q4).gguf")).toBe("my-custom-q4");

    expect(stripWrappingQuotes('"C:\\Models\\a.gguf"')).toBe("C:\\Models\\a.gguf");
    expect(stripWrappingQuotes("'C:\\Models\\a.gguf'")).toBe("C:\\Models\\a.gguf");

    expect(() =>
      buildSetupConfig({
        hardwareTier: "auto",
        mode: "local-only",
        coreModelChoice: { kind: "custom-file", alias: "__proto__", filePath: "D:\\a.gguf" },
        visionModelChoice: "ask-user",
      }),
    ).toThrow(/reserved/i);

    // Existing cloud config with asr_fallback, remote + loopback custom providers, modelsDir, per-model ctx_size
    const existingCloud = buildSetupConfig({
      hardwareTier: "standard",
      mode: "local-plus-cloud",
      coreModelChoice: { kind: "catalog", entry: findLocalModelEntry("lfm3-1.7b-q8")! },
      visionModelChoice: "cloud",
      cloud: {
        providerId: "openrouter",
        modelId: "qwen/qwen3-8b",
        roles: "planner+vision",
        customBaseURL: "https://openrouter.ai/api/v1",
      },
    });
    existingCloud.brain.asr_fallback = "google:gemini-3.8-flash";
    existingCloud.local.modelsDir = "D:\\CustomModels";
    existingCloud.local.ctx_size = 12288;
    existingCloud.local.models["lfm3-1.7b-q8"]!.ctx_size = 4096;
    existingCloud.custom_providers.openrouter = {
      baseURL: "https://openrouter.ai/api/v1",
      keyName: "OPENROUTER_API_KEY",
      headers: { "HTTP-Referer": "https://karta.local" },
    };
    existingCloud.custom_providers.litellm = {
      baseURL: "http://127.0.0.1:4000/v1",
    };

    // Re-running local-plus-cloud on same custom provider preserves keyName & headers
    const rerunCloud = buildSetupConfig({
      hardwareTier: "standard",
      mode: "local-plus-cloud",
      coreModelChoice: { kind: "preserve" },
      visionModelChoice: "cloud",
      cloud: {
        providerId: "openrouter",
        modelId: "qwen/qwen3-14b",
        roles: "planner+vision",
        customBaseURL: "https://openrouter.ai/api/v1",
      },
      existingConfig: existingCloud,
    });
    expect(rerunCloud.brain.fast).toBe("local:lfm3-1.7b-q8"); // preserved on "Skip download"
    expect(rerunCloud.custom_providers.openrouter?.keyName).toBe("OPENROUTER_API_KEY");
    expect(rerunCloud.custom_providers.openrouter?.headers).toEqual({ "HTTP-Referer": "https://karta.local" });
    expect(rerunCloud.local.models["lfm3-1.7b-q8"]?.ctx_size).toBe(4096);

    // Switching to local-only clears asr_fallback and remote custom_providers, keeps loopback proxy & modelsDir & per-model ctx_size
    const switchedLocal = buildSetupConfig({
      hardwareTier: "standard",
      mode: "local-only",
      coreModelChoice: { kind: "catalog", entry: findLocalModelEntry("lfm3-1.7b-q8")! },
      visionModelChoice: "ask-user",
      existingConfig: existingCloud,
    });
    expect(switchedLocal.brain.asr_fallback).toBeUndefined();
    expect(switchedLocal.custom_providers.openrouter).toBeUndefined();
    expect(switchedLocal.custom_providers.litellm?.baseURL).toBe("http://127.0.0.1:4000/v1");
    expect(switchedLocal.local.modelsDir).toBe("D:\\CustomModels");
    expect(switchedLocal.local.ctx_size).toBe(12288);
    expect(switchedLocal.local.models["lfm3-1.7b-q8"]?.ctx_size).toBe(4096);

    const switchedBrain = createKartaBrain({
      config: switchedLocal,
      env: {},
      keyStore: new MemoryKeyStore(),
      usageFilePath: null,
    });
    expect(switchedBrain.isLocalOnly).toBe(true);

    // External trust rejects absolute custom GGUF paths and '/' local model names, and strips modelsDir/keyName/headers
    expect(() =>
      buildSetupConfig({
        hardwareTier: "auto",
        mode: "local-only",
        coreModelChoice: { kind: "custom-file", alias: "my-gguf", filePath: "D:\\Models\\a.gguf" },
        visionModelChoice: "ask-user",
        trust: "external",
      }),
    ).toThrow(/External --config/i);

    expect(() =>
      buildSetupConfig({
        hardwareTier: "auto",
        mode: "existing-server",
        existingServerUrl: "http://127.0.0.1:1234/v1",
        existingServerModel: "lmstudio-community/gemma-4",
        coreModelChoice: { kind: "default" },
        visionModelChoice: "ask-user",
        trust: "external",
      }),
    ).toThrow(/External --config/i);

    const validExternal = buildSetupConfig({
      hardwareTier: "auto",
      mode: "local-plus-cloud",
      coreModelChoice: { kind: "custom-file", alias: "my-gguf", filePath: "my-gguf.gguf" },
      visionModelChoice: "ask-user",
      cloud: {
        providerId: "openrouter",
        modelId: "qwen/qwen3-8b",
        roles: "planner",
        customBaseURL: "https://openrouter.ai/api/v1",
      },
      existingConfig: existingCloud,
      trust: "external",
    });
    expect(validExternal.local.modelsDir).toBeUndefined();
    expect(validExternal.custom_providers.openrouter).toEqual({ baseURL: "https://openrouter.ai/api/v1" });
    // Round-tripping through YAML must pass ExternalBrainConfigSchema!
    expect(() => parseExternalConfigYaml(serializeConfigYaml(validExternal))).not.toThrow();
  });

  it("fails cleanly on non-TTY setup and handles CLI flag/subcommand edge cases", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-cli-edge-"));
    try {
      const cfgPath = path.join(tmpDir, "non-tty.yaml");
      const wizardCode = await runSetupWizard({ configPath: cfgPath, isInteractive: false });
      expect(wizardCode).toBe(1);
      expect(fs.existsSync(cfgPath)).toBe(false);
      expect(errSpy.mock.calls.flat().join("\n")).toContain("karta init --yes");

      errSpy.mockClear();
      expect(await runCli(["models"])).toBe(1);
      const modelsErr = errSpy.mock.calls.flat().join("\n");
      expect(modelsErr).toContain("Usage: karta models list");
      expect(modelsErr).not.toContain('Unknown command: "models"');

      errSpy.mockClear();
      expect(await runCli(["setup", "--config"])).toBe(1);
      expect(errSpy.mock.calls.flat().join("\n")).toContain("Missing value for --config");

      errSpy.mockClear();
      expect(await runCli(["init", "--config", "--force"])).toBe(1);
      expect(errSpy.mock.calls.flat().join("\n")).toContain("Missing value for --config");

      errSpy.mockClear();
      expect(await runCli(["brain", "set", "vision"])).toBe(1);
      expect(errSpy.mock.calls.flat().join("\n")).toContain("|ask-user");

      const yInitPath = path.join(tmpDir, "y-init.yaml");
      expect(await runCli(["-y", "init", "--config", yInitPath])).toBe(0);
      expect(fs.existsSync(yInitPath)).toBe(true);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("interactive runSetupWizard flows", () => {
  beforeEach(() => {
    promptMocks.select.mockReset();
    promptMocks.text.mockReset();
    promptMocks.confirm.mockReset();
    promptMocks.password.mockReset();
    promptMocks.spinner.mockReset();
    promptMocks.intro.mockReset();
    promptMocks.outro.mockReset();
    promptMocks.cancel.mockReset();
    promptMocks.note.mockReset();
    promptMocks.log.info.mockReset();
    promptMocks.log.success.mockReset();
    promptMocks.log.step.mockReset();
    promptMocks.log.warn.mockReset();
    promptMocks.log.error.mockReset();
  });

  it("exits 130 on pre-save cancel and exits 0 if cancelled after config.yaml is saved at verification prompt", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-wiz-cancel-"));
    const prevAppData = process.env.APPDATA;
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevPath = process.env.PATH;
    try {
      process.env.APPDATA = tmpDir;
      process.env.LOCALAPPDATA = path.join(tmpDir, "Local");
      process.env.PATH = "";
      const cfgPath = path.join(tmpDir, "Karta", "config.yaml");

      // Pre-save cancel at hardware tier prompt -> exit 130, no file written
      promptMocks.select.mockResolvedValueOnce(CANCEL_SYMBOL);
      const preCancelCode = await runSetupWizard({
        configPath: cfgPath,
        keyStore: new MemoryKeyStore(),
        isInteractive: true,
      });
      expect(preCancelCode).toBe(130);
      expect(fs.existsSync(cfgPath)).toBe(false);
      expect(promptMocks.cancel).toHaveBeenCalledWith("Setup cancelled. No changes were made.");

      // Post-save cancel at final verify prompt (existing-server mode) -> exit 0, config IS saved
      promptMocks.cancel.mockReset();
      promptMocks.select
        .mockResolvedValueOnce("standard") // hardware tier
        .mockResolvedValueOnce("existing-server"); // mode
      promptMocks.text
        .mockResolvedValueOnce("http://127.0.0.1:11434/v1")
        .mockResolvedValueOnce("lfm3-1.7b");
      promptMocks.confirm.mockResolvedValueOnce(CANCEL_SYMBOL); // cancel at verify prompt

      const runVerify = vi.fn().mockResolvedValue(0);
      const postCancelCode = await runSetupWizard({
        configPath: cfgPath,
        keyStore: new MemoryKeyStore(),
        isInteractive: true,
        runVerification: runVerify,
      });
      expect(postCancelCode).toBe(0);
      expect(fs.existsSync(cfgPath)).toBe(true);
      expect(runVerify).not.toHaveBeenCalled();
      expect(promptMocks.cancel).not.toHaveBeenCalled();
      expect(promptMocks.outro).toHaveBeenCalledWith(expect.stringContaining("Configuration saved"));
    } finally {
      process.env.APPDATA = prevAppData;
      process.env.LOCALAPPDATA = prevLocalAppData;
      process.env.PATH = prevPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers from malformed YAML, honors custom trusted local.modelsDir, defaults GPU tier to Vulkan, and downgrades Gemma on licence decline", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-wiz-rerun-"));
    const prevAppData = process.env.APPDATA;
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevPath = process.env.PATH;
    try {
      process.env.APPDATA = tmpDir;
      process.env.LOCALAPPDATA = path.join(tmpDir, "Local");
      process.env.PATH = "";
      const cfgPath = path.join(tmpDir, "Karta", "config.yaml");
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

      // Malformed existing config.yaml should warn and recover instead of crashing
      fs.writeFileSync(cfgPath, "brain:\n  fast: [broken yaml\n", "utf8");
      promptMocks.select
        .mockResolvedValueOnce("gpu") // hardware tier -> should default llama runtime to zip-vulkan
        .mockResolvedValueOnce("local-only") // mode
        .mockResolvedValueOnce("skip") // skip llama-server install
        .mockResolvedValueOnce("lfm3-1.7b") // core model (not on disk -> triggers licence gate)
        .mockResolvedValueOnce("gemma-4-e2b"); // vision model (not on disk -> triggers licence gate)
      promptMocks.confirm.mockResolvedValueOnce(false); // decline licence gate -> 0 downloads, gemma -> ask-user

      const code1 = await runSetupWizard({
        configPath: cfgPath,
        keyStore: new MemoryKeyStore(),
        isInteractive: true,
      });
      expect(code1).toBe(0);
      expect(promptMocks.log.warn).toHaveBeenCalledWith(
        expect.stringContaining("could not be parsed"),
      );
      // Verify GPU boost defaulted runtime prompt to zip-vulkan on Windows
      if (process.platform === "win32") {
        const runtimeSelectCall = promptMocks.select.mock.calls[2]?.[0] as { initialValue?: string };
        expect(runtimeSelectCall?.initialValue).toBe("zip-vulkan");
      }
      // Verify core model picker includes minTier and approxRamGb hints
      const coreSelectCall = promptMocks.select.mock.calls[3]?.[0] as {
        options?: Array<{ value: string; hint?: string }>;
      };
      const lfmOption = coreSelectCall?.options?.find((o) => o.value === "lfm3-1.7b");
      expect(lfmOption?.hint).toContain("RAM");
      expect(lfmOption?.hint).toContain("min lite");

      const saved1 = loadConfig(cfgPath, { trust: "trusted" }).config;
      expect(saved1.brain.vision).toBe("ask-user"); // downgraded because licence declined

      // Trusted custom local.modelsDir is honored when checking existing GGUFs without a licence prompt
      const customModelsDir = path.join(tmpDir, "MyModels");
      fs.mkdirSync(customModelsDir, { recursive: true });
      fs.writeFileSync(path.join(customModelsDir, "LFM3-1.7B-Q4_K_M.gguf"), "fake-weights");
      saved1.local.modelsDir = customModelsDir;
      saveConfig(saved1, cfgPath);

      promptMocks.select.mockReset();
      promptMocks.confirm.mockReset();
      promptMocks.log.success.mockReset();
      promptMocks.select
        .mockResolvedValueOnce("lite") // lite tier skips vision prompt
        .mockResolvedValueOnce("local-only")
        .mockResolvedValueOnce("skip") // llama-server
        .mockResolvedValueOnce("lfm3-1.7b"); // already in customModelsDir!

      const code2 = await runSetupWizard({
        configPath: cfgPath,
        keyStore: new MemoryKeyStore(),
        isInteractive: true,
      });
      expect(code2).toBe(0);
      expect(promptMocks.confirm).not.toHaveBeenCalled(); // no licence gate because found in customModelsDir
      expect(promptMocks.log.success).toHaveBeenCalledWith(
        expect.stringContaining(customModelsDir),
      );
    } finally {
      process.env.APPDATA = prevAppData;
      process.env.LOCALAPPDATA = prevLocalAppData;
      process.env.PATH = prevPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
