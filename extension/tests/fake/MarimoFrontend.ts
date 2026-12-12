/**
 * Supplies the marimo frontend exports used by the webview tests.
 *
 * @module
 *
 * Vitest reuses modules within a worker, so the view and widget tests
 * must see the same frontend regardless of which runs first.
 */
import { atom } from "jotai";
import { createElement, type PropsWithChildren } from "react";
import { vi } from "vite-plus/test";

export const hasRunAnyCellAtom = atom(false);
export const initializePlugins = vi.fn();
export const RuntimeState = { INSTANCE: { start: vi.fn(), stop: vi.fn() } };
export const useTheme = () => ({ theme: "light" });
export const TooltipProvider = ({ children }: PropsWithChildren) => children;
export const OutputRenderer = () =>
  createElement("img", { src: "data:image/png;base64,AQID" });
