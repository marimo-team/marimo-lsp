import * as Vitest from "@effect/vitest";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";

import * as Output from "../../src/renderer/Output.ts";

Vitest.it.effect(
  "ignores late copy results and clears feedback when the pointer leaves",
  Effect.fn(function* () {
    const story = yield* Story.make(
      Output.make(() => Effect.void),
      { related: [] },
    );
    const hover = (src: string) =>
      Output.Message.ShowToolbar({ image: { src, top: 4, right: 4 } });

    story
      .send(hover("first"))
      .send(Output.Message.ClickedCopy({ src: "first" }))
      .keepPending(Output.CopyImage.make({ src: "first" }))
      .send(hover("second"))
      .resolve(Output.CopyImage, true);
    Vitest.expect(story.model.copied).toBe(false);

    story
      .send(Output.Message.ClickedCopy({ src: "second" }))
      .resolve(Output.CopyImage, true);
    Vitest.expect(story.model.copied).toBe(true);

    story.send(Output.Message.HideToolbar()).send(hover("second"));
    Vitest.expect(story.model.copied).toBe(false);
  }),
);
