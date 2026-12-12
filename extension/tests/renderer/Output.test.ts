import * as Vitest from "@effect/vitest";
import { Effect } from "effect";
import { Story } from "effect/ui/testing";

import * as Output from "../../src/renderer/Output.ts";

Vitest.it.effect(
  "shows feedback only for the copied image and cancels the timer on leave",
  Effect.fn(function* () {
    const story = yield* Story.make(Output.component, { related: [] });
    const hover = (src: string) =>
      Output.Message.ShowToolbar({ image: { src, top: 4, right: 4 } });

    story
      .send(hover("first"))
      .send(Output.Message.ClickedCopy({ src: "first" }))
      .expectExact(Output.Copy.make({ src: "first" }))
      .keepPending(Output.Copy)
      .send(hover("second"))
      .resolve(Output.Copy, true);
    Vitest.expect(story.model.copied).toBe(false);

    story
      .send(Output.Message.ClickedCopy({ src: "second" }))
      .resolve(Output.Copy, true);
    Vitest.expect(story.model.copied).toBe(true);
    Vitest.expect(story.subscriptions).toEqual(["copy-feedback"]);

    story.send(Output.Message.HideToolbar());
    Vitest.expect(story.subscriptions).toEqual([]);
    Vitest.expect(story.model.image).toBeNull();
  }),
);
