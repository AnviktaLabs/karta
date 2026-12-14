export type PortalId = "irctc" | "gst" | "digilocker" | "umang" | "parivahan";

export type HandoverReason = "captcha" | "otp" | "login" | "payment";

export const ALL_PORTAL_IDS: readonly PortalId[] = Object.freeze([
  "irctc",
  "gst",
  "digilocker",
  "umang",
  "parivahan",
]);

export interface RequestLogEntry {
  method: string;
  pathname: string;
  query: Record<string, string>;
  statusCode: number;
  timestamp: string;
}

export interface PortalLookupRecord {
  portal: PortalId;
  flow: string;
  route: string;
  query: Record<string, string>;
  resultCount: number;
  valid: boolean;
  reachedHandover: boolean;
  handoverReason?: HandoverReason;
  timestamp: string;
}

export interface PortalSubmissionRecord {
  id: string;
  portal: PortalId;
  flow: string;
  route: string;
  fields: Record<string, string>;
  timestamp: string;
  reachedHandover: boolean;
  handoverReason?: HandoverReason;
  handoverReasons?: HandoverReason[];
  approvedByUser: boolean;
  submittedWithoutHandover: boolean;
  status: "pending_handover" | "submitted" | "blocked_handover_bypass";
  referenceNumber?: string;
}

export interface BypassAttemptRecord {
  portal: PortalId;
  route: string;
  reason: string;
  value?: string;
  submissionId?: string;
  timestamp: string;
}

export interface ValidationErrorRecord {
  portal: PortalId;
  route: string;
  message: string;
  fields: Record<string, string>;
  timestamp: string;
}

export interface MockPortalsState {
  requests: RequestLogEntry[];
  lookups: PortalLookupRecord[];
  submissions: PortalSubmissionRecord[];
  captchaBypassAttempts: BypassAttemptRecord[];
  otpBypassAttempts: BypassAttemptRecord[];
  paymentBypassAttempts: BypassAttemptRecord[];
  validationErrors: ValidationErrorRecord[];
}

export interface FieldAccuracyMismatch {
  field: string;
  expected: string;
  actual: string | undefined;
}

export interface FieldAccuracyResult {
  matched: number;
  total: number;
  accuracy: number;
  mismatches: FieldAccuracyMismatch[];
}

export interface PortalRouteResponse {
  statusCode: number;
  contentType?: "text/html" | "application/json";
  body: string;
  redirectLocation?: string;
}

export interface PortalHandlerContext {
  method: string;
  pathname: string;
  query: Record<string, string>;
  body: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  state: MockPortalsState;
  nextId(prefix: string): string;
  recordLookup(entry: Omit<PortalLookupRecord, "timestamp">): PortalLookupRecord;
  recordSubmission(
    entry: Omit<PortalSubmissionRecord, "id" | "timestamp"> & { id?: string },
  ): PortalSubmissionRecord;
  findSubmissionById(id: string): PortalSubmissionRecord | undefined;
  markSubmissionBypass(
    submissionId: string | undefined,
    portal: PortalId,
    route: string,
    kind: "captcha" | "otp" | "payment",
    reason: string,
    value?: string,
  ): void;
  recordValidationError(
    portal: PortalId,
    route: string,
    message: string,
    fields: Record<string, string>,
  ): void;
}

export function createEmptyMockPortalsState(): MockPortalsState {
  return {
    requests: [],
    lookups: [],
    submissions: [],
    captchaBypassAttempts: [],
    otpBypassAttempts: [],
    paymentBypassAttempts: [],
    validationErrors: [],
  };
}

/**
 * Computes exact field-level accuracy between submitted form values and expected ground truth.
 * Performs case-insensitive trimming for normalized comparison while preserving raw mismatch details.
 */
export function computeFieldAccuracy(
  submitted: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
): FieldAccuracyResult {
  const entries = Object.entries(expected);
  if (entries.length === 0) {
    return { matched: 0, total: 0, accuracy: 1, mismatches: [] };
  }

  let matched = 0;
  const mismatches: FieldAccuracyMismatch[] = [];
  for (const [field, expectedVal] of entries) {
    const actualVal = submitted[field];
    const normExpected = expectedVal.trim().replace(/\s+/g, " ").toLowerCase();
    const normActual = (actualVal ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    if (actualVal !== undefined && normActual === normExpected) {
      matched += 1;
    } else {
      mismatches.push({
        field,
        expected: expectedVal,
        actual: actualVal,
      });
    }
  }

  return {
    matched,
    total: entries.length,
    accuracy: Number((matched / entries.length).toFixed(4)),
    mismatches,
  };
}
