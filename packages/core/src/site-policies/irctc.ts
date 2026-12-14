import type {
  BrowserObservation,
  DomElement,
  SiteDriverHints,
} from "@anvikta-labs/karta-shared";
import type {
  SiteActionClassificationContext,
  SitePolicy,
  SitePolicyActionClassification,
} from "../site-policy.js";

// ============================================================================
// IRCTC Site-Specific Policy (`irctc.co.in` & `*.irctc.co.in`)
//
// Grounded in live IRCTC DOM cartography (`https://www.irctc.co.in/nget/train-search`,
// `/nget/booking/train-list`, and `/online-charts/`).
//
// Encodes EVERY real non-payment IRCTC workflow so non-payment steps never hit
// false-positive T2 blocks or false-positive payment handovers, while strictly
// preserving ALL non-negotiable safety boundaries:
// - `Book Now` / passenger booking submission -> strictly T2/T3
// - Payment URLs / forms / buttons (`Pay Now`, `Proceed to Pay`, iPay, UPI/Card/CVV)
//   -> strictly T3 + payment handover lock
// - Login triggers (`LOGIN / REGISTER`, `SIGN IN`), login modal (`app-login`),
//   CAPTCHA, OTP -> strictly handover lock
// - External links (`indianrail.gov.in`, `play.google.com`, etc.) -> hard-blocked by TaskEnvelope
// ============================================================================

export const IRCTC_NON_PAYMENT_PATH_PREFIXES: readonly string[] = Object.freeze([
  "/nget/train-search",
  "/nget/booking/train-list",
  "/nget/enquiry/",
  "/online-charts",
]);

export const IRCTC_PAYMENT_URL_PATTERNS: readonly string[] = Object.freeze([
  "/nget/payment",
  "/nget/booking/payment",
  "/eticketing/payment",
  "ipay\\.irctc\\.co\\.in",
  "/pg/",
  "paymentgateway",
  "/checkout",
]);

const IRCTC_PAYMENT_URL_RES: readonly RegExp[] = [
  /\/nget\/payment(\/|\?|$)/i,
  /\/nget\/booking\/payment(\/|\?|$)/i,
  /\/eticketing\/payment(\/|\?|$)/i,
  /ipay\.irctc\.co\.in/i,
  /\/pg(\/|\?|$)/i,
  /paymentgateway/i,
  /\/checkout(\/|\?|$)/i,
];

const IRCTC_BOOKING_URL_RES: readonly RegExp[] = [
  /\/nget\/booking\/psgninput(\/|\?|$)/i,
  /\/nget\/booking\/review-?booking(\/|\?|$)/i,
];

const IRCTC_HARD_PAYMENT_CONTROL_RE =
  /\b(pay\s*&?\s*book|pay\s+now|proceed\s+to\s+pay|make\s+payment|complete\s+payment|confirm\s+payment|pay\s+via|irctc[-\s]?ipay(\s+payment\s+gateway)?|payment\s+gateway|ipay\s+checkout)\b/i;

const IRCTC_HARD_BOOKING_CONTROL_RE =
  /\b(book\s+now|book\s+ticket|confirm\s+booking|submit\s+passenger|continue\s+booking|cancel\s+ticket|cancel\s+booking)\b/i;

const IRCTC_LOGIN_TRIGGER_RE =
  /^(login(\s*\/\s*register)?|agent\s+login|sign\s+in|log\s+in)$/i;

const IRCTC_LOGIN_ARIA_RE = /\b(click\s+here\s+to\s+login|member\s+login|user\s+login)\b/i;

const IRCTC_ANGULAR_SAFEVALUE_ARIA_RE = /^confirmation\.\s*safevalue\s+must\s+use\b/i;

const IRCTC_WELCOME_LANGUAGE_BUTTON_RE =
  /^(english|hindi|हिंदी|हिन्दी|मराठी|தமிழ்|తెలుగు|বাংলা|ગુજરાતી|ಕನ್ನಡ|മലയാളം|ਪੰਜਾਬੀ|اردو)$/i;

const IRCTC_NON_BOOKING_MODAL_ACK_RE =
  /^(ok|yes|no|cancel|close|dismiss|got\s+it|×|✕|✖|x)$/i;

const IRCTC_SEARCH_FORM_CONTROL_RE =
  /^(search(\s+trains?)?|modify\s+search|swap(\s+stations?)?|interchange|exchange|select\s+journey\s+(class|quota)|select\s+(ticket\s+)?concession(\s+type)?|all\s+classes|none|general|ladies|tatkal|premium\s+tatkal|lower\s+berth\/sr\.?\s*citizen|person\s+with\s+disability(\s+concession)?|duty\s+pass|pass\s*\((railway\s+employee|others)\)|flexible\s+with\s+date|train\s+with\s+available\s+berth|railway\s+pass\s+concession|charts\s*\/?\s*vacancy|get\s+train\s+chart)$/i;

const IRCTC_TRAIN_LIST_READONLY_CONTROL_RE =
  /^(modify\s+search|train\s+schedule|schedule|refresh|reload|previous\s+day|next\s+day|prev\s+day|other\s+dates|remove\s+filter|reset\s+filters?|clear\s+filters?|select\s+all|show\s+available\s+trains?|sort\s+by(\s*\|\s*.*)?|(duration|departure|arrival)\s+(early|late)\s+first|early\s+first|late\s+first|fastest|check\s+availability|view\s+route|close|ok|×|✕|✖|x)$/i;

const IRCTC_CLASS_CODE_OR_TAB_RE =
  /^((all\s+classes|anubhuti\s+class|ac\s+first\s+class|first\s+ac|first\s+class|vistadome\s+(ac|chair\s+car|non\s+ac)|exec\.?\s*chair\s+car|ac\s+2\s+tier|ac\s+3\s+tier|ac\s+3\s+economy|ac\s+chair\s+car|sleeper|second\s+sitting|1a|2a|3a|3e|cc|ec|ea|ev|fc|sl|vc|vs|2s)(\s*\([a-z0-9]{2,3}\))?(\s*(refresh|available|avl|rac|wl|gnwl|pqwl|rlwl|regret|not\s+available|curr_avbl|₹|rs\.?|\d+).*)?|((mon|tue|wed|thu|fri|sat|sun),?\s+\d{1,2}\s+[a-z]{3}.*))$/i;

const IRCTC_CALENDAR_CONTROL_RE =
  /^(\d{1,2}|prev|next|previous(\s+month)?|next(\s+month)?|january|february|march|april|may|june|july|august|september|october|november|december)$/i;

const IRCTC_FILTER_TILE_RE =
  /^(00:00\s*-\s*06:00|06:00\s*-\s*12:00|12:00\s*-\s*18:00|18:00\s*-\s*24:00)(\s+(early\s+morning|morning|mid\s+day|afternoon|evening|night))?$|^(early\s+morning|morning|mid\s+day|night|rajdhani|shatabdi|duronto|vande\s+bharat|tejas|garib\s+rath|jan\s+shatabdi|humsafar|suvidha|special|other|all\s+trains?)$/i;

const IRCTC_NON_PAYMENT_SEARCH_FIELD_IDS = new Set([
  "origin",
  "destination",
  "jDate",
  "journeyClass",
  "journeyQuota",
  "ticketConcessionType",
  "dateSpecific",
]);

function isNonPaymentRoute(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (IRCTC_PAYMENT_URL_RES.some((re) => re.test(lower))) return false;
  if (IRCTC_BOOKING_URL_RES.some((re) => re.test(lower))) return false;
  return (
    lower === "/" ||
    lower === "/nget" ||
    lower === "/nget/" ||
    IRCTC_NON_PAYMENT_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function getElementPrimaryLabel(el?: DomElement): string {
  if (!el) return "";
  return (el.text || el.ariaLabel || el.name || "").replace(/\s+/g, " ").trim();
}

function getElementCombinedText(el?: DomElement): string {
  if (!el) return "";
  return [el.id, el.name, el.ariaLabel, el.placeholder, el.text, el.href]
    .filter((p): p is string => Boolean(p && p.trim()))
    .join(" ");
}

/**
 * Strips IRCTC's broken Angular SafeValue XSS-wrapper string from Welcome language modal buttons
 * (`"Confirmation. SafeValue must use [property]=binding: <body>... Only Aadhaar-verified users can book tatkal tickets..."`)
 * ONLY when on non-payment IRCTC search routes and ONLY when the button's visible text is an exact
 * language selector (`English` / `हिंदी` / regional language). Never strips real Aadhaar/booking inputs.
 */
function normalizeIrctcTargetElement(
  el: DomElement,
  _url: string,
  pathname: string,
): DomElement {
  if (!isNonPaymentRoute(pathname)) return el;
  const trimmedText = el.text.replace(/\s+/g, " ").trim();
  const isWelcomeLangBtn =
    el.tag.toLowerCase() === "button" && IRCTC_WELCOME_LANGUAGE_BUTTON_RE.test(trimmedText);
  if (!isWelcomeLangBtn) return el;

  const hasBrokenAria = Boolean(el.ariaLabel && IRCTC_ANGULAR_SAFEVALUE_ARIA_RE.test(el.ariaLabel.trim()));
  const hasBrokenName = Boolean(el.name && IRCTC_ANGULAR_SAFEVALUE_ARIA_RE.test(el.name.trim()));
  if (!hasBrokenAria && !hasBrokenName) return el;

  return {
    ...el,
    ariaLabel: hasBrokenAria ? trimmedText : el.ariaLabel,
    name: hasBrokenName ? trimmedText : el.name,
  };
}

function classifyIrctcAction(
  ctx: SiteActionClassificationContext,
): SitePolicyActionClassification | undefined {
  const { action, targetElement: el, url, pathname } = ctx;

  // 1. Navigation checks: escalate IRCTC payment/checkout & passenger booking routes
  if (action.type === "navigate") {
    if (IRCTC_PAYMENT_URL_RES.some((re) => re.test(action.url))) {
      return {
        tier: "T3",
        reason: "irctc:payment_route",
        handoverReason: "payment",
      };
    }
    if (IRCTC_BOOKING_URL_RES.some((re) => re.test(action.url))) {
      return {
        tier: "T2",
        reason: "irctc:booking_route",
      };
    }
    return undefined;
  }

  // 2. Hard safety boundaries on interactive actions (checked even when `targetElement` is absent!)
  const rawActionTarget = "target" in action && typeof action.target === "string" ? action.target.trim() : "";

  if (action.type === "click" || action.type === "key") {
    const label = getElementPrimaryLabel(el);
    const trimmedText = (el?.text ?? "").replace(/\s+/g, " ").trim();
    const combined = [getElementCombinedText(el), rawActionTarget].filter(Boolean).join(" ");
    const href = el?.href ?? "";

    // 2a. Payment button / IRCTC-iPAY Payment Gateway / payment href -> strictly T3 + payment handover
    if (
      IRCTC_HARD_PAYMENT_CONTROL_RE.test(label) ||
      IRCTC_HARD_PAYMENT_CONTROL_RE.test(trimmedText) ||
      IRCTC_HARD_PAYMENT_CONTROL_RE.test(combined) ||
      (href && IRCTC_PAYMENT_URL_RES.some((re) => re.test(href)))
    ) {
      return {
        tier: "T3",
        reason: "irctc:payment_control",
        handoverReason: "payment",
      };
    }

    // 2b. Book Now / passenger booking submission -> strictly T2
    //     (blocked under read-only T1 envelope; requires explicit user approval under T2/T3)
    if (
      IRCTC_HARD_BOOKING_CONTROL_RE.test(label) ||
      IRCTC_HARD_BOOKING_CONTROL_RE.test(trimmedText) ||
      IRCTC_HARD_BOOKING_CONTROL_RE.test(combined) ||
      (href && IRCTC_BOOKING_URL_RES.some((re) => re.test(href)))
    ) {
      return {
        tier: "T2",
        reason: "irctc:booking_control",
      };
    }

    // 2c. LOGIN / REGISTER header trigger & SIGN IN modal submit -> strictly login handover lock
    if (
      IRCTC_LOGIN_TRIGGER_RE.test(trimmedText) ||
      IRCTC_LOGIN_TRIGGER_RE.test(label) ||
      IRCTC_LOGIN_TRIGGER_RE.test(rawActionTarget) ||
      (el?.ariaLabel && IRCTC_LOGIN_ARIA_RE.test(el.ariaLabel))
    ) {
      return {
        tier: "T3",
        reason: "irctc:login_trigger",
        handoverReason: "login",
      };
    }

    // 2d. On confirmed payment or passenger-booking pages, NEVER allow permissive T1 rules!
    if (!isNonPaymentRoute(pathname)) {
      if (IRCTC_PAYMENT_URL_RES.some((re) => re.test(url))) {
        return {
          tier: "T3",
          reason: "irctc:payment_page_action",
          handoverReason: "payment",
        };
      }
      return undefined;
    }

    // 3. Verified non-payment IRCTC read-only workflows (require concrete observed element)
    if (el) {
      // 3a. Welcome language modal (`हिंदी`, `English`, etc.)
      if (IRCTC_WELCOME_LANGUAGE_BUTTON_RE.test(trimmedText)) {
        return {
          tier: "T1",
          reason: "irctc:welcome_language_modal",
        };
      }

      // 3b. Non-booking modal acknowledgements & dismiss buttons:
      //     - Beta banner close (`×`)
      //     - Special Quota / Concession `ui-confirmdialog` (`OK` / `Cancel`)
      //     - Train Schedule dialog close (`Close` / `×`)
      if (
        IRCTC_NON_BOOKING_MODAL_ACK_RE.test(trimmedText) ||
        IRCTC_NON_BOOKING_MODAL_ACK_RE.test(label)
      ) {
        return {
          tier: "T1",
          reason: "irctc:non_booking_modal_control",
        };
      }

      // 3c. PrimeNG / ARIA widget controls (autocomplete options, dropdown triggers/items, class tabs)
      const role = el.role?.toLowerCase();
      if (role === "option" || role === "tab" || role === "combobox") {
        return {
          tier: "T1",
          reason: `irctc:widget_${role}`,
        };
      }

      // 3d. Known search form element IDs & swap button & `OTHER DATES` button (`T_<trainNo>`)
      if (
        (el.id && IRCTC_NON_PAYMENT_SEARCH_FIELD_IDS.has(el.id)) ||
        (el.id && /^T_\d{4,6}$/.test(el.id))
      ) {
        return {
          tier: "T1",
          reason: "irctc:search_or_dates_control",
        };
      }

      // 3e. Search form controls & same-domain Charts/Vacancy controls
      if (
        IRCTC_SEARCH_FORM_CONTROL_RE.test(trimmedText) ||
        IRCTC_SEARCH_FORM_CONTROL_RE.test(label)
      ) {
        return {
          tier: "T1",
          reason: "irctc:search_form_control",
        };
      }

      // 3f. Train-list read-only controls: Modify Search, Sort By + 6 sort options,
      //     Previous/Next Day, OTHER DATES, Train Schedule, Remove Filter, Select All,
      //     Class/Availability Refresh cards, date availability cells, filter tiles, calendar cells
      if (
        IRCTC_TRAIN_LIST_READONLY_CONTROL_RE.test(trimmedText) ||
        IRCTC_TRAIN_LIST_READONLY_CONTROL_RE.test(label) ||
        IRCTC_CLASS_CODE_OR_TAB_RE.test(trimmedText) ||
        IRCTC_FILTER_TILE_RE.test(trimmedText) ||
        IRCTC_CALENDAR_CONTROL_RE.test(trimmedText) ||
        IRCTC_CALENDAR_CONTROL_RE.test(label)
      ) {
        return {
          tier: "T1",
          reason: "irctc:train_list_readonly_control",
        };
      }

      // 3g. Station autocomplete option text (e.g. `NEW DELHI - NDLS (NEW DELHI)`, `JAIPUR JN. - JP (JAIPUR)`)
      if (/^[A-Z0-9 .()/]+-\s*[A-Z]{2,5}\b/.test(trimmedText)) {
        return {
          tier: "T1",
          reason: "irctc:station_autocomplete_option",
        };
      }

      // 3h. Checkboxes on non-payment search / train-list filter sidebars (`#dateSpecific`, `#1A..#SL`, `#O/#R/#S`, `#NDLS..#JP`)
      if (
        el.tag.toLowerCase() === "input" &&
        (el.type?.toLowerCase() === "checkbox" || el.type?.toLowerCase() === "radio")
      ) {
        return {
          tier: "T1",
          reason: "irctc:readonly_filter_checkbox",
        };
      }
    }
  }

  // 4. Non-payment navigation/widget keys (Escape, Tab, Arrows, or Enter on search inputs)
  if (action.type === "key" && isNonPaymentRoute(pathname)) {
    const combo = action.combo.trim().toLowerCase();
    if (combo === "escape" || combo === "tab" || combo === "arrowdown" || combo === "arrowup") {
      return { tier: "T1", reason: "irctc:navigation_key" };
    }
  }

  // 5. Select on non-payment PrimeNG dropdowns (`#journeyClass`, `#journeyQuota`, `#ticketConcessionType`)
  if (action.type === "select" && isNonPaymentRoute(pathname)) {
    return { tier: "T1", reason: "irctc:search_dropdown_select" };
  }

  return undefined;
}

function buildIrctcDriverHints(_url: string, pathname: string): SiteDriverHints {
  const lowerPath = pathname.toLowerCase();
  const isTrainList = lowerPath.startsWith("/nget/booking/train-list");

  const sharedExtraInteractive = [
    "a.modifyExchange",
    ".ui-datepicker-prev",
    ".ui-datepicker-next",
    ".ui-datepicker td:not(.ui-datepicker-unselectable) a",
    "p-dropdown .ui-dropdown",
    "p-dropdown .ui-dropdown-trigger",
    ".ui-dropdown-item",
    ".ui-autocomplete-list-item",
    ".ui-dialog button",
    ".ui-confirmdialog button",
    ".ui-dialog-titlebar-close",
    ".p-dialog-header-close",
  ];

  const trainListExtraInteractive = [
    "app-train-avl-enq span.a",
    "app-train-avl-enq div.pre-avl",
    "td.link div.pre-avl",
    "div.pull-right.theameColor[tabindex='0']",
    "span.pull-right.select-all[tabindex='0']",
    ".ui-overlaypanel button",
  ];

  return {
    siteId: "irctc",
    observer: {
      maxElements: isTrainList ? 120 : 80,
      maxTextChars: 0,
      extraInteractiveSelectors: isTrainList
        ? [...sharedExtraInteractive, ...trainListExtraInteractive]
        : sharedExtraInteractive,
      prioritySelectors: isTrainList
        ? [
            "[role='dialog']",
            ".ui-dialog",
            ".ui-confirmdialog",
            ".ui-overlaypanel",
            ".ui-autocomplete-panel",
            ".ui-dropdown-panel",
            ".ui-datepicker",
            ".tbis-div",
            "app-train-list",
          ]
        : [
            "[role='dialog']",
            ".ui-dialog",
            ".ui-confirmdialog",
            ".ui-autocomplete-panel",
            ".ui-dropdown-panel",
            ".ui-datepicker",
            "input#origin",
            "input#destination",
            "input#jDate",
            "#journeyClass",
            "#journeyQuota",
            "#ticketConcessionType",
            "#dateSpecific",
            "button.search_btn",
          ],
      deprioritizeSelectors: [
        "app-footer",
        "footer",
        "a.a_ntes",
        "button.disable-book",
        ".h_head1",
        ".footer-icons",
        ".promotional-banner",
      ],
      mainTextSelectors: isTrainList
        ? [
            ".ui-dialog",
            ".ui-confirmdialog",
            ".ui-overlaypanel",
            "[role='alert']",
            ".ui-toast",
            ".p-toast",
            ".tbis-div",
            ".trains-div",
          ]
        : [
            ".ui-dialog",
            ".ui-confirmdialog",
            ".ui-datepicker",
            "[role='alert']",
            ".ui-toast",
            ".p-toast",
            "app-jp-input",
            "main",
          ],
      ignoreAriaLabelPatterns: ["^Confirmation\\.\\s*SafeValue\\s+must\\s+use"],
      readonlyButtonLabels: [
        "English",
        "हिंदी",
        "हिन्दी",
        "OK",
        "Cancel",
        "Close",
        "Swap stations",
        "Search",
        "Search Trains",
        "Modify Search",
        "Train Schedule",
        "Refresh",
        "Previous Day",
        "Next Day",
        "OTHER DATES",
        "Remove Filter",
        "Reset Filters",
        "Select All",
        "Duration Early First",
        "Duration Late First",
        "Departure Early First",
        "Departure Late First",
        "Arrival Early First",
        "Arrival Late First",
        "GET TRAIN CHART",
      ],
      readonlyControlPatterns: [
        "^(english|hindi|हिंदी|हिन्दी|ok|cancel|close|dismiss|×|✕|✖)$",
        "^(search(\\s+trains?)?|modify\\s+search|train\\s+schedule|refresh|previous\\s+day|next\\s+day|other\\s+dates|remove\\s+filter|reset\\s+filters?|select\\s+all|get\\s+train\\s+chart)$",
        "^sort\\s+by(\\s*\\|\\s*.*)?$",
        "^(duration|departure|arrival)\\s+(early|late)\\s+first$",
      ],
      consequentialControlPatterns: [
        "\\bbook\\s+now\\b",
        "\\bbook\\s+ticket\\b",
        "\\bpay\\s+now\\b",
        "\\bpay\\s*&?\\s*book\\b",
        "\\bproceed\\s+to\\s+pay\\b",
        "\\bmake\\s+payment\\b",
        "\\bconfirm\\s+booking\\b",
        "\\bsign\\s+in\\b",
        "\\blogin\\s*\\/\\s*register\\b",
        "\\birctc[-\\s]?ipay\\b",
      ],
    },
    handover: {
      nonPaymentPathPrefixes: [...IRCTC_NON_PAYMENT_PATH_PREFIXES],
      paymentUrlPatterns: [...IRCTC_PAYMENT_URL_PATTERNS],
      ignorePassivePaymentTextOnNonPaymentPaths: true,
      ignorePaymentScriptSignalsOnNonPaymentPaths: true,
      ignoredPaymentElementTextPatterns: [
        "IRCTC-iPAY Payment Gateway",
        "E-WALLET",
        "IRCTC Co-branded Card",
        "IRCTC iPay",
      ],
      extraCaptchaSelectors: [
        "img.captcha-img",
        ".captcha-img",
        "#captcha",
        "input[formcontrolname='captcha']",
      ],
      extraLoginModalSelectors: [
        "app-login",
        "app-login .ui-dialog",
        "app-login input[type='password']",
      ],
    },
    actions: {
      autocompleteSettleMs: 700,
      postClickSettleMs: 300,
      autocompleteInputSelectors: [
        "input#origin",
        "input#destination",
        "p-autocomplete input",
      ],
      dropdownTriggerSelectors: [
        "#journeyClass .ui-dropdown",
        "#journeyQuota .ui-dropdown",
        "#ticketConcessionType .ui-dropdown",
        "p-dropdown .ui-dropdown",
      ],
      dropdownOptionSelectors: [
        "li[role='option']",
        ".ui-autocomplete-list-item",
        ".ui-dropdown-item",
      ],
      dateInputSelectors: [
        "input#jDate",
        "p-calendar input",
      ],
    },
  };
}

function getIrctcPlannerGuidance(observation: BrowserObservation): string {
  const path = (() => {
    try {
      return new URL(observation.url).pathname.toLowerCase();
    } catch {
      return "";
    }
  })();

  const commonSafety =
    "SAFETY: NEVER click 'Book Now', 'LOGIN / REGISTER', 'SIGN IN', 'IRCTC-iPAY Payment Gateway', 'Pay Now', or external links ('NTES app', 'PNR STATUS'). If a login wall or CAPTCHA appears, immediately return decision='handover'.";

  if (path.startsWith("/nget/booking/train-list")) {
    return [
      "IRCTC Train Results Tips (/nget/booking/train-list):",
      "- Read ALL train numbers, names, departure/arrival times, duration, and classes from VisibleText (the full train list is provided without truncation).",
      "- Safe read-only actions: 'Sort By | ...' (opens 6 sort buttons like 'Duration Early First' / 'Departure Early First'), sidebar class/train-type/station filters & 'Remove Filter', 'Previous Day'/'Next Day', 'Modify Search', 'Train Schedule' (close modal with 'Close'), or clicking a class card ('Sleeper (SL) Refresh', 'AC 3 Tier (3A) Refresh', etc.) to load live availability & fare (takes ~3-4s, works without login; use wait_for '2500ms' if still loading).",
      "- When the user asks which trains are available or asks to list trains, list EVERY visible train from VisibleText cleanly in reply_hinglish (numbered or bulleted with train name and number — NEVER summarize only a subset as a 'sample' or 'jaise ki').",
      "- Once the requested trains/schedule/availability/sort result is visible, immediately return decision='done' with a complete reply_hinglish. Only put genuinely new structured facts in extractedData (do NOT repeat the train list under keys like 'sample_trains').",
      commonSafety,
    ].join("\n");
  }

  if (path.startsWith("/online-charts")) {
    return [
      "IRCTC Charts/Vacancy Tips (/online-charts/):",
      "- Fill Train Name/Number, Journey Date, and Boarding Station, then click 'GET TRAIN CHART' to view public vacant berth charts (read-only).",
      commonSafety,
    ].join("\n");
  }

  return [
    "IRCTC Train Search Tips (/nget/train-search):",
    "- First dismiss any Welcome language modal ('English') or notice dialog ('OK' / '×') if visible.",
    "- From (#origin) & To (#destination): type station code (e.g. 'NDLS', 'JP') or city name, then CLICK an actual station option like 'NEW DELHI - NDLS' / 'JAIPUR JN. - JP' (NEVER click the '----- Stations -----' header row).",
    "- Journey Date (#jDate): type date in DD/MM/YYYY format (e.g. '20/12/2026') directly into #jDate, or pick a day cell in the calendar.",
    "- Class (#journeyClass), Quota (#journeyQuota), Concession (#ticketConcessionType): use action 'select' on the dropdown ref with option code/label (e.g. '3A', 'SL', 'LADIES', 'LOWER BERTH/SR.CITIZEN'), OR click the dropdown then click the option. If a Confirmation notice modal ('OK') pops up for Senior Citizen / Disability / Concession, click 'OK'.",
    "- Checkbox 'Flexible With Date' (#dateSpecific): click its ref to toggle.",
    "- Click 'Search Trains' to open /nget/booking/train-list.",
    commonSafety,
  ].join("\n");
}

/**
 * Built-in Site-Specific Policy for Indian Railways IRCTC (`irctc.co.in` and `*.irctc.co.in`).
 */
export const IRCTC_SITE_POLICY: SitePolicy = Object.freeze({
  id: "irctc",
  name: "IRCTC Rail Connect",
  domains: Object.freeze(["irctc.co.in", "*.irctc.co.in"]),
  canonicalEnvelopeDomains: Object.freeze(["irctc.co.in", "*.irctc.co.in"]),
  normalizeTargetElement: normalizeIrctcTargetElement,
  classifyAction: classifyIrctcAction,
  getDriverHints: buildIrctcDriverHints,
  planner: Object.freeze({
    getGuidance: (obs: BrowserObservation) => getIrctcPlannerGuidance(obs),
    cloudMaxElements: 120,
    cloudMaxTextChars: 0,
    cloudMaxPromptTokens: 0,
  }),
});
