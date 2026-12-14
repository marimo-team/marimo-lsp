import { expect } from "@effect/vitest";
import { Effect, Option, Stream } from "effect";
import { vi } from "vite-plus/test";

import * as Environments from "../../src/python/Environments.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const api = vi.hoisted(() => vi.fn());
vi.mock("@vscode/python-environments", () => ({ PythonEnvironments: { api } }));

const it = EffectTest.make(Environments.layer);

it.effect(
  "shares lazy activation and matches a project selection across discovery passes",
  Effect.fn(function* () {
    const python = yield* Environments.Service;
    const resource = VsCodeTest.Uri.file("/project/notebook.py");
    const project = { name: "project", uri: VsCodeTest.Uri.file("/project") };
    const environment = {
      envId: { managerId: "conda", id: "initial" },
      environmentPath: VsCodeTest.Uri.file("/env"),
      execInfo: { run: { executable: "conda", args: ["run", "python"] } },
      displayName: "Python",
      displayPath: "/env",
      version: "3.13",
    };
    const events = new VsCodeTest.EventEmitter<void>();
    api.mockResolvedValue({
      onDidChangeEnvironments: events.event,
      onDidChangeEnvironment: events.event,
      onDidChangePythonProjects: events.event,
      getEnvironments: async () => [environment],
      getPythonProject: () => project,
      getEnvironment: async () => ({
        ...environment,
        envId: { managerId: "conda", id: "rediscovered" },
      }),
    });

    const selection = python.selection(resource);
    expect(api).not.toHaveBeenCalled();
    const [known, active] = yield* Effect.all(
      [
        Stream.runHead(python.environments).pipe(
          Effect.flatMap(Effect.fromOption),
        ),
        Stream.runHead(selection).pipe(Effect.flatMap(Effect.fromOption)),
      ],
      { concurrency: "unbounded" },
    );

    expect(api).toHaveBeenCalledTimes(1);
    expect(active.project).toEqual(Option.some(project));
    expect(active.environment).toEqual(Option.some(known[0]));
    expect(known[0].command).toEqual(environment.execInfo.run);
  }),
);
