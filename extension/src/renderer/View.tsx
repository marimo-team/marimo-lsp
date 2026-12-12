/// <reference lib="dom" />

/**
 * Renders notebook outputs and dispatches user interactions to the webview's Effect services.
 *
 * @module
 */
import { Effect, FiberSet, Schema } from "effect";
import * as React from "react";
import * as ReactDOM from "react-dom";
import type * as vscode from "vscode-notebook-renderer";

import * as Client from "./Client.ts";
import * as Images from "./Images.ts";
import * as MarimoFrontend from "./MarimoFrontend.ts";
import { OutputRoots } from "./outputRoots.ts";
import * as Protocol from "./Protocol.ts";
import { suppressEmbeddedErrorDialog } from "./suppressEmbeddedErrorDialog.ts";

type RunAction = <E>(action: Effect.Effect<void, E, Client.Service>) => void;
const decodeOutput = Schema.decodeUnknownSync(Protocol.OutputItem);

/**
 * Creates VS Code's render and dispose callbacks for one webview.
 *
 * Each output ID keeps its React root across updates. Disposing a single
 * output leaves the shared RPC client running. Closing the scope unmounts
 * all remaining outputs and interrupts pending actions.
 */
export const make = Effect.gen(function* () {
  const roots = new OutputRoots();
  yield* Effect.addFinalizer(() => Effect.sync(() => roots.dispose()));

  const runFork = yield* FiberSet.makeRuntime<Client.Service>();
  const run: RunAction = (action) => {
    runFork(
      action.pipe(
        Effect.catch((error) =>
          Effect.logError("Renderer action failed").pipe(
            Effect.annotateLogs({ error }),
          ),
        ),
      ),
    );
  };

  return {
    // Decode first so a malformed update leaves the current output intact.
    renderOutputItem(data, element) {
      const item = decodeOutput(data.json());
      const root = roots.acquire(data.id, element);

      // VS Code measures the element as soon as this callback returns.
      // A deferred paint can overlap the next cell (#579, #598).
      ReactDOM.flushSync(() => {
        root.render(<CellOutput item={item} run={run} />);
      });
    },
    disposeOutputItem(id) {
      roots.dispose(id);
    },
  } satisfies vscode.RendererApi;
});

// VS Code binds single letters to notebook commands. Keep typing inside
// the widget while allowing shortcuts such as paste. AltGr can produce
// text even when the browser reports that Ctrl is pressed.
function stopTypingPropagation(event: KeyboardEvent) {
  if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) {
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.getModifierState("AltGraph")) {
    return;
  }

  if (
    event
      .composedPath()
      .some(
        (node) =>
          node instanceof HTMLElement &&
          (node.isContentEditable ||
            node.matches("input, textarea, select, .cm-editor") ||
            node.tagName.startsWith("MARIMO-")),
      )
  ) {
    event.stopPropagation();
  }
}

// Listen on the output itself so events from widget shadow roots are included.
function attachListeners(element: HTMLDivElement) {
  const controller = new AbortController();
  const signal = controller.signal;
  element.addEventListener("keydown", stopTypingPropagation, { signal });
  element.addEventListener("keyup", stopTypingPropagation, { signal });
  element.addEventListener("click", suppressEmbeddedErrorDialog, {
    capture: true,
    signal,
  });

  return () => controller.abort();
}

function CellOutput(props: { item: Protocol.OutputItem; run: RunAction }) {
  const theme = MarimoFrontend.useTheme().theme;
  const [hover, setHover] = React.useState<{
    image: HTMLImageElement;
    container: HTMLElement;
  } | null>(null);

  return (
    <div
      className={`marimo-cell-output p-4 pb-8 ${theme}`}
      data-vscode-output-container="true"
      ref={attachListeners}
      onMouseOver={(event) => {
        if (event.target instanceof HTMLImageElement) {
          event.stopPropagation();
          setHover({ image: event.target, container: event.currentTarget });
        }
      }}
      onMouseOut={(event) => {
        if (!(event.target instanceof HTMLImageElement)) {
          return;
        }

        const next = event.relatedTarget;
        if (next instanceof Element && next.closest(".image-toolbar")) {
          return;
        }

        event.stopPropagation();
        setHover(null);
      }}
    >
      {"related" in props.item ? (
        props.item.related.map((cell) => (
          <div key={cell.cell_id}>
            <button
              type="button"
              className="text-link underline"
              onClick={() =>
                props.run(
                  Client.Service.use((rpc) =>
                    rpc.NavigateToCell({ cellId: cell.cell_id }),
                  ),
                )
              }
            >
              {cell.message || "Go to related cell"}
            </button>
          </div>
        ))
      ) : (
        <MarimoFrontend.TooltipProvider>
          <MarimoFrontend.OutputRenderer
            cellId={props.item.cell_id}
            message={{ ...props.item.media, channel: "output" }}
          />
        </MarimoFrontend.TooltipProvider>
      )}
      {hover && (
        <ImageToolbar
          image={hover.image}
          container={hover.container}
          onMouseLeave={() => setHover(null)}
          run={props.run}
        />
      )}
    </div>
  );
}

interface ImageToolbarProps {
  run: RunAction;
  image: HTMLImageElement;
  container: HTMLElement;
  onMouseLeave: () => void;
}

function ImageToolbar(props: ImageToolbarProps) {
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!copied) {
      return undefined;
    }

    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const rect = props.image.getBoundingClientRect();
  const parentRect = props.container.getBoundingClientRect();
  const top = rect.top - parentRect.top + 4;
  const right = parentRect.right - rect.right + 4;

  return (
    <div
      className="image-toolbar"
      style={{ top, right }}
      onMouseLeave={(e) => {
        // Keep the toolbar open when the pointer moves back onto the image.
        if (e.relatedTarget !== props.image) {
          props.onMouseLeave();
        }
      }}
    >
      <button
        type="button"
        title="Copy image to clipboard"
        onClick={() =>
          props.run(
            Images.copy(props.image.src).pipe(
              Effect.tap(() => Effect.sync(() => setCopied(true))),
            ),
          )
        }
      >
        {copied ? checkIcon : copyIcon}
      </button>
      <button
        type="button"
        title="Save image"
        onClick={() => props.run(Images.save(props.image.src))}
      >
        {downloadIcon}
      </button>
    </div>
  );
}

const iconProps = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

const copyIcon = (
  <svg {...iconProps}>
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
  </svg>
);

const checkIcon = (
  <svg {...iconProps}>
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

const downloadIcon = (
  <svg {...iconProps}>
    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);
