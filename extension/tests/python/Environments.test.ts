import { expect } from "@effect/vitest";
import { Effect, Option, Stream } from "effect";
import { vi } from "vite-plus/test";

import * as Environments from "../../src/python/Environments.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

// Other suites may have imported Environments with the empty extension mock.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn());
vi.mock("@vscode/python-environments", () => ({ PythonEnvironments: { api } }));

const it = EffectTest.make(Environments.layer);

it.effect(
  "shares lazy activation and catches a selection change during the initial lookup",
  Effect.fn(function* () {
    const python = yield* Environments.Service;
    const resource = VsCodeTest.Uri.file("/project/notebook.py");
    const environment = {
      envId: { managerId: "conda", id: "initial" },
      environmentPath: VsCodeTest.Uri.file("/env"),
      execInfo: { run: { executable: "conda", args: ["run", "python"] } },
      displayName: "Python",
      displayPath: "/env",
      version: "3.13",
    };
    const changes = new VsCodeTest.EventEmitter<void>();
    api.mockResolvedValue({
      onDidChangeEnvironment: changes.event,
      onDidChangePythonProjects: new VsCodeTest.EventEmitter<void>().event,
      getPythonProject: () => undefined,
      getEnvironment: vi
        .fn()
        .mockImplementationOnce(async () => {
          changes.fire();
          return undefined;
        })
        .mockResolvedValue(environment),
      resolveEnvironment: async () => ({
        ...environment,
        envId: { managerId: "conda", id: "rediscovered" },
      }),
    });

    const selection = python.selection(resource);
    expect(api).not.toHaveBeenCalled();
    const [resolved, active] = yield* Effect.all(
      [
        python.resolve(environment.environmentPath),
        selection.pipe(
          Stream.filter((current) => Option.isSome(current.environment)),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        ),
      ],
      { concurrency: "unbounded" },
    );

    expect(api).toHaveBeenCalledTimes(1);
    expect(active.environment).toEqual(resolved);
  }),
);
