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

export { useTheme } from "@marimo-team/frontend/unstable_internal/theme/useTheme.ts";
export { OutputRenderer } from "@marimo-team/frontend/unstable_internal/components/editor/Output.tsx";
export { TooltipProvider } from "@marimo-team/frontend/unstable_internal/components/ui/tooltip.tsx";
