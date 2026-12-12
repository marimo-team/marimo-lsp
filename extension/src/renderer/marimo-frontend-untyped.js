/**
 * Exposes marimo components whose imports pull in the full notebook editor.
 *
 * @module
 *
 * Vite bundles these JavaScript exports without asking TypeScript to check
 * marimo's editor under the extension's compiler settings. Keep the types
 * used by the renderer in `marimo-frontend.ts`. Import small, independent
 * frontend modules directly there whenever possible.
 */

export { hasRunAnyCellAtom } from "@marimo-team/frontend/unstable_internal/components/editor/cell/useRunCells.ts";
export {
  handleWidgetMessage,
  WIDGET_REGISTRY,
} from "@marimo-team/frontend/unstable_internal/plugins/impl/anywidget/registry.ts";

export { useTheme } from "@marimo-team/frontend/unstable_internal/theme/useTheme.ts";
export { OutputRenderer } from "@marimo-team/frontend/unstable_internal/components/editor/Output.tsx";
export { ConsoleOutput } from "@marimo-team/frontend/unstable_internal/components/editor/output/console/ConsoleOutput.tsx";
export { TooltipProvider } from "@marimo-team/frontend/unstable_internal/components/ui/tooltip.tsx";
export { UI_ELEMENT_REGISTRY } from "@marimo-team/frontend/unstable_internal/core/dom/uiregistry.ts";
export { RuntimeState } from "@marimo-team/frontend/unstable_internal/core/kernel/RuntimeState.ts";
export { initializePlugins } from "@marimo-team/frontend/unstable_internal/plugins/plugins.ts";
