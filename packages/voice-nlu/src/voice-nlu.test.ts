import { describe, expect, it } from "vitest";
import {
  AsrTranscriptionResultSchema,
  HINDI_OCR_INSTALL_COMMAND,
  HINDI_OCR_REQUIRED_CAPABILITY,
  NormalizedHinglishCommandSchema,
  OcrLanguagePackStatusSchema,
  OcrResultSchema,
  TtsSynthesisResultSchema,
  VadResultSchema,
  VoiceApprovalContextSchema,
  VoiceApprovalDecisionSchema,
  VoiceDeviceInfoSchema,
  VoicePipelineResultSchema,
  VoiceResourceStatusSchema,
  type VoiceApprovalContext,
} from "@anvikta-labs/karta-shared";
import {
  INDIAN_STATION_RECORDS,
  applyAsrPhoneticCorrections,
  classifyVoiceApprovalPhrase,
  convertDevanagariDigits,
  detectScript,
  evaluateVoiceApprovalGuard,
  extractDatesFromText,
  extractFilenames,
  extractFolders,
  extractGstins,
  extractMobileNumbers,
  extractPans,
  extractStationsFromText,
  extractTrainClasses,
  extractVehicleNumbers,
  extractWindowsApps,
  isKillSwitchPhrase,
  normalizeAndExtractHinglishCommand,
  normalizeHinglishText,
  normalizeHinglishTranscript,
  parseHindiSpokenNumber,
  replaceHindiSpokenNumbers,
  resolveIndianStationCode,
  transliterateDevanagariToRoman,
} from "./index.js";

describe("shared voice & OCR Zod v4 schemas", () => {
  it("validates voice device, VAD, ASR, TTS, and resource lifecycle payloads", () => {
    const device = VoiceDeviceInfoSchema.parse({
      id: "wasapi-default-in",
      name: "Microphone Array (Realtek)",
      isDefault: true,
      channels: 1,
      sampleRate: 16_000,
    });
    expect(device.direction).toBe("input");

    const vad = VadResultSchema.parse({
      speechDetected: true,
      segments: [{ startMs: 120, endMs: 2450, confidence: 0.94 }],
      totalDurationMs: 3000,
      speechDurationMs: 2330,
      durationMs: 14.2,
      processRssMb: 48.5,
    });
    expect(vad.modelLoaded).toBe(true);

    const asr = AsrTranscriptionResultSchema.parse({
      text: "Kal subah Delhi se Jaipur ki train dekho",
      backend: "whisper-hinglish-swift",
      language: "hi-Latn",
      durationMs: 920,
      audioDurationMs: 3600,
      rtf: 0.255,
      confidence: 0.91,
      segments: [{ startMs: 0, endMs: 3600, text: "Kal subah Delhi se Jaipur ki train dekho" }],
      fallbackUsed: false,
      processRssMb: 215.4,
    });
    expect(asr.backend).toBe("whisper-hinglish-swift");

    const tts = TtsSynthesisResultSchema.parse({
      wavBase64: "UklGRiQAAABXQVZFZm10IBAAAAABAAEA",
      sampleRate: 22_050,
      channels: 1,
      durationMs: 180,
      backend: "piper-hi-onnx",
      modelLoaded: true,
      processRssMb: 192.1,
    });
    expect(tts.played).toBe(false);

    const status = VoiceResourceStatusSchema.parse({
      vadLoaded: false,
      asrLoaded: false,
      asrBackend: null,
      ttsLoaded: false,
      idleTimeoutMs: 120_000,
      processRssMb: 42.3,
      peakRssMb: 268.7,
      unloadCount: 2,
      kartaAudioPlaying: false,
      activeAudioSessions: [
        { pid: 4412, processName: "msedge.exe", state: "inactive", peak: 0 },
      ],
    });
    expect(status.unloadCount).toBe(2);
  });

  it("validates OCR pack status, OCR recognition, and VoicePipelineResult", () => {
    const pack = OcrLanguagePackStatusSchema.parse({
      hindiInstalled: false,
      installedLanguages: ["en-US"],
      activeLanguage: "en-US",
      requiredCapability: HINDI_OCR_REQUIRED_CAPABILITY,
      installCommand: HINDI_OCR_INSTALL_COMMAND,
      notice: "Hindi OCR pack installed nahi hai; English-only fallback active hai.",
    });
    expect(pack.requiredCapability).toBe("Language.Basic~~~hi-IN");

    const ocr = OcrResultSchema.parse({
      language: "en-US",
      hindiUsed: false,
      text: "Invoice [vault:demo_secret]",
      lines: [
        {
          text: "Invoice [vault:demo_secret]",
          words: [
            { text: "Invoice", bounds: { x: 10, y: 12, width: 60, height: 18 } },
          ],
        },
      ],
      redactedCount: 1,
      captchaRefused: false,
      durationMs: 31.5,
    });
    expect(ocr.redactedCount).toBe(1);

    const pipeline = VoicePipelineResultSchema.parse({
      status: "stopped",
      killed: true,
      replyHinglish: "Theek hai, ruk gaya.",
    });
    expect(pipeline.metrics.totalMs).toBe(0);
  });

  it("rejects invalid ASR backends and invalid approval outcomes", () => {
    expect(() =>
      AsrTranscriptionResultSchema.parse({
        text: "hello",
        backend: "unknown-asr",
        durationMs: 10,
        audioDurationMs: 1000,
        rtf: 0.01,
        confidence: 0.5,
      }),
    ).toThrow();

    expect(() =>
      VoiceApprovalDecisionSchema.parse({
        approved: true,
        outcome: "invalid_outcome",
        reason: "bad",
        messageHinglish: "bad",
      }),
    ).toThrow();
  });
});

describe("normalizer.ts — Unicode, Devanagari, spoken numbers & ASR fixes", () => {
  it("preserves backward-compatible normalizeHinglishText behavior plus NFC and Devanagari digits", () => {
    expect(normalizeHinglishText("  “Kal”   ‘subah’   Delhi  ")).toBe(
      `"Kal" 'subah' Delhi`,
    );
    expect(normalizeHinglishText("ट्रेन १२०१५ का टाइम")).toBe("ट्रेन 12015 का टाइम");
    expect(convertDevanagariDigits("०१२३४५६७८९")).toBe("0123456789");
    // Decomposed nukta character normalizes to NFC cleanly
    const decomposed = "क़".normalize("NFD");
    expect(normalizeHinglishText(decomposed)).toBe("क़".normalize("NFC"));
  });

  it("detects script and transliterates Devanagari spans to Roman Hinglish", () => {
    expect(detectScript("Kal subah Delhi se Jaipur")).toBe("latin");
    expect(detectScript("कल सुबह दिल्ली से जयपुर")).toBe("devanagari");
    expect(detectScript("कल सुबह Delhi से Jaipur की train देखो")).toBe("mixed");

    const roman = transliterateDevanagariToRoman(
      "कल सुबह दिल्ली से जयपुर की ट्रेन देखो",
    );
    expect(roman).toBe("kal subah Delhi se Jaipur ki train dekho");
  });

  it("parses and replaces Hindi spoken numbers without corrupting Hinglish verbs", () => {
    expect(parseHindiSpokenNumber("ek")).toBe(1);
    expect(parseHindiSpokenNumber("bees")).toBe(20);
    expect(parseHindiSpokenNumber("sau")).toBe(100);
    expect(parseHindiSpokenNumber("do hazaar")).toBe(2000);
    expect(parseHindiSpokenNumber("teen hazaar")).toBe(3000);
    expect(parseHindiSpokenNumber("teen hazaar paanch sau")).toBe(3500);
    expect(parseHindiSpokenNumber("ek lakh")).toBe(100000);
    expect(parseHindiSpokenNumber("do lakh pachees hazaar")).toBe(225000);

    const r1 = replaceHindiSpokenNumbers("do hazaar rupaye ka keyboard search karo");
    expect(r1.text).toBe("2000 rupaye ka keyboard search karo");
    expect(r1.parsedNumbers).toEqual([2000]);

    const r2 = replaceHindiSpokenNumbers("teen hazaar ke andar laptop dikhao");
    expect(r2.text).toBe("3000 ke andar laptop dikhao");

    // Critical verb guard: "kar do" / "bhej do" / "bhar do" must NEVER become "kar 2"
    const verbGuard = replaceHindiSpokenNumbers(
      "Manager ko leave application email bhej do aur form bhar do",
    );
    expect(verbGuard.text).toBe(
      "Manager ko leave application email bhej do aur form bhar do",
    );

    // "ke saath" = "with", NOT 60
    const saathGuard = replaceHindiSpokenNumbers("Unke saath kaam karna hai");
    expect(saathGuard.text).toBe("Unke saath kaam karna hai");

    // Countable unit disambiguation for "do"
    const doDin = replaceHindiSpokenNumbers("HR ko do din ke work from home ka mail bhej do");
    expect(doDin.text).toBe("HR ko 2 din ke work from home ka mail bhej do");
  });

  it("applies deterministic ASR phonetic fixes for Indian portals, apps, cities, and spoken filenames", () => {
    const portalFixes = applyAsrPhoneticCorrections(
      "i r c t c par shataabdi sliper, g s t i n aur digi locker me aadhar, privahan sarthi chalan aur umang e p f o capcha o t p",
    );
    expect(portalFixes.text).toContain("IRCTC");
    expect(portalFixes.text).toContain("Shatabdi");
    expect(portalFixes.text).toContain("sleeper");
    expect(portalFixes.text).toContain("GSTIN");
    expect(portalFixes.text).toContain("DigiLocker");
    expect(portalFixes.text).toContain("Aadhaar");
    expect(portalFixes.text).toContain("Parivahan");
    expect(portalFixes.text).toContain("Sarathi");
    expect(portalFixes.text).toContain("challan");
    expect(portalFixes.text).toContain("UMANG");
    expect(portalFixes.text).toContain("EPFO");
    expect(portalFixes.text).toContain("CAPTCHA");
    expect(portalFixes.text).toContain("OTP");
    expect(portalFixes.corrections.length).toBeGreaterThanOrEqual(10);

    const desktopFixes = applyAsrPhoneticCorrections(
      "note pad aur calculater aur file explor kholo, download folder me invoice underscore march dot pdf aur notes dot t x t dekho, flip cart aur amezon par baingaloo rate check karo",
    );
    expect(desktopFixes.text).toContain("Notepad");
    expect(desktopFixes.text).toContain("Calculator");
    expect(desktopFixes.text).toContain("File Explorer");
    expect(desktopFixes.text).toContain("Downloads");
    expect(desktopFixes.text).toContain("invoice_march.pdf");
    expect(desktopFixes.text).toContain("notes.txt");
    expect(desktopFixes.text).toContain("Flipkart");
    expect(desktopFixes.text).toContain("Amazon");
    expect(desktopFixes.text).toContain("Bengaluru");

    // Devanagari acronym normalization
    const devNorm = normalizeHinglishTranscript("आईआरसीटीसी पर कल सुबह दिल्ली से जयपुर");
    expect(devNorm.canonicalRoman).toBe("IRCTC par kal subah Delhi se Jaipur");
    expect(devNorm.detectedScript).toBe("devanagari");
  });
});

describe("entities.ts — Indian cities, GSTIN, vehicle, mobile, PAN, dates, classes & NLU", () => {
  it("covers 45+ Indian cities and resolves all required IRCTC station codes (Latin + Devanagari + ASR)", () => {
    expect(INDIAN_STATION_RECORDS.length).toBeGreaterThanOrEqual(45);

    const requiredChecks: ReadonlyArray<[string, string]> = [
      ["Delhi", "NDLS"],
      ["New Delhi", "NDLS"],
      ["dilli", "NDLS"],
      ["दिल्ली", "NDLS"],
      ["Jaipur", "JP"],
      ["जयपुर", "JP"],
      ["Mumbai", "CSMT"],
      ["Bombay", "CSMT"],
      ["मुंबई", "CSMT"],
      ["Lucknow", "LKO"],
      ["लखनऊ", "LKO"],
      ["Bengaluru", "SBC"],
      ["Bangalore", "SBC"],
      ["baingaloo", "SBC"],
      ["Chennai", "MAS"],
      ["Kolkata", "HWH"],
      ["Howrah", "HWH"],
      ["Patna", "PNBE"],
      ["Ahmedabad", "ADI"],
      ["Varanasi", "BSB"],
      ["Banaras", "BSB"],
      ["Pune", "PUNE"],
      ["Hyderabad", "SC"],
      ["Bhopal", "BPL"],
      ["Chandigarh", "CDG"],
      ["Kanpur", "CNB"],
      ["Indore", "INDB"],
      ["Jammu", "JAT"],
      ["Ranchi", "RNC"],
      ["Guwahati", "GHY"],
      ["Bhubaneswar", "BBS"],
      ["Thiruvananthapuram", "TVM"],
      ["Kochi", "ERS"],
      ["Nagpur", "NGP"],
      ["Solapur", "SUR"],
      ["Surat", "ST"],
      ["Vadodara", "BRC"],
      ["Udaipur", "UDZ"],
      ["Jodhpur", "JDH"],
      ["Agra", "AGC"],
      ["Gwalior", "GWL"],
      ["Amritsar", "ASR"],
      ["Ludhiana", "LDH"],
      ["Dehradun", "DDN"],
      ["Haridwar", "HW"],
      ["Prayagraj", "PRYJ"],
      ["Allahabad", "PRYJ"],
      ["Gorakhpur", "GKP"],
      ["Kota", "KOTA"],
    ];

    for (const [alias, expectedCode] of requiredChecks) {
      expect(resolveIndianStationCode(alias)).toBe(expectedCode);
    }
  });

  it("extracts stations with from/to route roles", () => {
    const route1 = extractStationsFromText("Kal subah Delhi se Jaipur ki train dekho");
    expect(route1).toEqual([
      { raw: "Delhi", code: "NDLS", city: "Delhi", role: "from" },
      { raw: "Jaipur", code: "JP", city: "Jaipur", role: "to" },
    ]);

    const route2 = extractStationsFromText("Bengaluru to Chennai Friday 2AC ticket");
    expect(route2).toEqual([
      { raw: "Bengaluru", code: "SBC", city: "Bengaluru", role: "from" },
      { raw: "Chennai", code: "MAS", city: "Chennai", role: "to" },
    ]);
  });

  it("extracts compact and dictated/spaced GSTINs without leaking embedded PANs", () => {
    expect(extractGstins("GST portal par 27AABCU9603R1ZM check karo")).toEqual([
      "27AABCU9603R1ZM",
    ]);
    expect(
      extractGstins("GSTIN 27 A A B C U 9 6 0 3 R 1 Z M ka status dikhao"),
    ).toEqual(["27AABCU9603R1ZM"]);
    expect(
      extractGstins("gst in 07-aaacr-5055-k1z5 verify karo"),
    ).toEqual(["07AAACR5055K1Z5"]);
    // Invalid state code 00 rejected
    expect(extractGstins("00AABCU9603R1ZM")).toEqual([]);

    const cmd = normalizeAndExtractHinglishCommand(
      "g s t i n 27 A A B C U 9 6 0 3 R 1 Z M ka status check karo",
    );
    expect(cmd.entities.gstins).toEqual(["27AABCU9603R1ZM"]);
    expect(cmd.entities.pans).toEqual([]);
    expect(cmd.intentHint).toBe("lookup_gstin");
    expect(cmd.suggestedSlots.gstin).toBe("27AABCU9603R1ZM");
  });

  it("extracts Indian vehicle registration numbers and ignores Hindi preposition false positives", () => {
    expect(extractVehicleNumbers("Parivahan par DL 01 AB 1234 ka challan dekho")).toEqual([
      "DL01AB1234",
    ]);
    expect(extractVehicleNumbers("Vahan par MH12 DE 5678 aur UP-32-CD-9012 check karo")).toEqual([
      "MH12DE5678",
      "UP32CD9012",
    ]);
    expect(extractVehicleNumbers("Bharat series 22 BH 1234 AA")).toEqual(["22BH1234AA"]);
    // Must not match spaced lowercase Hindi words + year
    expect(extractVehicleNumbers("March ka 12 se 2026 tak report")).toEqual([]);
  });

  it("extracts Indian 10-digit mobile numbers and standalone PANs", () => {
    expect(extractMobileNumbers("Mera number +91 98765 43210 aur 87654-32109 hai")).toEqual([
      "9876543210",
      "8765432109",
    ]);
    // Do not misclassify PNR numbers as mobile numbers
    expect(extractMobileNumbers("IRCTC par PNR number 9812345678 check karo")).toEqual([]);

    expect(extractPans("Mera PAN ABCDE1234F verify karo")).toEqual(["ABCDE1234F"]);
    expect(extractPans("PAN A B C D E 1 2 3 4 F upload karo")).toEqual(["ABCDE1234F"]);
  });

  it("extracts relative Hinglish dates, times, weekdays, train classes, apps, folders, and filenames", () => {
    expect(extractDatesFromText("aaj shaam se kal subah aur parso raat tak")).toEqual([
      { raw: "aaj shaam", normalized: "today_evening", dayOffset: 0, timeOfDay: "evening" },
      { raw: "kal subah", normalized: "tomorrow_morning", dayOffset: 1, timeOfDay: "morning" },
      { raw: "parso raat", normalized: "day_after_night", dayOffset: 2, timeOfDay: "night" },
    ]);

    expect(extractDatesFromText("Sunday subah aur budhvar ko")).toEqual([
      { raw: "Sunday subah", normalized: "sunday_morning", timeOfDay: "morning" },
      { raw: "budhvar", normalized: "wednesday" },
    ]);

    expect(
      extractTrainClasses("sleeper, 3AC, 2AC, 1AC aur chair car available hai kya"),
    ).toEqual(["SL", "3A", "2A", "1A", "CC"]);

    expect(extractWindowsApps("Notepad, Calculator, Edge aur File Explorer kholo")).toEqual([
      "Notepad",
      "Calculator",
      "File Explorer",
      "Edge",
    ]);
    expect(extractFolders("Downloads, Documents aur Desktop me dekho")).toEqual([
      "Downloads",
      "Documents",
      "Desktop",
    ]);
    expect(
      extractFilenames("invoice_march.pdf ko rename karke notes.txt aur doc.docx banao"),
    ).toEqual(["invoice_march.pdf", "notes.txt", "doc.docx"]);
  });

  it("produces schema-valid NormalizedHinglishCommand for noisy ASR transcripts", () => {
    const noisyTrain = normalizeAndExtractHinglishCommand(
      "i r c t c par kal subah baingaloo se Chennai ki 3 a c train check karo",
    );
    expect(() => NormalizedHinglishCommandSchema.parse(noisyTrain)).not.toThrow();
    expect(noisyTrain.canonicalRoman).toBe(
      "IRCTC par kal subah Bengaluru se Chennai ki 3AC train check karo",
    );
    expect(noisyTrain.intentHint).toBe("search_train");
    expect(noisyTrain.domainHint).toBe("irctc.co.in");
    expect(noisyTrain.suggestedSlots).toMatchObject({
      from: "Bengaluru",
      from_code: "SBC",
      to: "Chennai",
      to_code: "MAS",
      class: "3A",
      when: "tomorrow_morning",
    });

    const noisyChallan = normalizeAndExtractHinglishCommand(
      "privahan par gaadi DL 01 AB 1234 ka pending chalan dekho",
    );
    expect(noisyChallan.intentHint).toBe("check_challan");
    expect(noisyChallan.suggestedSlots.vehicle_no).toBe("DL01AB1234");

    const noisyRename = normalizeAndExtractHinglishCommand(
      "download folder se invoice underscore march dot pdf ko rename karke gst underscore invoice dot pdf rakh do",
    );
    expect(noisyRename.intentHint).toBe("rename_file");
    expect(noisyRename.suggestedSlots).toMatchObject({
      folder: "Downloads",
      from: "invoice_march.pdf",
      to: "gst_invoice.pdf",
    });
  });
});

describe("voice-approval-phrases.ts — Kill-switch & §5.4 Voice Approval Security Guards", () => {
  it("recognizes Latin, Devanagari, and multi-word kill-switch phrases without false positives", () => {
    const killPhrases = [
      "ruko",
      "Ruko!",
      "ruk",
      "ruko abhi",
      "band karo",
      "stop kar do",
      "Stop kar do abhi",
      "Ruko, abhi turant band karo",
      "Band karo, aage mat badho",
      "Cancel kar do sab kuch",
      "Ek minute ruko, click mat karna",
      "Karta stop",
      "Abhi rok do ye task",
      "रुको",
      "बंद करो",
      "रुको, अभी तुरंत बंद करो",
      "अभी रुक जाओ",
      "कैंसल करो",
      "haan par ruko",
    ];

    for (const phrase of killPhrases) {
      expect(isKillSwitchPhrase(phrase), `expected kill-switch for "${phrase}"`).toBe(true);
    }

    // Embedded handover instructions inside portal tasks MUST NOT trigger kill switch!
    const nonKillPhrases = [
      "UMANG se FASTag wallet recharge form bharo aur UPI screen par ruk jao",
      "IRCTC par Delhi se Jaipur ka 3AC ticket form bharo aur payment par ruk jana",
      "DigiLocker me Aadhaar KYC verification consent form bharo aur OTP par ruk jao",
      "GSTIN 07AAACR5055K1Z5 active hai ya cancelled GST portal par verify karo",
      "haan",
      "nahi",
      "Notepad open karo",
    ];
    for (const phrase of nonKillPhrases) {
      expect(isKillSwitchPhrase(phrase), `expected NOT kill-switch for "${phrase}"`).toBe(false);
    }
  });

  it("classifies approve, deny, kill_switch, and ambiguous phrases accurately", () => {
    expect(classifyVoiceApprovalPhrase("haan")).toBe("approve");
    expect(classifyVoiceApprovalPhrase("हाँ")).toBe("approve");
    expect(classifyVoiceApprovalPhrase("theek hai, kar do")).toBe("approve");
    expect(classifyVoiceApprovalPhrase("yes proceed")).toBe("approve");
    expect(classifyVoiceApprovalPhrase("जी हाँ")).toBe("approve");

    expect(classifyVoiceApprovalPhrase("nahi")).toBe("deny");
    expect(classifyVoiceApprovalPhrase("नहीं")).toBe("deny");
    expect(classifyVoiceApprovalPhrase("mat karo")).toBe("deny");
    expect(classifyVoiceApprovalPhrase("no, don't")).toBe("deny");
    expect(classifyVoiceApprovalPhrase("rehne do")).toBe("deny");

    expect(classifyVoiceApprovalPhrase("ruko")).toBe("kill_switch");
    expect(classifyVoiceApprovalPhrase("रुको")).toBe("kill_switch");
    expect(classifyVoiceApprovalPhrase("band karo")).toBe("kill_switch");

    expect(classifyVoiceApprovalPhrase("haan nahi")).toBe("ambiguous");
    expect(classifyVoiceApprovalPhrase("shayed baad me")).toBe("ambiguous");
    expect(classifyVoiceApprovalPhrase("Kal subah Delhi se Jaipur ki train dekho")).toBe("ambiguous");
    expect(classifyVoiceApprovalPhrase("")).toBe("ambiguous");
  });

  it("enforces ALL §5.4 voice approval security invariants", () => {
    const baseT2PttSilent: VoiceApprovalContext = VoiceApprovalContextSchema.parse({
      tier: "T2",
      pushToTalkActive: true,
      pushToTalkToken: "ptt-session-001",
      kartaAudioPlaying: false,
      actionSummary: "Send leave application email to Manager",
    });

    // Valid T2 + PTT + silent + affirmative -> APPROVED
    const okT2 = evaluateVoiceApprovalGuard("haan, bhej do", baseT2PttSilent);
    expect(VoiceApprovalDecisionSchema.parse(okT2)).toMatchObject({
      approved: true,
      outcome: "approved",
    });

    // Valid T1 + PTT + silent + Devanagari affirmative -> APPROVED
    const okT1 = evaluateVoiceApprovalGuard("हाँ", {
      ...baseT2PttSilent,
      tier: "T1",
      actionSummary: "Open Notepad",
    });
    expect(okT1.approved).toBe(true);
    expect(okT1.outcome).toBe("approved");

    // Always-on listening (!pushToTalkActive) MUST reject "haan"
    const noPtt = evaluateVoiceApprovalGuard("haan", {
      ...baseT2PttSilent,
      pushToTalkActive: false,
      pushToTalkToken: undefined,
    });
    expect(noPtt.approved).toBe(false);
    expect(noPtt.outcome).toBe("rejected_no_ptt");

    // Browser/app audio playing (kartaAudioPlaying: true) MUST reject "haan" even with PTT!
    const audioPlaying = evaluateVoiceApprovalGuard("haan", {
      ...baseT2PttSilent,
      kartaAudioPlaying: true,
    });
    expect(audioPlaying.approved).toBe(false);
    expect(audioPlaying.outcome).toBe("rejected_audio_playing");

    // T3 NEVER accepts voice alone — even with PTT + silent + "haan"
    const t3Rejected = evaluateVoiceApprovalGuard("haan", {
      ...baseT2PttSilent,
      tier: "T3",
      actionSummary: "Submit IRCTC payment",
    });
    expect(t3Rejected.approved).toBe(false);
    expect(t3Rejected.outcome).toBe("rejected_t3_requires_ui_or_telegram");

    // Kill-switch ALWAYS triggers immediately (even without PTT, while audio plays, or on T3!)
    const killNoPtt = evaluateVoiceApprovalGuard("ruko", {
      ...baseT2PttSilent,
      pushToTalkActive: false,
      kartaAudioPlaying: true,
    });
    expect(killNoPtt.approved).toBe(false);
    expect(killNoPtt.outcome).toBe("kill_switch");

    const killOnT3 = evaluateVoiceApprovalGuard("बंद करो", {
      ...baseT2PttSilent,
      tier: "T3",
      pushToTalkActive: false,
    });
    expect(killOnT3.approved).toBe(false);
    expect(killOnT3.outcome).toBe("kill_switch");

    // Explicit denial under valid PTT
    const denied = evaluateVoiceApprovalGuard("nahi, mat karo", baseT2PttSilent);
    expect(denied.approved).toBe(false);
    expect(denied.outcome).toBe("denied");

    // Ambiguous transcript under valid PTT never approves
    const ambiguous = evaluateVoiceApprovalGuard("hmm pata nahi", baseT2PttSilent);
    expect(ambiguous.approved).toBe(false);
    expect(ambiguous.outcome).toBe("ambiguous");
  });
});
