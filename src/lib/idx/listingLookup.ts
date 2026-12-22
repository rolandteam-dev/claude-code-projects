import type { Listing } from "./types";

export type ListingLookup =
  | { status: "ok"; listing: Listing }
  | { status: "gone" }
  | { status: "missing" };
