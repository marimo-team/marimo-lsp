/**
 * Orders notebook cells for Python language servers.
 *
 * @module
 */
import { Graph } from "effect";

import type * as Analysis from "./Analysis.ts";

type Cells = Analysis.Snapshot["cells"];

/**
 * Moves dependencies before their first use without changing the cell snapshots.
 *
 * Visit cells and their parents in editor order.
 */
export function fromSnapshot({ cells, analysis }: Analysis.Snapshot): Cells {
  const graph = Graph.directed<Cells[number], void>((mutable) => {
    const nodes = Object.fromEntries(
      cells.map((cell) => [cell.id, Graph.addNode(mutable, cell)]),
    );

    for (const { id } of cells) {
      const parents = analysis[id].parents ?? [];
      const dependencies = parents.map((parent) => nodes[parent]);

      for (const dependency of dependencies.sort((a, b) => a - b)) {
        Graph.addEdge(mutable, nodes[id], dependency, undefined);
      }
    }
  });

  const start = Array.from(Graph.indices(Graph.nodes(graph)));

  // Prefer Graph.dfsPostOrder because Graph.topo throws on cycles. With edges
  // pointing to dependencies, postorder gives a topological order for a DAG
  // and still emits each cell once when an edit introduces a cycle.
  return Array.from(Graph.values(Graph.dfsPostOrder(graph, { start })));
}
