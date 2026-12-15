import { expect, it } from "@effect/vitest";
import { Cause } from "effect";

import { isExpectedCancellation } from "../../src/platform/Commands.ts";

it("recognizes interruption and VS Code cancellation", () => {
  const canceled = new Error("Canceled");
  canceled.name = "Canceled";
  expect(isExpectedCancellation(Cause.interrupt())).toBe(true);
  expect(isExpectedCancellation(Cause.fail(canceled))).toBe(true);
  expect(isExpectedCancellation(Cause.die(canceled))).toBe(true);
});

it("does not suppress failures alongside cancellation", () => {
  const cause = Cause.fromReasons([
    Cause.makeInterruptReason(),
    Cause.makeDieReason(new Error("boom")),
  ]);
  expect(isExpectedCancellation(cause)).toBe(false);
});
