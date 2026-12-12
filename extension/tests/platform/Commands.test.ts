import * as Vitest from "@effect/vitest";
import { Cause, Effect, Logger, References } from "effect";

import { commandId } from "../../src/commands.ts";
import { MarimoCommands } from "../../src/commands/MarimoCommands.ts";
import { withCommandContext } from "../../src/platform/Commands.ts";

const canceled = new Error("Canceled");
canceled.name = "Canceled";
const failure = new Error("boom");

Vitest.it.effect.each([
  { name: "ignores interruption", cause: Cause.interrupt(), logged: false },
  {
    name: "ignores a canceled failure",
    cause: Cause.fail(canceled),
    logged: false,
  },
  {
    name: "ignores a canceled defect",
    cause: Cause.die(canceled),
    logged: false,
  },
  { name: "logs an empty cause", cause: Cause.empty, logged: true },
  { name: "logs a failure", cause: Cause.fail(failure), logged: true },
  { name: "logs a defect", cause: Cause.die(failure), logged: true },
  {
    name: "logs a failure alongside cancellation",
    cause: Cause.fromReasons([
      Cause.makeInterruptReason(),
      Cause.makeDieReason(canceled),
      Cause.makeFailReason(failure),
    ]),
    logged: true,
  },
])("command context $name", ({ cause, logged }) =>
  Effect.gen(function* () {
    const command = MarimoCommands.openAsMarimoNotebook;
    const commandIds: unknown[] = [];
    const logger = Logger.make(({ fiber }) => {
      commandIds.push(
        fiber.getRef(References.CurrentLogAnnotations)["command.id"],
      );
    });
    yield* Effect.failCause(cause).pipe(
      withCommandContext(command),
      Effect.exit,
      Effect.provide(Logger.layer([logger])),
    );
    Vitest.expect(commandIds).toEqual(logged ? [commandId(command)] : []);
  }),
);
