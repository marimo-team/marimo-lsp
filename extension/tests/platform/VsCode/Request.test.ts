import * as Vitest from "@effect/vitest";
import { Effect, Exit, Scope } from "effect";

import * as Request from "../../../src/platform/VsCode/Request.ts";

Vitest.it.effect(
  "reports pending requests as canceled when their provider closes",
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const runRequest = yield* Request.makeRunner.pipe(Scope.provide(scope));
      const pending = runRequest(
        {
          isCancellationRequested: false,
          onCancellationRequested: () => ({ dispose() {} }),
        },
        () => Effect.never,
      );
      const canceled = Vitest.expect(pending).rejects.toMatchObject({
        name: "Canceled",
        message: "Canceled",
      });

      yield* Scope.close(scope, Exit.void);
      yield* Effect.promise(() => canceled);
    }),
);
