import type { CSSProperties, ReactNode } from "react";
import { AGENT_RISK_ATTR } from "../agent/index";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "../primitives/index";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";

export type SlideOverSide = "left" | "right" | "top" | "bottom";

function drawerEdgeLayout(
  side: SlideOverSide,
  borderStrong: string,
): { readonly positionClass: string; readonly borderStyle: CSSProperties } {
  switch (side) {
    case "left":
      return {
        positionClass: "inset-y-0 left-0 w-full max-w-md",
        borderStyle: { borderRight: `1px solid ${borderStrong}` },
      };
    case "right":
      return {
        positionClass: "inset-y-0 right-0 w-full max-w-md",
        borderStyle: { borderLeft: `1px solid ${borderStrong}` },
      };
    case "top":
      return {
        positionClass: "inset-x-0 top-0 max-h-[80vh] w-full",
        borderStyle: { borderBottom: `1px solid ${borderStrong}` },
      };
    case "bottom":
      return {
        positionClass: "inset-x-0 bottom-0 max-h-[80vh] w-full",
        borderStyle: { borderTop: `1px solid ${borderStrong}` },
      };
    default: {
      const exhaustive: never = side;
      return exhaustive;
    }
  }
}

export type SlideOverDrawerProps = {
  readonly open?: boolean;
  readonly defaultOpen?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly title: string;
  readonly description?: string;
  readonly triggerLabel?: string;
  readonly side?: SlideOverSide;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly mode?: ColorMode;
};

export function SlideOverDrawer({
  open,
  defaultOpen = false,
  onOpenChange,
  title,
  description,
  triggerLabel,
  side = "right",
  children,
  footer,
  mode = "dark",
}: SlideOverDrawerProps) {
  const palette = resolvePalette(mode);
  const edge = drawerEdgeLayout(side, palette.borderStrong);

  return (
    <div
      data-component="slide-over-drawer"
      data-theme={mode}
      style={{ fontFamily: DesignTokens.typography.fontFamily.sans }}
    >
      <Drawer
        side={side}
        {...(open !== undefined ? { open } : { defaultOpen })}
        {...(onOpenChange !== undefined
          ? {
              onOpenChange: (nextOpen) => {
                onOpenChange(nextOpen);
              },
            }
          : {})}
      >
        {triggerLabel !== undefined && (
          <DrawerTrigger
            {...{ [AGENT_RISK_ATTR]: "safe" }}
            style={{
              backgroundColor: palette.elevated,
              border: `1px solid ${palette.borderStrong}`,
              borderRadius: `${DesignTokens.radii.sm}px`,
              color: palette.textPrimary,
            }}
            className="cursor-pointer px-3 py-1.5 text-xs font-medium"
          >
            {triggerLabel}
          </DrawerTrigger>
        )}

        <DrawerBackdrop
          style={{ backgroundColor: palette.scrim }}
          className="fixed inset-0 z-40"
        />

        <DrawerContent
          data-side={side}
          aria-label={title}
          {...{ [AGENT_RISK_ATTR]: "safe" }}
          style={{
            backgroundColor: palette.surface,
            color: palette.textPrimary,
            ...edge.borderStyle,
          }}
          className={`fixed ${edge.positionClass} z-50 flex flex-col shadow-2xl outline-none`}
        >
          <header
            style={{ borderBottom: `1px solid ${palette.border}` }}
            className="flex items-start justify-between gap-3 px-5 py-4"
          >
            <div>
              <DrawerTitle className="text-sm font-semibold tracking-tight">
                {title}
              </DrawerTitle>
              {description !== undefined && (
                <DrawerDescription
                  style={{ color: palette.textSecondary }}
                  className="mt-1 text-xs"
                >
                  {description}
                </DrawerDescription>
              )}
            </div>

            <DrawerClose
              aria-label="Close drawer"
              {...{ [AGENT_RISK_ATTR]: "safe" }}
              style={{
                border: `1px solid ${palette.border}`,
                color: palette.textSecondary,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="cursor-pointer px-2 py-1 text-xs"
            >
              Esc
            </DrawerClose>
          </header>

          <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

          {footer !== undefined && (
            <footer
              style={{ borderTop: `1px solid ${palette.border}` }}
              className="flex items-center justify-end gap-2 px-5 py-3"
            >
              {footer}
            </footer>
          )}
        </DrawerContent>
      </Drawer>
    </div>
  );
}
