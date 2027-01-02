export type ClientRectLike = {
  readonly left: number;
  readonly width: number;
};

export function readInputValue(target: unknown): string {
  if (
    typeof target === "object" &&
    target !== null &&
    "value" in target &&
    typeof target.value === "string"
  ) {
    return target.value;
  }
  return "";
}

export function readInputChecked(target: unknown): boolean {
  if (
    typeof target === "object" &&
    target !== null &&
    "checked" in target &&
    typeof target.checked === "boolean"
  ) {
    return target.checked;
  }
  return false;
}

export function readElementRect(target: unknown): ClientRectLike | undefined {
  if (
    typeof target === "object" &&
    target !== null &&
    "getBoundingClientRect" in target &&
    typeof target.getBoundingClientRect === "function"
  ) {
    const raw: unknown = target.getBoundingClientRect();
    if (
      typeof raw === "object" &&
      raw !== null &&
      "left" in raw &&
      "width" in raw &&
      typeof raw.left === "number" &&
      typeof raw.width === "number"
    ) {
      return { left: raw.left, width: raw.width };
    }
  }
  return undefined;
}

export type FocusableElement = {
  readonly focus: () => void;
  readonly isConnected?: boolean;
};

function isFocusableElement(value: unknown): value is FocusableElement {
  return (
    typeof value === "object" &&
    value !== null &&
    "focus" in value &&
    typeof value.focus === "function"
  );
}

export function readActiveElement(): FocusableElement | null {
  const doc: unknown = Reflect.get(globalThis, "document");
  if (typeof doc !== "object" || doc === null || !("activeElement" in doc)) {
    return null;
  }
  const active: unknown = doc.activeElement;
  return isFocusableElement(active) ? active : null;
}

export function focusElement(target: unknown): void {
  if (!isFocusableElement(target)) return;
  if (target.isConnected === false) return;
  target.focus();
}
