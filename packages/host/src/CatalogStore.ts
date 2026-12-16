/**
 * Stores the host's catalog and publishes changes to connected readers.
 * @module
 *
 * The catalog and notebook handlers share this store. Calling it directly
 * lets a notebook update its listing in the transaction that changes the
 * notebook. A failed write leaves both streams unchanged.
 */
import * as Host from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Equal, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/sql";

import * as Id from "./Id.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

type StreamEvent = typeof Host.StreamEvent.Type;
type Notebook = typeof Schemas.Notebook.Type;
type ProjectId = typeof Schemas.ProjectId.Type;

/** Reads the catalog and maintains its notebook listings. */
export interface Interface {
  /** Opens a snapshot or replay and follows matching changes. */
  readonly events: (
    cursor: string | undefined,
    filters: Records.Filters,
  ) => Stream.Stream<StreamEvent>;
  /** Fails with `NotFoundProblem` when the project is absent. */
  readonly getProject: (
    id: ProjectId,
  ) => Effect.Effect<typeof Schemas.Project.Type, Problems.NotFoundProblem>;
  /** Lists a new or renamed notebook in an existing project. */
  readonly putNotebook: (notebook: Notebook, requestId: string) => Effect.Effect<void>;
  /** Removes the listing if it exists, leaving the notebook's own records untouched. */
  readonly removeNotebook: (
    id: typeof Schemas.NotebookId.Type,
    requestId: string,
  ) => Effect.Effect<void>;
}

/** The catalog store shared by the host's RPC handlers. */
export class Service extends Context.Service<Service, Interface>()("@marimo/host/CatalogStore") {}

const hostId = "host";

// The ownership chain determines snapshot order.
const Hosts = Records.kind("host", Schemas.Host, { id: () => hostId });
const Projects = Records.kind("project", Schemas.Project, {
  id: (project) => project.id,
  owner: () => ({ kind: "host", id: hostId }),
});
const Notebooks = Records.kind("notebook", Schemas.Notebook, {
  id: (notebook) => notebook.id,
  owner: (notebook) => ({ kind: "project", id: notebook.project_id }),
});

const operations: ReadonlyArray<string> = [
  "notebook.create",
  "notebook.update",
  "notebook.delete",
  "notebook.edit",
];

/** Opens the stored catalog and creates the default project if there are no projects. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Records.setup;

    const readers = Readers.make<StreamEvent>();
    const records = yield* Records.make("catalog", {
      events: Host.StreamEvent,
      publish: readers.publish,
    });

    yield* Effect.orDie(
      sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* records.get(Hosts, hostId);
          if (!Equal.equals(stored, Option.some({ operations }))) {
            yield* records.put(Hosts, { operations });
          }
          if ((yield* records.all(Projects)).length > 0) return;
          yield* records.put(Projects, {
            id: Schemas.ProjectId.make(yield* Id.make("proj")),
            name: "Notebooks",
            root: null,
            status: "indexed",
            message: null,
            operations: ["notebook.create"],
          });
        }),
      ),
    );

    const events: Interface["events"] = (cursor, filters) =>
      readers.follow(records.stream, filters, records.open(cursor, filters));

    const getProject = Effect.fn("CatalogStore.getProject")(function* (id: ProjectId) {
      const project = yield* records.get(Projects, id);
      if (Option.isNone(project)) {
        return yield* new Problems.NotFoundProblem({ detail: `No project with id ${id}.` });
      }
      return project.value;
    });

    const putNotebook: Interface["putNotebook"] = (notebook, requestId) =>
      records.put(Notebooks, notebook, requestId);

    const removeNotebook: Interface["removeNotebook"] = (id, requestId) =>
      Effect.asVoid(records.remove(Notebooks, id, requestId));

    return Service.of({ events, getProject, putNotebook, removeNotebook });
  }),
);
