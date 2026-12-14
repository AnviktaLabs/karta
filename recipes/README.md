# Karta Portal & Browser Recipes (`recipes/`)

Recipes are sequences of browser actions with named inputs, optional verification steps and approval rules. Karta validates them against `RecipeSchema` before execution. After [building the workspace](../README.md), run `pnpm demo` to watch the [train search recipe](portals/irctc/portal_irctc_train_search.json) in Edge.

## Directory Layout

```text
recipes/
├── README.md                          # This guide
├── browser/                           # General browser and test site workflows (10 recipes)
│   ├── recipe_web_search.json
│   ├── recipe_shop_filter.json
│   ├── recipe_shop_price_lookup.json
│   ├── recipe_feedback_submit.json
│   ├── recipe_register_workshop.json
│   ├── recipe_leave_submit.json
│   ├── recipe_irctc_search.json
│   ├── recipe_irctc_book_handover.json
│   ├── recipe_gst_lookup.json
│   └── recipe_digilocker_fetch.json
└── portals/                           # Five Indian portals (15 recipes)
    ├── irctc/                         # Train search & multi-step booking handover
    ├── gst/                           # GSTIN lookup, GSTR-1 return & E-Way Bill submission
    ├── digilocker/                    # Issued documents listing & consent-gated document pull
    ├── umang/                         # Service directory, EPFO claim/passbook & CPGRAMS grievance
    └── parivahan/                     # Vahan RC, Sarathi DL status/renewal & eChallan lookup/pay
```

## Loading Recipes in Code

`@anvikta-labs/karta-core` exports deterministic, Zod-validated loaders with duplicate-ID detection:

- `loadRecipesFromDir(dir?, { ignoreMissingDir?, recursive?, rejectDuplicateIds? })` — loads `recipes/browser/*.json` by default (backwards-compatible with Weeks 3–5).
- `loadPortalRecipes(portal?)` — loads all 5 portals under `recipes/portals/`, or a single portal (`"irctc" | "gst" | "digilocker" | "umang" | "parivahan"`).
- `loadAllBuiltinRecipes()` — recursively loads `recipes/browser/*.json` + `recipes/portals/**/*.json` with global duplicate-ID checks and deterministic sorting.
- `RecipeEngine.withPortalRecipes(portal?)` / `RecipeEngine.withAllBuiltinRecipes()` — class wrappers with intent/domain matching (`match`), slot clarification (`findMissingSlots`), and execution (`execute`).

## 5-Portal Recipe Catalog (`recipes/portals/`)

The routes and selectors below are tested on [local replicas](../bench/mock-portals/). Recipes can list official domains, but live pages can have different forms and controls. Interactive chat uses the browser planner with [IRCTC-specific guidance](../packages/core/src/site-policies/irctc.ts) for live train searches. The sample submission workflows are for testing with synthetic data.

### 1. IRCTC (`recipes/portals/irctc/`)

| Recipe ID | Mode | Max Tier | Primary Route | Handover / Approval |
|---|---|---|---|---|
| `portal_irctc_train_search` | Read-only | `T1` | `/portal/irctc` | None (read-only search; optional `travelClass` & `quota`) |
| `portal_irctc_ticket_book` | Submission | `T3` | `/portal/irctc` → `/portal/irctc/book` → `/portal/irctc/payment` | T2/T3 approval before booking; pauses cleanly at CAPTCHA / OTP / Payment handover |

### 2. GST Portal (`recipes/portals/gst/`)

| Recipe ID | Mode | Max Tier | Primary Route | Handover / Approval |
|---|---|---|---|---|
| `portal_gst_gstin_lookup` | Read-only | `T1` | `/portal/gst` | Pauses cleanly for CAPTCHA handover whenever `?captcha=1` or a CAPTCHA widget is present |
| `portal_gst_gstr1_submit` | Submission | `T2` | `/portal/gst/gstr1` | T2 approval before submitting return; pauses cleanly at EVC OTP handover |
| `portal_gst_eway_submit` | Submission | `T2` | `/portal/gst/eway` | T2 approval before generating E-Way Bill |

### 3. DigiLocker (`recipes/portals/digilocker/`)

| Recipe ID | Mode | Max Tier | Primary Route | Handover / Approval |
|---|---|---|---|---|
| `portal_digilocker_list_docs` | Read-only | `T1` | `/portal/digilocker` | None (lists/filters issued documents) |
| `portal_digilocker_pull_doc` | Submission | `T3` | `/portal/digilocker/pull` | T3 identity approval before pulling/sharing document; pauses cleanly at MPIN / Aadhaar OTP handover |

### 4. UMANG (`recipes/portals/umang/`)

| Recipe ID | Mode | Max Tier | Primary Route | Handover / Approval |
|---|---|---|---|---|
| `portal_umang_service_search` | Read-only | `T1` | `/portal/umang` | None (searches citizen services directory) |
| `portal_umang_epfo_status` | Read-only | `T1` | `/portal/umang/epfo` | None (12-digit UAN passbook & claim status lookup) |
| `portal_umang_grievance_submit` | Submission | `T2` | `/portal/umang/grievance` | T2 approval before submitting CPGRAMS grievance; pauses cleanly at MPIN / Mobile OTP handover |

### 5. Parivahan — Vahan / Sarathi / eChallan (`recipes/portals/parivahan/`)

| Recipe ID | Mode | Max Tier | Primary Route | Handover / Approval |
|---|---|---|---|---|
| `portal_parivahan_vahan_rc_lookup` | Read-only | `T1` | `/portal/parivahan/vahan` | None (state-branched RC status lookup) |
| `portal_parivahan_sarathi_dl_lookup` | Read-only | `T1` | `/portal/parivahan/sarathi` | None (state/RTO-branched DL status lookup) |
| `portal_parivahan_echallan_lookup` | Read-only | `T1` | `/portal/parivahan/echallan` | None (pending challan lookup) |
| `portal_parivahan_dl_renewal_submit` | Submission | `T2` | `/portal/parivahan/sarathi` | State → RTO branching; T2 approval before submit; pauses cleanly at CAPTCHA / Mobile OTP handover |
| `portal_parivahan_echallan_pay_handover` | Submission | `T3` | `/portal/parivahan/echallan` | Lookup & select challan; T3 financial approval before proceeding; pauses cleanly at Payment / OTP handover |

## Safety Tiers & Mandatory Handover Rules (§5.1–§5.3, §7.2)

- **T0 (Read):** Page observation, navigation, scrolling, waiting (`observe`, `navigate`, `scroll`, `wait_for`). Automatic.
- **T1 (Reversible):** Non-sensitive form fills, search/filter clicks, state/RTO dropdown selections, consent checkboxes. Automatic and logged to SQLite audit.
- **T2 (Consequential):** Form submissions (`Submit Return`, `Generate E-Way Bill`, `Submit Grievance`, `Submit Application`, etc.). Always requires explicit user approval (UI, Telegram, or push-to-talk voice); denying approval stops before submission (`0` unapproved submits).
- **T3 (Financial / Identity):** Ticket booking to payment, eChallan settlement, DigiLocker identity/consent pull. Requires UI or Telegram approval (never voice-only).
- **Mandatory Handover (`captcha` | `otp` | `payment` | `login`):** Karta **never** solves, clicks, types into, or bypasses CAPTCHAs, OTPs, MPINs, or payment fields. Whenever `HandoverDetector` or a step `expectHandover` encounters a checkpoint, execution pauses cleanly and hands control to the user with a Hinglish instruction.
- **Mock Replica Policy (§7.2):** All submission recipes and headline benchmarks run exclusively against local mock replicas (`bench/mock-portals/`), never against real citizen accounts or live payment gateways.

## Adding Community Recipes

1. Place your JSON recipe file under `recipes/portals/<portal>/` (or a custom directory passed to `loadRecipesFromDir`).
2. Follow `RecipeSchema` (`packages/shared/src/browser-types.ts`):
   - Unique alphanumeric `id` (with `_` or `-`), clear `name`, `description`, `intents`, and `domains` (never use `*` or broad TLD wildcards like `*.com`).
   - Declare all `requiredSlots` (plus `optionalSlots` for steps marked `"optional": true`) and write natural Hinglish `clarifyQuestions` for every required slot.
   - Use **zero** hardcoded personal PII (real names, phone numbers, Aadhaar, PAN, GSTIN, passwords, or API keys). Credentials must only use `{{vault:<key>}}` tokens bound to the target domain.
   - Provide a primary `target` (e.g. `{ "css": "#field-id" }`) AND semantic `fallbackTargets` (`label`, `role`+`name`, `placeholder`, `text`) so recipes stay resilient across UI refreshes.
   - Add `verify` checks (`url_contains`, `text_visible`, `element_visible`, `value_equals`, `dom_changed`) on critical transitions and `extractKey` on result observations.
   - Set `maxTier` accurately (`T1` read-only, `T2` consequential submit, `T3` financial/identity) and set `tierOverride` + `expectHandover` on submission/checkpoint transitions.
3. Validate your recipe with:
   ```powershell
   pnpm.cmd test packages/core/src/recipes-portals.test.ts
   ```
