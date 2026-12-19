import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Layer, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import * as Vitest from "vite-plus/test";

import * as Catalog from "../src/Catalog.ts";
import * as Host from "../src/index.ts";

const it = EffectVitest.makeMethods(Vitest.it);

const layerDatabase = Layer.mergeAll(
  SqliteClient.layer({ filename: ":memory:" }),
  SecureRandom.layerWebCrypto,
);

type Client = typeof Catalog.Client.Service;

/** Collects the initial events and disconnects at `ready`. */
const readInitialEvents = (catalog: Client, payload: Parameters<Client["Events"]>[0] = {}) =>
  catalog.Events(payload).pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.runCollect,
  );

it.layer(layerDatabase, { buildPerTest: true })((it) => {
  it.layer(Catalog.layer)((it) => {
    it.effect("a new catalog lists one project that can be looked up by ID", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Client;
        const events = yield* readInitialEvents(catalog);
        Vitest.expect(events).toMatchObject([
          {
            event: "host",
            data: { host: { operations: Vitest.expect.arrayContaining(["notebook.save"]) } },
          },
          {
            event: "project",
            data: { project: { name: "Notebooks", root: null, operations: ["notebook.create"] } },
          },
          { event: "ready" },
        ]);
        const home = events.find((event) => event.event === "project")?.data.project;
        Vitest.assert.isDefined(home);
        Vitest.expect(yield* catalog.Project({ id: home.id })).toEqual(home);
        const missing = yield* Effect.flip(
          catalog.Project({ id: Schemas.ProjectId.make("nowhere") }),
        );
        Vitest.expect(missing._tag).toBe("NotFoundProblem");
      }),
    );

    it.effect("a notebook appears after its project and its removal can be replayed", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Client;
        const host = yield* Host.Service;
        const home = (yield* readInitialEvents(catalog, { kinds: ["project"] }))[0];
        Vitest.assert(home?.event === "project");
        const notebook = {
          id: Schemas.NotebookId.make("n1"),
          project_id: home.data.project.id,
          path: null,
          name: "First",
          operations: ["notebook.edit"],
          modified_at: null,
        };
        yield* host.registerNotebook(notebook, "create");
        const snapshot = yield* readInitialEvents(catalog);
        Vitest.expect(snapshot).toMatchObject([
          { event: "host" },
          { event: "project" },
          { event: "notebook", data: { notebook } },
          { event: "ready" },
        ]);

        // Repeating either notification must leave the stream cursor unchanged.
        yield* host.registerNotebook(notebook);
        Vitest.expect(yield* readInitialEvents(catalog)).toEqual(snapshot);
        yield* host.unregisterNotebook(notebook.id, "delete");
        yield* host.unregisterNotebook(notebook.id);
        const cursor = snapshot.at(-1)?.id;
        Vitest.expect(yield* readInitialEvents(catalog, { cursor })).toMatchObject([
          { event: "notebook.removed", data: { id: notebook.id, request_id: "delete" } },
          { event: "ready" },
        ]);
        const fresh = yield* readInitialEvents(catalog, { kinds: ["notebook"] });
        Vitest.expect(fresh.map((e) => e.event)).toEqual(["ready"]);
      }),
    );

    it.effect("an empty selection still receives reset and ready", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Client;
        const events = yield* readInitialEvents(catalog, { kinds: [], cursor: "stale" });
        Vitest.expect(events.map((event) => event.event)).toEqual(["reset", "ready"]);
      }),
    );

    it.effect("an empty cursor fails with InvalidRequestProblem", () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog.Client;
        const empty = yield* Effect.flip(readInitialEvents(catalog, { cursor: "" }));
        Vitest.expect(empty._tag).toBe("InvalidRequestProblem");
      }),
    );
  });

  it.effect("restarting the host preserves the default project and cursor", () =>
    Effect.gen(function* () {
      const snapshot = Effect.flatMap(Catalog.Client, (client) => readInitialEvents(client)).pipe(
        Effect.scoped,
        Effect.provide(Catalog.layer),
      );
      const first = yield* snapshot;
      Vitest.expect(yield* snapshot).toEqual(first);
    }),
  );
});
