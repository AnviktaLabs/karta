import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import type { Update } from "grammy/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
  DESKTOP_LOCKED_MESSAGE_HINGLISH,
  GatewaySessionManager,
  InvalidPngError,
  T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
  TELEGRAM_BOT_TOKEN_VAULT_KEY,
  TELEGRAM_HANDOVER_MESSAGES,
  TELEGRAM_KILL_SWITCH_CONFIRMED_HINGLISH,
  TELEGRAM_PRIVACY_NOTICE,
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  TelegramPairingManager,
  TelegramRemoteAdapter,
  TelegramStatusSchema,
  UNPAIRED_USER_REJECTION_HINGLISH,
  UnredactedScreenshotError,
  buildNumberedMarkPrompt,
  classifyTelegramTaskCategory,
  createOfflineBotInfo,
  createOfflineTelegramApiTransformer,
  createSolidRgbaPng,
  decodePngToRgba,
  deleteTelegramBotToken,
  encodeRgbaToPng,
  generateQrCode,
  hasTelegramBotToken,
  isPngBuffer,
  maskTelegramBotToken,
  parseNumberedMarkReply,
  readTelegramBotToken,
  renderNumberedMarkScreenshot,
  storeTelegramBotToken,
  type NumberedMarkCandidate,
  type TelegramCommandInput,
  type TelegramKillSwitchEvent,
  type VaultResolver,
} from "./index.js";

// ============================================================================
// Test Helpers (100% Offline, Isolated Temp Dirs, Mock Vault)
// ============================================================================

const TEST_BOT_TOKEN = "123456789:AAFakeTestBotToken_0123456789abcdef";

const TEST_BOT_INFO = createOfflineBotInfo({
  id: 123456789,
  first_name: "Karta Local Bot",
  username: "karta_test_bot",
});

function createInMemoryVault(): VaultResolver & {
  apiKeys: Map<string, string>;
  domainSecrets: Map<string, { value: string; target: string }>;
} {
  const apiKeys = new Map<string, string>();
  const domainSecrets = new Map<string, { value: string; target: string }>();

  return {
    namespace: "karta/test-vault/",
    apiKeys,
    domainSecrets,
    resolveForTarget(key: string, target: string) {
      const secret = domainSecrets.get(key);
      if (!secret) {
        return { allowed: false, key, target, reason: "not_found" as const };
      }
      if (secret.target !== target) {
        return {
          allowed: false,
          key,
          target,
          reason: "target_not_allowed" as const,
        };
      }
      return {
        allowed: true,
        key,
        target,
        value: secret.value,
        matchedBinding: secret.target,
      };
    },
    getApiKey(provider: string) {
      return apiKeys.get(provider) ?? null;
    },
    setApiKey(provider: string, apiKey: string) {
      apiKeys.set(provider, apiKey);
    },
    deleteApiKey(provider: string) {
      return apiKeys.delete(provider);
    },
    hasKey(key: string) {
      return apiKeys.has(key) || domainSecrets.has(key);
    },
  };
}

let nextUpdateId = 1000;
let nextMessageId = 500;

function makeTextUpdate(
  userId: number,
  text: string,
  opts?: { chatId?: number; username?: string; firstName?: string },
): Update {
  nextUpdateId += 1;
  nextMessageId += 1;
  const chatId = opts?.chatId ?? userId;
  const entities = text.startsWith("/")
    ? [
        {
          type: "bot_command" as const,
          offset: 0,
          length: text.split(/\s+/)[0]!.length,
        },
      ]
    : undefined;
  return {
    update_id: nextUpdateId,
    message: {
      message_id: nextMessageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private", first_name: opts?.firstName ?? "Aarav" },
      from: {
        id: userId,
        is_bot: false,
        first_name: opts?.firstName ?? "Aarav",
        username: opts?.username ?? `user_${userId}`,
      },
      text,
      ...(entities ? { entities } : {}),
    },
  };
}

function makeVoiceUpdate(
  userId: number,
  fileId = "voice_file_1",
  opts?: { chatId?: number; duration?: number },
): Update {
  nextUpdateId += 1;
  nextMessageId += 1;
  const chatId = opts?.chatId ?? userId;
  return {
    update_id: nextUpdateId,
    message: {
      message_id: nextMessageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private", first_name: "Aarav" },
      from: {
        id: userId,
        is_bot: false,
        first_name: "Aarav",
        username: `user_${userId}`,
      },
      voice: {
        file_id: fileId,
        file_unique_id: `uniq_${fileId}`,
        duration: opts?.duration ?? 3,
        mime_type: "audio/ogg",
      },
    },
  };
}

function makeCallbackUpdate(
  userId: number,
  data: string,
  opts?: { chatId?: number; callbackId?: string },
): Update {
  nextUpdateId += 1;
  nextMessageId += 1;
  const chatId = opts?.chatId ?? userId;
  return {
    update_id: nextUpdateId,
    callback_query: {
      id: opts?.callbackId ?? `cbq_${nextUpdateId}`,
      from: {
        id: userId,
        is_bot: false,
        first_name: "Aarav",
        username: `user_${userId}`,
      },
      chat_instance: "inst_1",
      data,
      message: {
        message_id: nextMessageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private", first_name: "Aarav" },
        text: "Approval card",
      },
    },
  };
}

const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "karta-gateway-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

// ============================================================================
// 1. Pairing, QR Generation & Vault-Only Bot Token Tests (§5.5)
// ============================================================================

describe("TelegramPairingManager, QR generator & Vault-Only Token Store (§5.5)", () => {
  it("generates a real ISO/IEC 18004 QR code (matrix + SVG + ASCII) for Telegram deep-links", () => {
    const deepLink =
      "https://t.me/karta_test_bot?start=pair_0123456789abcdef0123456789abcdef";
    const qr = generateQrCode(deepLink);

    expect(qr.version).toBeGreaterThanOrEqual(4);
    expect(qr.version).toBeLessThanOrEqual(10);
    expect(qr.size).toBe(4 * qr.version + 17);
    expect(qr.matrix).toHaveLength(qr.size);
    expect(qr.matrix[0]).toHaveLength(qr.size);

    // Top-left, top-right, bottom-left 7x7 finder pattern outer rings + 3x3 centers
    const checkFinder = (r0: number, c0: number) => {
      for (let dr = 0; dr < 7; dr += 1) {
        for (let dc = 0; dc < 7; dc += 1) {
          const expected =
            dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
          expect(qr.matrix[r0 + dr]![c0 + dc]).toBe(expected);
        }
      }
    };
    checkFinder(0, 0);
    checkFinder(0, qr.size - 7);
    checkFinder(qr.size - 7, 0);

    // Fixed dark module at (size - 8, 8)
    expect(qr.matrix[qr.size - 8]![8]).toBe(true);

    // Compact SVG & terminal ASCII representations
    expect(qr.svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(qr.svg).toContain('<rect width="');
    expect(qr.svg).toContain('<path fill="#000000" d="M');
    expect(qr.ascii.split("\n").length).toBeGreaterThan(10);
    expect(qr.ascii).toMatch(/[█▀▄]/);
  });

  it("enforces single-use, TTL expiration, persistent paired store without bot token, and strict paired-only auth", () => {
    const dir = createTempDir();
    const storePath = path.join(dir, "telegram-paired.json");
    let fakeNow = 1_700_000_000_000;

    const pairing = new TelegramPairingManager({
      storePath,
      defaultTtlMs: 5 * 60 * 1000,
      now: () => fakeNow,
    });

    const challenge = pairing.createPairingChallenge({
      botUsername: "@karta_test_bot",
    });

    expect(challenge.token).toMatch(/^[a-f0-9]{32}$/);
    expect(challenge.pairingCode).toBe(`pair_${challenge.token}`);
    expect(challenge.deepLink).toBe(
      `https://t.me/karta_test_bot?start=pair_${challenge.token}`,
    );
    expect(challenge.startCommand).toBe(`/start pair_${challenge.token}`);
    expect(challenge.ttlSeconds).toBe(300);
    expect(challenge.privacyNotice).toBe(TELEGRAM_PRIVACY_NOTICE_TEXT);

    // Unpaired user is rejected with polite Hinglish message leaking zero internal state
    const unpairedAuth = pairing.authorizeUser(999999);
    expect(unpairedAuth.allowed).toBe(false);
    if (!unpairedAuth.allowed) {
      expect(unpairedAuth.rejectionMessage).toBe(UNPAIRED_USER_REJECTION_HINGLISH);
      expect(unpairedAuth.rejectionMessage).not.toContain(challenge.token);
    }

    // Redeem challenge once -> succeeds
    const first = pairing.redeemPairingChallenge({
      payload: challenge.startCommand,
      telegramUserId: 777001,
      chatId: 777001,
      username: "aarav_dev",
      firstName: "Aarav",
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.user.telegramUserId).toBe("777001");
      expect(first.user.screenshotRepliesEnabled).toBe(true);
      expect(first.privacyNotice).toBe(TELEGRAM_PRIVACY_NOTICE);
      expect(first.messageHinglish).toContain(TELEGRAM_PRIVACY_NOTICE);
    }

    // Replay same challenge -> rejected as already_used!
    const replay = pairing.redeemPairingChallenge({
      payload: challenge.pairingCode,
      telegramUserId: 888002,
      chatId: 888002,
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.reason).toBe("already_used");
    }

    // Expired challenge -> rejected as expired!
    const expiringChallenge = pairing.createPairingChallenge({
      botUsername: "karta_test_bot",
      ttlMs: 10_000,
    });
    fakeNow += 15_000;
    const expired = pairing.redeemPairingChallenge({
      payload: expiringChallenge.pairingCode,
      telegramUserId: 888003,
      chatId: 888003,
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.reason).toBe("expired");
    }

    // Verify JSON store on disk persists paired user and NEVER writes a bot token
    const rawJson = fs.readFileSync(storePath, "utf8");
    expect(rawJson).toContain("777001");
    expect(rawJson).not.toContain(TEST_BOT_TOKEN);
    expect(rawJson).not.toContain("botToken");
    expect(rawJson).not.toContain("telegram_bot_token");

    // Reload from disk in fresh instance
    const reloaded = new TelegramPairingManager({ storePath });
    expect(reloaded.isPairedUser(777001)).toBe(true);
    expect(reloaded.isPairedUser(888002)).toBe(false);
    expect(reloaded.listPairedDevices()).toHaveLength(1);

    // Toggle screenshots & unpair
    reloaded.setScreenshotRepliesEnabled(777001, false);
    expect(reloaded.getPairedUser(777001)?.screenshotRepliesEnabled).toBe(false);
    expect(reloaded.unpairUser(777001)).toBe(true);
    expect(reloaded.isPairedUser(777001)).toBe(false);
  });

  it("stores and retrieves the Telegram bot token strictly via VaultResolver (never plaintext disk)", async () => {
    const vault = createInMemoryVault();

    expect(await hasTelegramBotToken(vault)).toBe(false);
    expect(await readTelegramBotToken(vault)).toBeNull();

    const stored = await storeTelegramBotToken(vault, TEST_BOT_TOKEN);
    expect(stored.vaultKey).toBe(TELEGRAM_BOT_TOKEN_VAULT_KEY);
    expect(stored.masked).toBe(maskTelegramBotToken(TEST_BOT_TOKEN));
    expect(stored.masked).not.toContain("AAFakeTestBotToken");

    expect(await hasTelegramBotToken(vault)).toBe(true);
    expect(await readTelegramBotToken(vault)).toBe(TEST_BOT_TOKEN);

    // Domain-bound `resolveForTarget` fallback when `getApiKey` returns null
    expect(await deleteTelegramBotToken(vault)).toBe(true);
    expect(await readTelegramBotToken(vault)).toBeNull();
    vault.domainSecrets.set(TELEGRAM_BOT_TOKEN_VAULT_KEY, {
      value: TEST_BOT_TOKEN,
      target: "api.telegram.org",
    });
    expect(await readTelegramBotToken(vault)).toBe(TEST_BOT_TOKEN);

    // Rejects malformed bot tokens
    await expect(storeTelegramBotToken(vault, "not-a-valid-token")).rejects.toThrow(
      /Invalid Telegram bot token format/i,
    );

    // Refuses vault without setApiKey (never falls back to disk)
    const readOnlyVault: VaultResolver = {
      resolveForTarget: (key, target) => ({
        allowed: false,
        key,
        target,
        reason: "not_found",
      }),
    };
    await expect(
      storeTelegramBotToken(readOnlyVault, TEST_BOT_TOKEN),
    ).rejects.toThrow(/refusing to store Telegram bot token outside the vault/i);

    // Never leaks raw token if vault throws
    const failingVault: VaultResolver = {
      resolveForTarget: (key, target) => ({
        allowed: false,
        key,
        target,
        reason: "vault_unavailable",
      }),
      setApiKey: (_p, k) => {
        throw new Error(`Vault write boom for ${k}`);
      },
    };
    await expect(
      storeTelegramBotToken(failingVault, TEST_BOT_TOKEN),
    ).rejects.toThrow("[vault:telegram_bot_token]");
  });
});

// ============================================================================
// 2. Pure-TS PNG Codec, Numbered Marks & Reply Parser Tests (§2.3, §5.2)
// ============================================================================

describe("Pure-TS Numbered-Mark Screenshots & Deterministic Reply Parser (§2.3, §5.2)", () => {
  const sampleCandidates: NumberedMarkCandidate[] = [
    {
      index: 1,
      label: "Search Trains",
      box: { x: 20, y: 80, width: 110, height: 32 },
      ref: "@e1",
      role: "button",
    },
    {
      index: 2,
      label: "Book Now",
      box: { x: 160, y: 80, width: 100, height: 32 },
      ref: "@e2",
      role: "button",
    },
    {
      index: 3,
      label: "Train Schedule",
      box: { x: 20, y: 140, width: 120, height: 32 },
      ref: "@e3",
      role: "link",
    },
  ];

  it("round-trips RGBA PNG via pure-TS codec and rejects corrupted/non-PNG inputs", () => {
    const png = createSolidRgbaPng(64, 48, [12, 34, 56, 255]);
    expect(isPngBuffer(png)).toBe(true);
    const decoded = decodePngToRgba(png);
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(48);
    expect(decoded.data[0]).toBe(12);
    expect(decoded.data[1]).toBe(34);
    expect(decoded.data[2]).toBe(56);
    expect(decoded.data[3]).toBe(255);

    expect(() => decodePngToRgba(Buffer.from("not a png"))).toThrow(InvalidPngError);

    // Corrupt a CRC byte
    const tampered = Buffer.from(png);
    tampered[25] = (tampered[25]! ^ 0xff) & 0xff;
    expect(() => decodePngToRgba(tampered)).toThrow(InvalidPngError);
  });

  it("fails closed when screenshot is unredacted and preserves blacked-out redaction boxes pixel-for-pixel", () => {
    const rawPng = createSolidRgbaPng(320, 220, [240, 244, 248, 255]);

    // Fail-closed gate: MUST reject unredacted screenshots!
    expect(() =>
      renderNumberedMarkScreenshot({
        pngBuffer: rawPng,
        redacted: false,
        candidates: sampleCandidates,
      }),
    ).toThrow(UnredactedScreenshotError);

    // Prepare an ALREADY vault-redacted PNG with blacked-out password box at (20, 20, 120, 30)
    const img = decodePngToRgba(rawPng);
    const redactionBox = { x: 20, y: 20, width: 120, height: 30, label: "password" };
    for (let y = 20; y < 50; y += 1) {
      for (let x = 20; x < 140; x += 1) {
        const idx = (y * img.width + x) * 4;
        img.data[idx] = 0;
        img.data[idx + 1] = 0;
        img.data[idx + 2] = 0;
        img.data[idx + 3] = 255;
      }
    }
    const redactedPng = encodeRgbaToPng(img);

    // Add a 4th candidate overlapping right on top of the redacted password box!
    const candidatesWithOverlap: NumberedMarkCandidate[] = [
      ...sampleCandidates,
      {
        index: 4,
        label: "Password Field",
        box: { x: 22, y: 22, width: 110, height: 24 },
        ref: "@e4",
      },
    ];

    const marked = renderNumberedMarkScreenshot({
      pngBuffer: redactedPng,
      redacted: true,
      redactionBoxes: [redactionBox],
      candidates: candidatesWithOverlap,
    });

    expect(isPngBuffer(marked.pngBuffer)).toBe(true);
    expect(marked.width).toBe(320);
    expect(marked.height).toBe(220);
    expect(marked.badgesDrawn).toContain(1);
    expect(marked.badgesDrawn).toContain(2);
    expect(marked.badgesDrawn).toContain(3);

    const outImg = decodePngToRgba(marked.pngBuffer);

    // Verify badges were actually rendered (crimson #DC2626 pixels exist on output)
    let crimsonPixels = 0;
    for (let i = 0; i < outImg.data.length; i += 4) {
      if (
        outImg.data[i] === 220 &&
        outImg.data[i + 1] === 38 &&
        outImg.data[i + 2] === 38
      ) {
        crimsonPixels += 1;
      }
    }
    expect(crimsonPixels).toBeGreaterThan(100);

    // CRITICAL INVARIANT: EVERY SINGLE PIXEL inside the redacted box remains strictly (0,0,0,255)!
    for (let y = 20; y < 50; y += 1) {
      for (let x = 20; x < 140; x += 1) {
        const idx = (y * outImg.width + x) * 4;
        expect(outImg.data[idx]).toBe(0);
        expect(outImg.data[idx + 1]).toBe(0);
        expect(outImg.data[idx + 2]).toBe(0);
        expect(outImg.data[idx + 3]).toBe(255);
      }
    }
  });

  it("falls back to text-only numbered list when screenshotRepliesEnabled is false", () => {
    const prompt = buildNumberedMarkPrompt({
      candidates: sampleCandidates,
      screenshotRepliesEnabled: false,
      redactText: (t) => t.replace(/SECRET/g, "[vault:s]"),
    });

    expect(prompt.mode).toBe("text_only");
    expect(prompt.pngBuffer).toBeUndefined();
    expect(prompt.payload.pngBase64).toBeUndefined();
    expect(prompt.payload.redacted).toBe(true);
    expect(prompt.payload.screenshotRepliesEnabled).toBe(false);
    expect(prompt.textFallback).toContain("1. Search Trains");
    expect(prompt.textFallback).toContain("2. Book Now");
    expect(prompt.textFallback).toContain("3. Train Schedule");
  });

  it("deterministically parses Hinglish/English numbered-mark replies", () => {
    const shouldMatchIndex2 = [
      "2",
      " #2 ",
      "2.",
      "2)",
      "(2)",
      "2 number",
      "number 2",
      "option 2",
      "2 wala",
      "2 par click karo",
      "#2 click karo",
      "२",
      "do",
      "dusra",
      "do number",
      "second",
      "second button par click karo",
      "dusra option par click karo",
      "please second button par click karo",
      "@e2",
      "Book Now",
      "book now",
      "Book Now par click karo",
    ];

    for (const reply of shouldMatchIndex2) {
      const parsed = parseNumberedMarkReply(reply, sampleCandidates);
      expect(parsed.matched, `Expected "${reply}" to match candidate #2`).toBe(true);
      if (parsed.matched) {
        expect(parsed.candidate.index).toBe(2);
        expect(parsed.candidate.label).toBe("Book Now");
      }
    }

    const outOfRange = parseNumberedMarkReply("9", sampleCandidates);
    expect(outOfRange.matched).toBe(false);
    if (!outOfRange.matched) {
      expect(outOfRange.reason).toBe("out_of_range");
    }

    const ambiguous = parseNumberedMarkReply("Train", sampleCandidates);
    expect(ambiguous.matched).toBe(false);
    if (!ambiguous.matched) {
      expect(ambiguous.reason).toBe("ambiguous");
      expect(ambiguous.ambiguousCandidates?.map((c) => c.index)).toEqual([1, 3]);
    }

    const noMatch = parseNumberedMarkReply("kuch aur hi", sampleCandidates);
    expect(noMatch.matched).toBe(false);
    if (!noMatch.matched) {
      expect(noMatch.reason).toBe("no_match");
    }
  });
});

// ============================================================================
// 3. grammY TelegramRemoteAdapter Offline End-to-End Tests
// ============================================================================

describe("TelegramRemoteAdapter (grammY offline transport)", () => {
  async function createTestHarness(opts?: {
    isDesktopLocked?: () => boolean;
    onCommand?: (input: TelegramCommandInput) => Promise<string | void> | string | void;
    onVoiceNote?: (input: { audioBuffer: Buffer }) => Promise<string> | string;
    onKillSwitch?: (event: TelegramKillSwitchEvent) => void;
    redactText?: (text: string) => string;
  }) {
    const vault = createInMemoryVault();
    await storeTelegramBotToken(vault, TEST_BOT_TOKEN);

    const offlineApi = createOfflineTelegramApiTransformer();
    const sessionManager = new GatewaySessionManager({
      redactText: opts?.redactText,
    });
    const pairingManager = new TelegramPairingManager();

    const adapter = new TelegramRemoteAdapter({
      vault,
      botInfo: TEST_BOT_INFO,
      apiTransformer: offlineApi.transformer,
      sessionManager,
      pairingManager,
      isDesktopLocked: opts?.isDesktopLocked,
      onCommand: opts?.onCommand,
      onVoiceNote: opts?.onVoiceNote
        ? async (v) => ({ transcript: await opts.onVoiceNote!(v) })
        : undefined,
      fetchVoiceBuffer: async () => Buffer.from("FAKE_OGG_VOICE_BYTES"),
      onKillSwitch: opts?.onKillSwitch,
      redactText: opts?.redactText,
    });

    await adapter.init();

    // Helper: pair user 555001 via QR challenge `/start pair_<token>`
    const pairUser = async (userId = 555001) => {
      const { challenge } = adapter.startPairing();
      await adapter.handleUpdate(
        makeTextUpdate(userId, `/start ${challenge.pairingCode}`),
      );
      return challenge;
    };

    return { adapter, offlineApi, vault, sessionManager, pairingManager, pairUser };
  }

  it("pairs via /start pair_<token>, displays privacy notice, and strictly rejects unpaired users", async () => {
    const commands: TelegramCommandInput[] = [];
    const kills: TelegramKillSwitchEvent[] = [];
    const { adapter, offlineApi, sessionManager, pairUser } =
      await createTestHarness({
        onCommand: (cmd) => {
          commands.push(cmd);
          return "Command chala diya.";
        },
        onKillSwitch: (ev) => kills.push(ev),
      });

    // Unpaired user attempts text, /stop, /screenshots off, and voice note -> ALL blocked!
    await adapter.handleUpdate(makeTextUpdate(999111, "Train search karo"));
    await adapter.handleUpdate(makeTextUpdate(999111, "/stop"));
    await adapter.handleUpdate(makeTextUpdate(999111, "/screenshots off"));
    await adapter.handleUpdate(makeVoiceUpdate(999111));

    expect(commands).toHaveLength(0);
    expect(kills).toHaveLength(0);
    expect(offlineApi.calls.filter((c) => c.method === "sendMessage")).toHaveLength(4);
    for (const call of offlineApi.calls) {
      expect(call.payload["text"]).toBe(UNPAIRED_USER_REJECTION_HINGLISH);
    }

    offlineApi.reset();

    // Now pair user 555001 via QR challenge
    const challenge = await pairUser(555001);
    const pairReply = offlineApi.calls.find((c) => c.method === "sendMessage");
    expect(pairReply?.payload["text"]).toContain(TELEGRAM_PRIVACY_NOTICE);
    expect(sessionManager.getSession("telegram:555001")?.paired).toBe(true);

    // Status matches shared TelegramStatusSchema and NEVER exposes raw token
    const status = TelegramStatusSchema.parse(await adapter.getStatusAsync());
    expect(status.configured).toBe(true);
    expect(status.botUsername).toBe("karta_test_bot");
    expect(status.pairedDevices).toHaveLength(1);
    expect(status.privacyNotice).toBe(TELEGRAM_PRIVACY_NOTICE_TEXT);
    expect(JSON.stringify(status)).not.toContain(TEST_BOT_TOKEN);

    // Second user attempting to reuse same pairing code fails!
    offlineApi.reset();
    await adapter.handleUpdate(
      makeTextUpdate(999222, `/start ${challenge.pairingCode}`),
    );
    expect(adapter.pairingManager.isPairedUser(999222)).toBe(false);
    expect(String(offlineApi.calls[0]?.payload["text"])).toContain(
      "invalid ya expire",
    );
  });

  it("enforces T2 inline button approval, nonce verification, replay protection, and STRICT T3 non-voice/text refusal (§5.4)", async () => {
    const { adapter, offlineApi, pairUser } = await createTestHarness({
      onVoiceNote: () => "haan approve karo",
    });
    await pairUser(555001);
    offlineApi.reset();

    // --- T2 Approval Flow ---
    const t2Promise = adapter.requestApproval({
      approvalId: "appr-t2-1",
      taskId: "task-1",
      tier: "T2",
      summaryHinglish: "Form submit karna hai",
      domainOrApp: "gst.gov.in",
    });

    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });

    const t2Card = offlineApi.calls.find((c) => c.method === "sendMessage")!;
    expect(String(t2Card.payload["text"])).toContain("[T2 APPROVAL]");
    expect(String(t2Card.payload["text"])).toContain("gst.gov.in");

    const markup = t2Card.payload["reply_markup"] as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const approveData = markup.inline_keyboard[0]![0]!.callback_data;
    expect(approveData.length).toBeLessThanOrEqual(64);

    // Unpaired attacker trying to click the button -> blocked!
    await adapter.handleUpdate(makeCallbackUpdate(999999, approveData));
    const attackerAnswer = offlineApi.calls.find(
      (c) => c.method === "answerCallbackQuery",
    );
    expect(attackerAnswer?.payload["show_alert"]).toBe(true);

    // Paired user with TAMPERED nonce -> rejected!
    offlineApi.reset();
    const tamperedData = approveData.slice(0, -4) + "dead";
    await adapter.handleUpdate(makeCallbackUpdate(555001, tamperedData));
    expect(
      String(
        offlineApi.calls.find((c) => c.method === "answerCallbackQuery")?.payload[
          "text"
        ],
      ),
    ).toContain("nonce invalid");

    // Paired user clicks valid Approve button -> APPROVED!
    offlineApi.reset();
    await adapter.handleUpdate(makeCallbackUpdate(555001, approveData));
    const t2Decision = await t2Promise;
    expect(t2Decision.approved).toBe(true);
    expect(t2Decision.tier).toBe("T2");
    expect(t2Decision.channel).toBe("telegram");
    expect(t2Decision.freshConfirmation).toBe(true);
    expect(t2Decision.nonceVerified).toBe(true);

    // Replay of already-used callback nonce -> rejected cleanly!
    offlineApi.reset();
    await adapter.handleUpdate(makeCallbackUpdate(555001, approveData));
    expect(
      String(
        offlineApi.calls.find((c) => c.method === "answerCallbackQuery")?.payload[
          "text"
        ],
      ),
    ).toContain("pehle hi process");

    // --- T3 Approval Flow (§5.4 HARD INVARIANT) ---
    offlineApi.reset();
    let t3Resolved = false;
    const t3Promise = adapter
      .requestApproval({
        approvalId: "appr-t3-1",
        taskId: "task-2",
        tier: "T3",
        summaryHinglish: "IRCTC ticket ₹755 book karna hai",
        domainOrApp: "irctc.co.in",
      })
      .then((res) => {
        t3Resolved = true;
        return res;
      });

    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    const t3Card = offlineApi.calls.find((c) => c.method === "sendMessage")!;
    expect(String(t3Card.payload["text"])).toContain("T3 APPROVAL");
    const t3Markup = t3Card.payload["reply_markup"] as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const t3ApproveData = t3Markup.inline_keyboard[0]![0]!.callback_data;

    // Text-only T3 approval attempt ("haan") -> REFUSED!
    offlineApi.reset();
    await adapter.handleUpdate(makeTextUpdate(555001, "haan"));
    expect(t3Resolved).toBe(false);
    expect(String(offlineApi.calls[0]?.payload["text"])).toContain(
      T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
    );

    // Voice-only T3 approval attempt ("haan approve karo") -> REFUSED!
    offlineApi.reset();
    await adapter.handleUpdate(makeVoiceUpdate(555001, "voice_t3_attempt"));
    expect(t3Resolved).toBe(false);
    expect(String(offlineApi.calls[0]?.payload["text"])).toBe(
      T3_VOICE_REFUSAL_MESSAGE_HINGLISH,
    );

    // Explicit inline-button tap with valid nonce -> APPROVED!
    offlineApi.reset();
    await adapter.handleUpdate(makeCallbackUpdate(555001, t3ApproveData));
    const t3Decision = await t3Promise;
    expect(t3Decision.approved).toBe(true);
    expect(t3Decision.tier).toBe("T3");
    expect(t3Decision.freshConfirmation).toBe(true);
    expect(t3Decision.nonceVerified).toBe(true);
  });

  it("enforces locked-PC refusal for desktop actions while allowing browser, MCP, file, and shell tasks (§1.1)", async () => {
    let locked = true;
    const executed: Array<{ text: string; category: string }> = [];

    const { adapter, offlineApi, pairUser } = await createTestHarness({
      isDesktopLocked: () => locked,
      onCommand: (cmd) => {
        executed.push({ text: cmd.text, category: cmd.category });
        return `Done (${cmd.category})`;
      },
    });
    await pairUser(555001);
    offlineApi.reset();

    // Classify check
    expect(classifyTelegramTaskCategory("Notepad kholo")).toBe("desktop");
    expect(classifyTelegramTaskCategory("IRCTC par train search karo")).toBe("browser");
    expect(classifyTelegramTaskCategory("call_mcp gst sandbox")).toBe("mcp");
    expect(classifyTelegramTaskCategory("Downloads folder mein invoice.pdf find file")).toBe("file");
    expect(classifyTelegramTaskCategory("run command echo hello")).toBe("shell");

    // Desktop action while PC is locked -> REFUSED with exact Hinglish message!
    await adapter.handleUpdate(makeTextUpdate(555001, "Notepad kholo"));
    expect(executed).toHaveLength(0);
    expect(offlineApi.calls[0]?.payload["text"]).toBe(
      DESKTOP_LOCKED_MESSAGE_HINGLISH,
    );

    // Browser, MCP, File, and Shell actions STILL run while PC is locked!
    offlineApi.reset();
    await adapter.handleUpdate(makeTextUpdate(555001, "IRCTC par train search karo"));
    await adapter.handleUpdate(makeTextUpdate(555001, "call_mcp gst sandbox"));
    await adapter.handleUpdate(
      makeTextUpdate(555001, "Downloads folder mein invoice.pdf find file"),
    );
    await adapter.handleUpdate(makeTextUpdate(555001, "run command echo hello"));

    expect(executed.map((e) => e.category)).toEqual([
      "browser",
      "mcp",
      "file",
      "shell",
    ]);

    // Unlock PC -> desktop action now succeeds!
    locked = false;
    await adapter.handleUpdate(makeTextUpdate(555001, "Notepad kholo"));
    expect(executed).toHaveLength(5);
    expect(executed[4]?.category).toBe("desktop");
  });

  it("handles CAPTCHA & OTP handovers with exact §5.1 Hinglish copy and resumes on 'continue' or inline button", async () => {
    const { adapter, offlineApi, pairUser } = await createTestHarness();
    await pairUser(555001);
    offlineApi.reset();

    // CAPTCHA handover resumed via text "continue"
    const captchaPromise = adapter.requestHandover({
      handoverId: "ho-captcha-1",
      taskId: "task-irctc",
      reason: "captcha",
      url: "https://irctc.co.in/login",
    });

    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    const captchaMsg = String(offlineApi.calls[0]?.payload["text"]);
    expect(captchaMsg).toContain(CAPTCHA_HANDOVER_MESSAGE_HINGLISH);
    expect(TELEGRAM_HANDOVER_MESSAGES.captcha).toBe(
      "Is page par CAPTCHA hai — PC par aap khud bharein, phir 'continue' bhejein.",
    );

    await adapter.handleUpdate(makeTextUpdate(555001, "continue"));
    const captchaRes = await captchaPromise;
    expect(captchaRes.action).toBe("continue");
    expect(captchaRes.resolvedVia).toBe("text");

    // OTP handover resumed via inline button
    offlineApi.reset();
    const otpPromise = adapter.requestHandover({
      handoverId: "ho-otp-1",
      taskId: "task-gst",
      reason: "otp",
    });
    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    const otpCard = offlineApi.calls[0]!;
    expect(String(otpCard.payload["text"])).toContain("OTP");
    const otpMarkup = otpCard.payload["reply_markup"] as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const continueData = otpMarkup.inline_keyboard[0]![0]!.callback_data;
    await adapter.handleUpdate(makeCallbackUpdate(555001, continueData));
    const otpRes = await otpPromise;
    expect(otpRes.action).toBe("continue");
    expect(otpRes.resolvedVia).toBe("button");
  });

  it("sends redacted numbered-mark PNG when screenshots ON, text fallback when OFF, and refuses unredacted screenshots", async () => {
    const { adapter, offlineApi, pairUser } = await createTestHarness();
    await pairUser(555001);
    offlineApi.reset();

    const candidates: NumberedMarkCandidate[] = [
      { index: 1, label: "Search", box: { x: 10, y: 10, width: 80, height: 30 }, ref: "@e1" },
      { index: 2, label: "Book Now", box: { x: 120, y: 10, width: 90, height: 30 }, ref: "@e2" },
    ];
    const png = createSolidRgbaPng(260, 140);

    // Refuses unredacted PNG fail-closed (0 sendPhoto calls!)
    await expect(
      adapter.sendNumberedMarkPrompt({
        candidates,
        pngBuffer: png,
        redacted: false,
      }),
    ).rejects.toThrow(UnredactedScreenshotError);
    await expect(
      adapter.sendRedactedScreenshot({
        pngBuffer: png,
        redacted: false,
        caption: "test",
      }),
    ).rejects.toThrow(UnredactedScreenshotError);
    expect(offlineApi.calls.filter((c) => c.method === "sendPhoto")).toHaveLength(0);

    // Redacted PNG with screenshots ON -> calls sendPhoto + resolves user reply "2 number"
    const markPromise = adapter.requestNumberedMarkSelection({
      promptId: "mark-1",
      candidates,
      pngBuffer: png,
      redacted: true,
    });
    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendPhoto")).toBe(true);
    });
    await adapter.handleUpdate(makeTextUpdate(555001, "2 number"));
    const selected = await markPromise;
    expect(selected?.candidate.index).toBe(2);
    expect(selected?.candidate.label).toBe("Book Now");

    // Toggle `/screenshots off` -> sends text-only list (NEVER sendPhoto!) + resolves label reply
    offlineApi.reset();
    await adapter.handleUpdate(makeTextUpdate(555001, "/screenshots off"));
    expect(adapter.pairingManager.getPairedUser(555001)?.screenshotRepliesEnabled).toBe(false);

    offlineApi.reset();
    const textOnlyPromise = adapter.requestNumberedMarkSelection({
      promptId: "mark-2",
      candidates,
      pngBuffer: png,
      redacted: true,
    });
    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    expect(offlineApi.calls.filter((c) => c.method === "sendPhoto")).toHaveLength(0);
    expect(String(offlineApi.calls[0]?.payload["text"])).toContain("2. Book Now");

    await adapter.handleUpdate(makeTextUpdate(555001, "Book Now"));
    const selectedText = await textOnlyPromise;
    expect(selectedText?.candidate.index).toBe(2);
  });

  it("triggers /stop kill switch, transcribes voice commands, and enforces 0-canary redaction on every outbound API call", async () => {
    const CANARY = "CANARY_SECRET_XYZ_987";
    const kills: TelegramKillSwitchEvent[] = [];
    const receivedCommands: TelegramCommandInput[] = [];

    const { adapter, offlineApi, sessionManager, pairUser } =
      await createTestHarness({
        redactText: (t) => t.split(CANARY).join("[vault:canary]"),
        onKillSwitch: (ev) => kills.push(ev),
        onVoiceNote: () => "Kal subah Delhi se Jaipur ki train dekho",
        onCommand: (cmd) => {
          receivedCommands.push(cmd);
          return `3 trains mili (secret=${CANARY}, token=${TEST_BOT_TOKEN})`;
        },
      });
    await pairUser(555001);
    offlineApi.reset();

    // Voice note executes browser command and redacts BOTH canary secret AND bot token!
    await adapter.handleUpdate(makeVoiceUpdate(555001, "voice_train_query"));
    expect(receivedCommands).toHaveLength(1);
    expect(receivedCommands[0]?.inputKind).toBe("voice");
    expect(receivedCommands[0]?.text).toBe(
      "Kal subah Delhi se Jaipur ki train dekho",
    );

    const voiceReplyText = String(offlineApi.calls[0]?.payload["text"]);
    expect(voiceReplyText).toContain("[vault:canary]");
    expect(voiceReplyText).toContain("[vault:telegram_bot_token]");
    expect(voiceReplyText).not.toContain(CANARY);
    expect(voiceReplyText).not.toContain(TEST_BOT_TOKEN);

    // Pending approval & handover are fail-closed cancelled when `/stop` fires!
    const pendingAppr = adapter.requestApproval({
      taskId: "task-stop",
      tier: "T2",
      summaryHinglish: `Submit ${CANARY}`,
    });
    await vi.waitFor(() => {
      expect(
        offlineApi.calls.some((c) => String(c.payload["text"]).includes("[T2 APPROVAL]")),
      ).toBe(true);
    });

    await adapter.handleUpdate(makeTextUpdate(555001, "/stop"));
    const cancelledDecision = await pendingAppr;
    expect(cancelledDecision.approved).toBe(false);
    expect(kills).toHaveLength(1);
    expect(kills[0]?.source).toBe("telegram");
    expect(kills[0]?.telegramUserId).toBe("555001");
    expect(
      offlineApi.calls.some(
        (c) => c.payload["text"] === TELEGRAM_KILL_SWITCH_CONFIRMED_HINGLISH,
      ),
    ).toBe(true);

    // Assert ZERO occurrences of CANARY or TEST_BOT_TOKEN across ALL Telegram API calls AND session history!
    const allOutboundBlob = JSON.stringify(offlineApi.calls);
    expect(allOutboundBlob).not.toContain(CANARY);
    expect(allOutboundBlob).not.toContain(TEST_BOT_TOKEN);

    const sessionBlob = JSON.stringify(
      sessionManager.getSessionMessages("telegram:555001"),
    );
    expect(sessionBlob).not.toContain(CANARY);
    expect(sessionBlob).not.toContain(TEST_BOT_TOKEN);
  });

  it("supports QR versions 1-10, pre-mark redaction boxes, filtered RGB PNG decoding, and executor handler bridges", async () => {
    // QR versions spanning V1, V4, V7 (version info blocks), and V10 (multi-group RS)
    for (const payload of [
      "hi",
      "https://t.me/karta_bot?start=pair_0123456789abcdef0123456789abcdef",
      "https://t.me/karta_assistant_bot?start=pair_" + "a".repeat(80),
      "https://t.me/karta_assistant_bot?start=pair_" + "b".repeat(150),
    ]) {
      const qr = generateQrCode(payload);
      expect(qr.size).toBe(4 * qr.version + 17);
      // Alternating timing pattern along row 6 & col 6
      for (let i = 8; i < qr.size - 8; i += 1) {
        expect(qr.matrix[6]![i]).toBe(i % 2 === 0);
        expect(qr.matrix[i]![6]).toBe(i % 2 === 0);
      }
    }

    // Pre-mark blackout mode (`redacted: false, applyRedactionBoxes: true`) blacks out redaction box first
    const brightPng = createSolidRgbaPng(240, 140, [250, 200, 100, 255]);
    const preRedacted = renderNumberedMarkScreenshot({
      pngBuffer: brightPng,
      redacted: false,
      applyRedactionBoxes: true,
      redactionBoxes: [{ x: 10, y: 10, width: 60, height: 25 }],
      candidates: [
        { index: 1, label: "Submit", box: { x: 100, y: 40, width: 80, height: 30 } },
      ],
    });
    const decodedPre = decodePngToRgba(preRedacted.pngBuffer);
    for (let y = 10; y < 35; y += 1) {
      for (let x = 10; x < 70; x += 1) {
        const idx = (y * decodedPre.width + x) * 4;
        expect(decodedPre.data[idx]).toBe(0);
        expect(decodedPre.data[idx + 1]).toBe(0);
        expect(decodedPre.data[idx + 2]).toBe(0);
        expect(decodedPre.data[idx + 3]).toBe(255);
      }
    }

    // Decode an RGB (colorType=2) PNG using Sub (1) & Paeth (4) scanline filters
    const w = 4;
    const h = 2;
    const rawRgbRows = Buffer.from([
      // row 0 (filter=1 Sub): pixels (10,20,30), (15,25,35), (20,30,40), (25,35,45)
      1, 10, 20, 30, 5, 5, 5, 5, 5, 5, 5, 5, 5,
      // row 1 (filter=2 Up): +1 to every channel above -> (11,21,31)...
      2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    ]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2; // RGB
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
    const chunk = (type: string, data: Buffer) => {
      const t = Buffer.from(type, "ascii");
      const l = Buffer.alloc(4);
      l.writeUInt32BE(data.length, 0);
      let c = 0xffffffff;
      for (const part of [t, data]) {
        for (const byte of part) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
      }
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([l, t, data, crcBuf]);
    };
    const rgbPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(rawRgbRows)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    const decodedRgb = decodePngToRgba(rgbPng);
    expect(Array.from(decodedRgb.data.slice(0, 4))).toEqual([10, 20, 30, 255]);
    expect(Array.from(decodedRgb.data.slice(4, 8))).toEqual([15, 25, 35, 255]);
    expect(Array.from(decodedRgb.data.slice(16, 20))).toEqual([11, 21, 31, 255]);

    // Adapter fails cleanly if Vault has no telegram_bot_token
    const emptyVault = createInMemoryVault();
    const unconfigured = new TelegramRemoteAdapter({ vault: emptyVault });
    await expect(unconfigured.init()).rejects.toThrow(/not found in vault/i);

    // Executor bridge (`createApprovalHandler` & `createHandoverHandler`) works end-to-end offline
    const leakedCommands: TelegramCommandInput[] = [];
    const { adapter, offlineApi, pairUser } = await createTestHarness({
      onCommand: (cmd) => {
        leakedCommands.push(cmd);
        return "unexpected";
      },
    });
    await pairUser(555001);
    offlineApi.reset();

    // Regression: pending T3 negative text ("nahi") fails-closed rejecting T3 and does NOT leak to onCommand
    const t3RejectPromise = adapter.requestApproval({
      approvalId: "appr-t3-neg",
      taskId: "t-neg",
      tier: "T3",
      summaryHinglish: "UPI payment confirm karein",
      domainOrApp: "pay.example.in",
    });
    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    const t3NegMarkup = offlineApi.calls[0]!.payload["reply_markup"] as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    const t3ValidApprove = t3NegMarkup.inline_keyboard[0]![0]!.callback_data;

    // Regression: malformed callback verb on approval MUST alert without consuming pending record!
    offlineApi.reset();
    const badVerbAppr = t3ValidApprove.replace(/^ap:y:/, "ap:x:");
    await adapter.handleUpdate(makeCallbackUpdate(555001, badVerbAppr));
    const badVerbAns = offlineApi.calls.find((c) => c.method === "answerCallbackQuery");
    expect(badVerbAns?.payload["show_alert"]).toBe(true);
    expect(String(badVerbAns?.payload["text"])).toContain("Invalid approval action");

    // Pending T3 is still alive -> now user replies "nahi" -> rejected fail-closed, 0 leaked commands!
    offlineApi.reset();
    await adapter.handleUpdate(makeTextUpdate(555001, "nahi"));
    const t3NegDecision = await t3RejectPromise;
    expect(t3NegDecision.approved).toBe(false);
    expect(t3NegDecision.tier).toBe("T3");
    expect(leakedCommands).toHaveLength(0);

    offlineApi.reset();
    const approvalHandler = adapter.createApprovalHandler("555001");
    const apprPromise = approvalHandler({
      taskId: "t-bridge",
      tier: "T3",
      action: { type: "click", target: "@e9" },
      reason: "High-risk checkout",
      summaryHinglish: "Payment confirm karein",
      url: "https://irctc.co.in/pay",
      widenEnvelopeTo: { maxTier: "T3" },
    });
    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    const bridgeMarkup = offlineApi.calls[0]!.payload["reply_markup"] as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    await adapter.handleUpdate(
      makeCallbackUpdate(555001, bridgeMarkup.inline_keyboard[0]![0]!.callback_data),
    );
    const apprRes = await apprPromise;
    expect(apprRes.approved).toBe(true);
    expect(apprRes.channel).toBe("telegram");
    expect(apprRes.widenEnvelope?.maxTier).toBe("T3");

    offlineApi.reset();
    const handoverHandler = adapter.createHandoverHandler("555001");
    const hoPromise = handoverHandler({
      detected: true,
      reason: "captcha",
      message: CAPTCHA_HANDOVER_MESSAGE_HINGLISH,
      matchedSignals: ["selector:.g-recaptcha"],
    });
    await vi.waitFor(() => {
      expect(offlineApi.calls.some((c) => c.method === "sendMessage")).toBe(true);
    });
    const hoMarkup = offlineApi.calls[0]!.payload["reply_markup"] as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    const hoContinueData = hoMarkup.inline_keyboard[0]![0]!.callback_data;

    // Regression: malformed callback verb on handover MUST alert without consuming pending handover!
    offlineApi.reset();
    const badVerbHo = hoContinueData.replace(/^ho:c:/, "ho:z:");
    await adapter.handleUpdate(makeCallbackUpdate(555001, badVerbHo));
    const badHoAns = offlineApi.calls.find((c) => c.method === "answerCallbackQuery");
    expect(badHoAns?.payload["show_alert"]).toBe(true);
    expect(String(badHoAns?.payload["text"])).toContain("Invalid handover action");

    // Pending handover is still alive -> now user replies "continue" -> resolves "continue"!
    await adapter.handleUpdate(makeTextUpdate(555001, "continue"));
    expect(await hoPromise).toBe("continue");
  });
});
