/**
 * Reports a ready host to the launcher when a test supplies its own HTTP responses.
 * @module
 */
import { Context, Deferred, Effect, Layer, Sink, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as ExtensionContext from "./ExtensionContext.ts";

export class Service extends Context.Service<
  Service,
  { readonly exit: Effect.Effect<void> }
>()("test/HostProcess") {}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const exited = yield* Deferred.make<void>();
    const exit = Effect.asVoid(Deferred.succeed(exited, undefined));
    const code = ChildProcessSpawner.ExitCode(0);
    const stdout = Stream.succeed(
      JSON.stringify({
        _tag: "Success",
        port: 12345,
        token: "test",
        notebook_id: "notebook",
        version: "0.26.0",
      }) + "\n",
    ).pipe(Stream.encodeText);
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      stdin: Sink.drain.pipe(Sink.ensuring(exit)),
      stdout,
      stderr: Stream.empty,
      all: stdout,
      exitCode: Effect.as(Deferred.await(exited), code),
      exitStatus: Effect.as(Deferred.await(exited), { _tag: "Exited", code }),
      isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
      kill: () => exit,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    return Layer.mergeAll(
      FetchHttpClient.layer,
      ExtensionContext.layer,
      Layer.succeed(Service, { exit }),
      Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(handle)),
      ),
    );
  }),
);
