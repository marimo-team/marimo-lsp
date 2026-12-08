import * as Vitest from "@effect/vitest";
import { Data, Effect, Logger, References } from "effect";

import { commandId } from "../../src/commands.ts";
import { MarimoCommands } from "../../src/commands/MarimoCommands.ts";
import { withCommandContext } from "../../src/platform/Commands.ts";

class InvalidCommandArgument extends Data.TaggedError(
  "InvalidCommandArgument",
)<{ readonly message: string }> {}

Vitest.describe("command error context", () => {
  Vitest.it.effect("logs failures with their command ID", () => {
    const logs: Array<Record<string, unknown>> = [];
    const wireId = commandId(MarimoCommands.openAsMarimoNotebook);
    const logger = Logger.make(({ fiber }) => {
      logs.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
    });

    return Effect.fail(
      new InvalidCommandArgument({ message: "invalid command argument" }),
    ).pipe(
      withCommandContext(MarimoCommands.openAsMarimoNotebook),
      Effect.exit,
      Effect.provide(Logger.layer([logger])),
      Effect.tap(() =>
        Effect.sync(() => {
          Vitest.expect(logs).toHaveLength(1);
          Vitest.expect(logs[0]).toMatchObject({
            "command.id": wireId,
          });
        }),
      ),
    );
  });
});
