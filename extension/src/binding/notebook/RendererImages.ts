/**
 * Reads notebook images for clipboard access and VS Code's Save As dialog.
 *
 * @module
 *
 * Embedded images and HTTPS responses share a size limit. Remote reads
 * time out after 15 seconds and omit credentials and redirects.
 */
import { Effect, Option, Stream } from "effect";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpClient } from "effect/http";
import type * as vscode from "vscode";

import * as VsCode from "../../platform/VsCode.ts";
import {
  type GetImageData,
  RequestError,
  type SaveImage,
} from "../../renderer/Protocol.ts";

const imageLimitMiB = 50;
const maxImageBytes = imageLimitMiB * 1024 * 1024;

const tooLarge = () =>
  new RequestError({ message: `Image exceeds ${imageLimitMiB} MiB.` });
const unreadable = () =>
  new RequestError({ message: "Could not read the image." });

const parseSource = (src: string) => {
  if (src.startsWith("data:image/")) {
    return Effect.succeed(src);
  }

  const url = URL.parse(src);
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    return Effect.fail(
      new RequestError({
        message: "Expected an embedded image or an HTTPS URL.",
      }),
    );
  }

  return Effect.succeed(url);
};

// Percent encoding can use three characters per byte. Bound the input before
// allocating a decoded copy, then check the actual size.
const decodeDataUri = Effect.fnUntraced(function* (src: string) {
  if (src.length > 3 * maxImageBytes + 256) {
    return yield* tooLarge();
  }

  const match =
    /^data:(image\/[\w.+-]+)(?:;charset=[\w-]+)?(;base64)?,(.+)$/is.exec(src);
  if (!match) {
    return yield* unreadable();
  }

  const [, mime, isBase64, data] = match;
  const bytes = isBase64
    ? yield* Effect.fromResult(Base64.decode(data)).pipe(
        Effect.mapError(unreadable),
      )
    : yield* Effect.try({
        try: () => new TextEncoder().encode(decodeURIComponent(data)),
        catch: unreadable,
      });
  if (bytes.length > maxImageBytes) {
    return yield* tooLarge();
  }

  return { mime, bytes };
});

const fetchImage = Effect.fn("RendererImages.fetchImage")(
  function* (client: HttpClient.HttpClient, url: URL) {
    const response = yield* client
      .pipe(HttpClient.withScope, HttpClient.filterStatusOk)
      .get(url)
      .pipe(Effect.mapError(unreadable));
    const mime = response.headers["content-type"]?.split(";")[0].trim();
    if (!mime || !/^image\/[\w.+-]+$/i.test(mime)) {
      return yield* unreadable();
    }

    // Enforce the limit while reading, even if the server omits Content-Length.
    const chunks: Uint8Array[] = [];
    let size = 0;
    yield* response.stream.pipe(
      Stream.mapError(unreadable),
      Stream.runForEach((chunk) => {
        size += chunk.length;
        if (size > maxImageBytes) {
          return Effect.fail(tooLarge());
        }
        chunks.push(chunk);
        return Effect.void;
      }),
    );

    if (!size) {
      return yield* unreadable();
    }

    return { mime, bytes: Buffer.concat(chunks, size) };
  },
  Effect.scoped,
  Effect.provideService(FetchHttpClient.RequestInit, {
    redirect: "error",
    credentials: "omit",
  }),
  Effect.timeoutOrElse({
    duration: "15 seconds",
    orElse: () => Effect.fail(unreadable()),
  }),
);

function suggestedFilename(source: URL | string) {
  if (source instanceof URL) {
    const file = source.pathname.split("/").pop();
    if (
      file &&
      /^[^/\\:]+\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?)$/i.test(file)
    ) {
      return file;
    }
    return "image.png";
  }

  const type = /^data:image\/([\w.+-]+)[;,]/i.exec(source)?.[1].toLowerCase();
  if (type === "svg+xml") {
    return "image.svg";
  }
  if (type === "jpeg") {
    return "image.jpg";
  }

  return type && /^(png|jpg|gif|webp|bmp|avif|ico|tiff?)$/.test(type)
    ? "image." + type
    : "image.png";
}

/**
 * Creates the image handlers for one notebook.
 *
 * For saved notebooks the dialog suggests a file beside the notebook.
 * The user chooses the destination before the extension reads the image.
 */
export const make = Effect.fnUntraced(function* (
  notebook: vscode.NotebookDocument,
) {
  const code = yield* VsCode.Service;
  const client = yield* HttpClient.HttpClient;
  const read = (source: string | URL) =>
    typeof source === "string"
      ? decodeDataUri(source)
      : fetchImage(client, source);

  const getImageData = Effect.fn("RendererImages.getImageData")(function* ({
    src,
  }: typeof GetImageData.payloadSchema.Type) {
    const source = yield* parseSource(src);

    // The extension can read URLs that the browser blocks. Ask before
    // returning those bytes to the webview.
    if (source instanceof URL) {
      const choice = yield* code.window.showWarningMessage(
        `Allow this notebook to read an image from ${source.origin}?`,
        { modal: true, items: ["Allow"] },
      );
      if (Option.isNone(choice)) {
        return yield* new RequestError({ message: "Image access canceled." });
      }
    }

    const { mime, bytes } = yield* read(source);
    return `data:${mime};base64,${Base64.encode(bytes)}`;
  });

  const saveImage = Effect.fn("RendererImages.saveImage")(function* ({
    src,
  }: typeof SaveImage.payloadSchema.Type) {
    const source = yield* parseSource(src);
    const destination = yield* code.window.showSaveDialog({
      title:
        source instanceof URL
          ? `Save image from ${source.origin}`
          : "Save image",
      defaultUri: notebook.isUntitled
        ? undefined
        : code.Uri.joinPath(notebook.uri, "..", suggestedFilename(source)),
    });
    if (Option.isNone(destination)) {
      return;
    }

    const { bytes } = yield* read(source);
    yield* code.workspace.fs
      .writeFile(destination.value, bytes)
      .pipe(
        Effect.mapError(
          () =>
            new RequestError({ message: "Could not write the image file." }),
        ),
      );
  });

  return { getImageData, saveImage };
});
