/**
 * Type-only compile-time interfaces for Playwright `page.evaluate()` / `locator.evaluate()`
 * callbacks (`tsconfig.base.json` targets ES2023 without the DOM lib).
 *
 * ZERO runtime code may be placed here — Playwright serializes evaluate callbacks via `.toString()`.
 */

export interface DomEvalRect {
  x: number;
  y: number;
  width: number;
  height: number;
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

export interface DomEvalStyle {
  display: string;
  visibility: string;
  opacity: string;
  overflow?: string;
  overflowX?: string;
  overflowY?: string;
  clip?: string;
  clipPath?: string;
}

export interface DomEvalOption {
  value: string;
  textContent: string | null;
  selected?: boolean;
}

export interface DomEvalElement {
  tagName: string;
  id: string;
  className?: string | { baseVal?: string };
  textContent: string | null;
  innerText?: string;
  type?: string;
  name?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  autocomplete?: string;
  disabled?: boolean;
  checked?: boolean;
  hidden?: boolean;
  isContentEditable?: boolean;
  options?: ArrayLike<DomEvalOption>;
  selectedIndex?: number;
  parentElement?: DomEvalElement | null;
  children?: ArrayLike<DomEvalElement>;
  ownerDocument?: { defaultView?: { location?: { origin?: string } } | null } | null;
  getAttribute(attr: string): string | null;
  setAttribute(attr: string, val: string): void;
  removeAttribute(attr: string): void;
  getBoundingClientRect(): DomEvalRect;
  closest(selector: string): DomEvalElement | null;
  matches?(selector: string): boolean;
  querySelector?(sel: string): DomEvalElement | null;
  querySelectorAll?(sel: string): Iterable<DomEvalElement>;
  scrollIntoView?(options?: { block?: string; inline?: string; behavior?: string }): void;
}

export interface DomEvalDocument {
  title: string;
  body: DomEvalElement | null;
  activeElement: DomEvalElement | null;
  getElementById(id: string): DomEvalElement | null;
  querySelector(sel: string): DomEvalElement | null;
  querySelectorAll(sel: string): Iterable<DomEvalElement>;
}

export interface DomEvalWindow {
  location: { href: string; origin?: string };
  top?: unknown;
  devicePixelRatio?: number;
  scrollX?: number;
  scrollY?: number;
  innerHeight?: number;
  innerWidth?: number;
  getComputedStyle(el: DomEvalElement): DomEvalStyle;
  scrollBy(x: number, y: number): void;
}

export interface DomEvalGlobal {
  document: DomEvalDocument;
  window: DomEvalWindow;
}
