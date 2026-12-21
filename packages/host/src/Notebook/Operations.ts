/**
 * Defines the notebook operations advertised by the host.
 * @module
 */
/** Applies to client-created notebooks. Applications supply permissions for registered notebooks. */
export const defaultOperations = [
  "notebook.update",
  "notebook.delete",
  "notebook.edit",
  "notebook.save",
  "runtime.start",
  "runtime.stop",
  "runtime.restart",
  "runtime.run",
  "runtime.execute",
  "runtime.cancel",
  "runtime.interrupt",
  "input.reply",
] as const;
