import { Cause, Context, Effect, Layer, Schema, Scope } from "effect";
import type { Rpc, RpcGroup } from "effect/rpc";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import type {
  VscodeBuiltinCommand,
  VscodeCommandArgs,
  VscodeCommandResult,
} from "../commands.ts";
import * as Protocol from "../commands/Protocol.ts";
import * as Request from "./VsCode/Request.ts";
import * as Scoped from "./VsCode/Scoped.ts";
import * as Window from "./Window.ts";

/** Only suppress cancellation when no other failure accompanies it. */
export function isExpectedCancellation(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => {
      if (Cause.isInterruptReason(reason)) {
        return true;
      }
      const error = Cause.isFailReason(reason) ? reason.error : reason.defect;
      return error instanceof Error && error.name === "Canceled";
    })
  );
}

type Payloads = {
  [C in RpcGroup.Rpcs<typeof Protocol.Rpcs> as C["_tag"]]: Rpc.Payload<C>;
};

// Infer each handler's dependencies separately. The scoped runner needs their union.
type Services = Record<keyof Payloads, unknown>;

type Handlers<R extends Services> = {
  [K in keyof R]: (
    payload: Payloads[K & keyof Payloads],
  ) => Effect.Effect<void, never, R[K]>;
};

type OnExecuted = (id: string, success: boolean) => Effect.Effect<void>;

export interface Interface {
  readonly executeVSCode: <C extends VscodeBuiltinCommand>(
    command: C,
    ...args: VscodeCommandArgs<C>
  ) => Effect.Effect<VscodeCommandResult<C>>;
  readonly register: <R extends Services>(
    handlers: Handlers<R>,
    onExecuted: OnExecuted,
  ) => Effect.Effect<void, never, Scope.Scope | R[keyof R]>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Commands",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const win = yield* Window.Service;
    const api = vscode.commands;

    const executeVSCode = Effect.fn("Commands.executeVSCode")(function* <
      C extends VscodeBuiltinCommand,
    >(command: C, ...args: VscodeCommandArgs<C>) {
      return yield* Effect.promise(() =>
        api.executeCommand<VscodeCommandResult<C>>(command, ...args),
      );
    });

    const register = Effect.fn("Commands.register")(function* <
      R extends Services,
    >(handlers: Handlers<R>, onExecuted: OnExecuted) {
      const runPromise = yield* Request.makeScopedRunner<R[keyof R]>();
      const bind = <K extends keyof Payloads>(
        name: K,
        schema: Schema.Decoder<Payloads[K]>,
      ) => {
        const id = Protocol.commandId(name);
        const decode = Schema.decodeUnknownEffect(schema);
        const callback = (arg: unknown) =>
          decode(arg).pipe(
            Effect.flatMap(handlers[name]),
            Effect.withSpan("command", { attributes: { "command.id": id } }),
            Effect.matchCauseEffect({
              onSuccess: () => onExecuted(id, true),
              onFailure: Effect.fnUntraced(function* (cause) {
                yield* onExecuted(id, false);
                if (isExpectedCancellation(cause)) return;
                yield* Effect.logError(cause);
                yield* win.showWarningMessage(
                  `Something went wrong in ${JSON.stringify(id)}. See marimo logs for more info.`,
                );
              }),
            }),
            Effect.annotateLogs({ "command.id": id }),
            runPromise,
          );

        return Scoped.acquireDisposable(() =>
          api.registerCommand(id, callback),
        );
      };
      for (const rpc of Protocol.Rpcs.requests.values()) {
        yield* bind(rpc._tag, rpc.payloadSchema);
      }
    });

    return Service.of({ executeVSCode, register });
  }),
);

export const defaultLayer = layer.pipe(Layer.provide(Window.layer));
