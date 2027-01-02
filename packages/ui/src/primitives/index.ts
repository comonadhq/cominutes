import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import {
  createChange,
  createVirtualizer,
  definePrimitive,
  type ChangeDetails,
  type VirtualAlign,
  type VirtualItem,
  type Virtualizer,
  type VirtualizerOptions,
} from "@ui-sdk/core";
import { Button as VendorButton } from "@ui-sdk/react/button";
import { usePart, usePrimitive } from "@ui-sdk/react/primitive";
import { useShortcut as useVendorShortcut } from "@ui-sdk/react/shortcuts";
import {
  AGENT_RISK_ATTR,
  agentRiskProps,
  type AgentActionRisk,
} from "../agent/index";

export {
  createPopup,
  createRovingFocus,
  createSelection,
  createTypeahead,
  createVirtualizer,
  definePrimitive,
  isTypeaheadKey,
  labelOf,
  popupState,
  type ChangeDetails,
  type ChangeSource,
  type Modal,
  type PopupController,
  type PopupOpenOptions,
  type PopupState,
  type RovingFocus,
  type RovingFocusItem,
  type RovingFocusMoveContext,
  type RovingFocusOptions,
  type RovingOrientation,
  type SelectionModel,
  type SelectionOptions,
  type VirtualAlign,
  type VirtualItem,
  type Virtualizer,
  type VirtualizerOptions,
} from "@ui-sdk/core";

export {
  Button,
  type ButtonActionDetails,
  type ButtonApi,
  type ButtonOptions,
  type ButtonProps,
  type ButtonState,
} from "@ui-sdk/react/button";

export {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandItems,
  CommandItemText,
  CommandList,
  CommandPage,
  CommandSeparator,
  CommandShortcut,
  CommandStatus,
  createCommandController,
  type CommandActionDetails,
  type CommandController,
  type CommandData,
  type CommandDataGroup,
  type CommandDataItem,
  type CommandOptions,
  type CommandProps,
} from "@ui-sdk/react/command";

export {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogShortcut,
  DialogTitle,
  DialogTrigger,
  DialogViewport,
  createDialogController,
  type DialogController,
  type DialogOptions,
  type DialogProps,
} from "@ui-sdk/react/dialog";

export {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHandle,
  DrawerOutlet,
  DrawerShortcut,
  DrawerTitle,
  DrawerTrigger,
  createDrawerController,
  type DrawerController,
  type DrawerOptions,
  type DrawerProps,
  type DrawerSide,
} from "@ui-sdk/react/drawer";

export {
  Listbox,
  ListboxGroup,
  ListboxGroupLabel,
  ListboxItem,
  ListboxItemIcon,
  ListboxItemIndicator,
  ListboxItems,
  ListboxSeparator,
  createListboxController,
  type ListboxController,
  type ListboxOptions,
  type ListboxProps,
} from "@ui-sdk/react/listbox";

export {
  Popover,
  PopoverArrow,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverShortcut,
  PopoverTitle,
  PopoverTrigger,
  createPopoverController,
  type PopoverController,
  type PopoverOptions,
  type PopoverProps,
} from "@ui-sdk/react/popover";

export {
  Radio,
  RadioGroup,
  RadioIndicator,
  createRadioGroupController,
  type RadioGroupController,
  type RadioGroupOptions,
} from "@ui-sdk/react/radio";

export {
  Select,
  SelectClear,
  SelectContent,
  SelectEmpty,
  SelectGroup,
  SelectGroupLabel,
  SelectInput,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectLabel,
  SelectList,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  createSelectController,
  type SelectController,
  type SelectOptions,
  type SelectProps,
} from "@ui-sdk/react/select";

export {
  ariaKeyshortcuts,
  formatShortcut,
  registerShortcut,
  shortcuts,
  useShortcut,
  useShortcutHint,
  type ShortcutHandler,
  type ShortcutInfo,
  type ShortcutOptions,
  type UseShortcutOptions,
} from "@ui-sdk/react/shortcuts";

export {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
  createSliderController,
  type SliderController,
  type SliderOptions,
} from "@ui-sdk/react/slider";

export {
  Switch,
  SwitchThumb,
  createSwitchController,
  type SwitchController,
  type SwitchOptions,
} from "@ui-sdk/react/switch";

export {
  Tabs,
  TabsIndicator,
  TabsList,
  TabsPanel,
  TabsTab,
  createTabsController,
  type TabsController,
  type TabsOptions,
} from "@ui-sdk/react/tabs";

export type UseVirtualListOptions = {
  readonly count: number;
  readonly estimateSize: (index: number) => number;
  readonly getKey?: (index: number) => string;
  readonly overscan?: number;
  readonly keepIndexes?: readonly number[];
};

export type VirtualScrollBehavior = "auto" | "instant" | "smooth";

export type UseVirtualListResult = {
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly items: readonly VirtualItem[];
  readonly totalSize: number;
  readonly scrollToIndex: (
    index: number,
    options?: {
      readonly align?: VirtualAlign;
      readonly behavior?: VirtualScrollBehavior;
    },
  ) => void;
  readonly measure: (index: number, el: HTMLElement | null) => () => void;
  readonly refresh: () => void;
};

export function useVirtualList(
  options: UseVirtualListOptions,
): UseVirtualListResult {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const virtualizerRef = useRef<Virtualizer | null>(null);
  if (virtualizerRef.current === null) {
    const config: VirtualizerOptions = {
      count: () => optionsRef.current.count,
      estimate: (index) => optionsRef.current.estimateSize(index),
      key: (index) => optionsRef.current.getKey?.(index) ?? String(index),
      overscan: options.overscan ?? 6,
      keep: () => optionsRef.current.keepIndexes ?? [],
    };
    virtualizerRef.current = createVirtualizer(config);
  }

  const virtualizer = virtualizerRef.current;

  useEffect(() => {
    const el = scrollerRef.current;
    if (el === null) return;
    return virtualizer.connect(el);
  }, [virtualizer]);

  useEffect(() => {
    virtualizer.refresh();
  }, [virtualizer, options.count, options.keepIndexes]);

  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribe = virtualizer.subscribe(listener);
      return () => {
        unsubscribe();
      };
    },
    [virtualizer],
  );

  const getSnapshot = useCallback(() => virtualizer.items(), [virtualizer]);

  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const totalSize = virtualizer.size();

  const scrollToIndex = useCallback(
    (
      index: number,
      scrollOptions?: {
        readonly align?: VirtualAlign;
        readonly behavior?: VirtualScrollBehavior;
      },
    ) => {
      const params: {
        align?: VirtualAlign;
        behavior?: VirtualScrollBehavior;
      } = {};
      if (scrollOptions?.align !== undefined) {
        params.align = scrollOptions.align;
      }
      if (scrollOptions?.behavior !== undefined) {
        params.behavior = scrollOptions.behavior;
      }
      virtualizer.scrollToIndex(index, params);
    },
    [virtualizer],
  );

  const measure = useCallback(
    (index: number, el: HTMLElement | null) => virtualizer.measure(index, el),
    [virtualizer],
  );

  const refresh = useCallback(() => {
    virtualizer.refresh();
  }, [virtualizer]);

  return {
    scrollerRef,
    items,
    totalSize,
    scrollToIndex,
    measure,
    refresh,
  };
}

export type TranscriptAgentItem = {
  readonly value: string;
  readonly label: string;
};

type TranscriptSurfaceOptions = {
  readonly value?: string | null;
  readonly items: readonly TranscriptAgentItem[];
  readonly onValueChange?: (
    value: string | null,
    details: ChangeDetails<"imperative">,
  ) => void;
  readonly onSeekSegment?: (segmentId: string) => void;
};

const transcriptStreamPrimitive = definePrimitive({
  name: "transcript-stream",
  options: {
    value: "string",
    items: "value",
    onValueChange: "callback",
    onSeekSegment: "callback",
  },
  state: (options: TranscriptSurfaceOptions) => ({
    value: options.value ?? null,
    items: options.items,
  }),
  sync: (options: TranscriptSurfaceOptions) => ({
    ...(options.value !== undefined ? { value: options.value } : {}),
    items: options.items,
  }),
  controlled: ["value"],
  api: (context) => {
    const change = createChange(context);
    return {
      getValue: () => context.store.get().value,
      setValue: (value: string | null) => {
        change("value", value, { reason: "imperative" });
        if (value !== null) {
          context.options().onSeekSegment?.(value);
        }
      },
      getItems: () => context.store.get().items,
    };
  },
  slots: (slot) => ({
    root: slot({
      role: "grid",
      keys: ["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "],
      attrs: () => ({ [AGENT_RISK_ATTR]: "safe" }),
      on: {
        keydown: () => undefined,
      },
    }),
  }),
  agent: {
    actions: ["setValue"],
    closed: true,
    items: (api) => api.getItems(),
  },
});

export type TranscriptSurfaceProps = {
  readonly value: string | null;
  readonly items: readonly TranscriptAgentItem[];
  readonly onSelectSegment: (segmentId: string) => void;
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly rowCount: number;
  readonly activeDescendant: string | undefined;
  readonly onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  readonly style: CSSProperties;
  readonly className: string;
  readonly children: ReactNode;
};

export function TranscriptSurface({
  value,
  items,
  onSelectSegment,
  scrollerRef,
  rowCount,
  activeDescendant,
  onKeyDown,
  style,
  className,
  children,
}: TranscriptSurfaceProps) {
  const handle = usePrimitive(transcriptStreamPrimitive, {
    value,
    items,
    onSeekSegment: onSelectSegment,
  });

  return usePart(
    handle,
    "root",
    {},
    {
      ref: scrollerRef,
      role: "grid",
      tabIndex: 0,
      "aria-label": "Transcript stream",
      "aria-rowcount": rowCount,
      ...(activeDescendant !== undefined
        ? { "aria-activedescendant": activeDescendant }
        : {}),
      onKeyDown,
      style,
      className,
      children,
    },
    "div",
  );
}

export type VirtualRowSlice = {
  readonly index: number;
  readonly key: string;
  readonly start: number;
  readonly size: number;
};

export type ActionButtonProps = {
  readonly children?: ReactNode;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly risk?: AgentActionRisk;
  readonly confirmMessage?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly "aria-label"?: string;
  readonly "data-agent-confirm"?: string;
};

export function ActionButton({
  children,
  onClick,
  disabled,
  risk,
  confirmMessage,
  className,
  style,
  "aria-label": ariaLabel,
  "data-agent-confirm": agentConfirm,
}: ActionButtonProps) {
  const riskProps =
    risk !== undefined
      ? agentRiskProps(risk, confirmMessage ?? agentConfirm)
      : agentConfirm !== undefined
        ? { "data-agent-confirm": agentConfirm }
        : {};
  return createElement(
    VendorButton,
    {
      ...(onClick !== undefined ? { onClick: () => onClick() } : {}),
      ...(disabled !== undefined ? { disabled } : {}),
      ...(className !== undefined ? { className } : {}),
      ...(style !== undefined ? { style } : {}),
      ...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {}),
      ...riskProps,
    },
    children,
  );
}

export type KeyboardShortcutOptions = {
  readonly when?: () => boolean;
};

function matchesSimpleShortcut(event: KeyboardEvent, spec: string): boolean {
  const parts = spec
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return false;
  let needMod = false;
  let needShift = false;
  let needAlt = false;
  let keyToken = "";
  for (const part of parts) {
    if (
      part === "mod" ||
      part === "cmd" ||
      part === "meta" ||
      part === "ctrl"
    ) {
      needMod = true;
    } else if (part === "shift") {
      needShift = true;
    } else if (part === "alt" || part === "option") {
      needAlt = true;
    } else {
      keyToken = part;
    }
  }
  if (keyToken.length === 0) return false;
  if (needMod && !(event.metaKey || event.ctrlKey)) return false;
  if (!needMod && (event.metaKey || event.ctrlKey)) return false;
  if (event.shiftKey !== needShift) return false;
  if (event.altKey !== needAlt) return false;
  return event.key.toLowerCase() === keyToken;
}

export function useKeyboardShortcut(
  keys: string | null,
  onTrigger: (event: KeyboardEvent) => void,
  options?: KeyboardShortcutOptions,
): void {
  const latestRef = useRef({ onTrigger, options });
  latestRef.current = { onTrigger, options };

  useVendorShortcut(
    keys,
    (event) => {
      latestRef.current.onTrigger(event);
    },
    options?.when !== undefined ? { when: options.when } : undefined,
  );

  useEffect(() => {
    if (keys === null || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const predicate = latestRef.current.options?.when;
      if (predicate !== undefined && !predicate()) return;
      if (!matchesSimpleShortcut(event, keys)) return;
      event.preventDefault();
      latestRef.current.onTrigger(event);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [keys]);
}
