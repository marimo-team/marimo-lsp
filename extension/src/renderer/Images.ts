/**
 * Handles webview image URLs and clipboard access for rendered outputs.
 *
 * @module
 */
import { Effect, FiberSet } from "effect";

import * as Client from "./Client.ts";

/**
 * Opens Save As for the image at `src` and preserves its original format.
 *
 * The extension can read data URIs and HTTPS URLs. Convert a webview's
 * private blob URL to a data URI before sending the request.
 */
export const save = Effect.fn("Images.save")(function* (src: string) {
  const rpc = yield* Client.Service;
  if (src.startsWith("blob:")) {
    src = yield* Effect.tryPromise(async (signal) => {
      const blob = await (await fetch(src, { signal })).blob();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return `data:${blob.type};base64,${bytes.toBase64()}`;
    });
  }

  yield* rpc.SaveImage({ src });
});

const renderPng = (src: string) =>
  Effect.tryPromise(async (signal) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = src;
    await image.decode();
    signal.throwIfAborted();

    const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not get canvas context");
    }

    context.drawImage(image, 0, 0);
    return canvas.convertToBlob({ type: "image/png" });
  });

/**
 * Copies an image as a PNG, or copies its URL if the clipboard only supports text.
 *
 * Call this from a click handler. The browser requires the clipboard write
 * to start during the click, but the PNG can resolve later.
 */
export const copy = Effect.fn("Images.copy")(function* (src: string) {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard.write) {
    yield* Effect.tryPromise(() => navigator.clipboard.writeText(src));
    return;
  }

  const rpc = yield* Client.Service;
  const runPromise = yield* FiberSet.makeRuntimePromise();

  // A cross-origin image may be visible but unreadable from a canvas.
  const png = renderPng(src).pipe(
    Effect.catch(() =>
      rpc.GetImageData({ src }).pipe(Effect.flatMap(renderPng)),
    ),
  );

  yield* Effect.tryPromise(() =>
    navigator.clipboard.write([
      new ClipboardItem({ "image/png": runPromise(png) }),
    ]),
  );
}, Effect.scoped);
