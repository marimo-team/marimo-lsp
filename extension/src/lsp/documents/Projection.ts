/**
 * Orders notebook cells for Python language servers.
 * @module
 */
import { Graph } from "effect";

import type * as Analysis from "../../notebook/Analysis.ts";
import type * as Buffer from "../../notebook/Buffer.ts";

/**
 * Returns the original cell snapshots in dependency order.
 *
 * Visit cells and their dependencies in editor order. If an edit creates
 * a cycle, include each cell once so the server can still analyze it.
 */
export function fromSnapshot(snapshot: Analysis.Snapshot): Buffer.Cells {
  const { cells, analysis } = snapshot;
  const graph = Graph.directed<Buffer.Cell, void>((mutable) => {
    const nodeByCellId = Object.fromEntries(
      cells.map((cell) => [cell.id, Graph.addNode(mutable, cell)]),
    );

    for (const { id } of cells) {
      const dependencies = analysis[id].parents.map(
        (parent) => nodeByCellId[parent],
      );

      // Node indices follow editor order, even when parent IDs arrive out of order.
      for (const dependency of dependencies.sort((a, b) => a - b)) {
        Graph.addEdge(mutable, nodeByCellId[id], dependency, undefined);
      }
    }
  });

  const start = Array.from(Graph.indices(Graph.nodes(graph)));

  // Edges point to dependencies, so postorder visits each dependency first.
  // Graph.topo would throw on cycles.
  return Array.from(Graph.values(Graph.dfsPostOrder(graph, { start })));
}
