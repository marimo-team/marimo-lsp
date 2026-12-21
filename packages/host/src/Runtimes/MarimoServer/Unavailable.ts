import { Data } from "effect";

/** Explains to the notebook user why the runtime could not start or stopped unexpectedly. */
export class Unavailable extends Data.TaggedError("Runtimes.Unavailable")<{
  readonly message: string;
}> {}
