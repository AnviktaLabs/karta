/**
 * Karta Hinglish Voice NLU:
 * - Deterministic Unicode/Devanagari/spoken-number/ASR-phonetic normalization
 * - Indian entity extraction (55+ stations, GSTIN, vehicle numbers, PAN, mobile, dates, apps, files)
 * - Architecture v6.1 §5.4 voice approval phrase classification & security guard
 */

export * from "./normalizer.js";
export * from "./entities.js";
export * from "./voice-approval-phrases.js";
