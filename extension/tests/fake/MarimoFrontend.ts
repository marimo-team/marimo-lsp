/**
 * Supplies the marimo exports needed to connect the widget registries.
 *
 * @module
 */
import { atom } from "jotai";
import { vi } from "vite-plus/test";

export const hasRunAnyCellAtom = atom(false);
export const initializePlugins = vi.fn();
export const RuntimeState = { INSTANCE: { start: vi.fn(), stop: vi.fn() } };
export const useTheme = vi.fn();
export const TooltipProvider = vi.fn();
export const OutputRenderer = vi.fn();
