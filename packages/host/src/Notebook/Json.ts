/**
 * Encodes JSON for content hashes.
 * @module
 */

import { Order } from "effect";

/** A `JSON.stringify` replacer that sorts object keys and preserves array order. */
export const sortKeys = (_key: string, value: unknown) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort((a, b) => Order.String(a[0], b[0])));
};
