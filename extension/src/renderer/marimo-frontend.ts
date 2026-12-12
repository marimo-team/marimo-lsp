/**
 * Adapts marimo's frontend output components for a notebook webview.
 *
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";

import "@marimo-team/frontend/unstable_internal/css/common.css";
import "@marimo-team/frontend/unstable_internal/css/globals.css";
import "@marimo-team/frontend/unstable_internal/css/codehilite.css";
import "@marimo-team/frontend/unstable_internal/css/katex.min.css";
import "@marimo-team/frontend/unstable_internal/css/md.css";
import "@marimo-team/frontend/unstable_internal/css/admonition.css";
import "@marimo-team/frontend/unstable_internal/css/md-tooltip.css";
import "@marimo-team/frontend/unstable_internal/css/table.css";
// @ts-expect-error The JavaScript module provides runtime imports without declarations.
import * as untyped from "./marimo-frontend-untyped.js";

/** Returns the light or dark theme marimo resolved for this webview. */
export const useTheme: () => { theme: "light" | "dark" } = untyped.useTheme;

/** Renders host media in the context of its originating cell. */
export const OutputRenderer: React.FC<{
  cellId: typeof Schemas.CellId.Type;
  message: typeof Schemas.Media.Type & { channel: "output" };
}> = untyped.OutputRenderer;

/** Applies marimo's tooltip timing to interactive outputs. */
export const TooltipProvider: React.FC<React.PropsWithChildren> =
  untyped.TooltipProvider;
