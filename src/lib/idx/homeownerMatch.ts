/**
 * Whole-database address index for the daily reports. Pages every homeowner,
 * including out-of-state rows. The Las Vegas MLS (GLVAR) rarely carries a
 * listing outside its coverage area, so an out-of-state contact matches only
 * when that board actually has the property.
 */
import { homeownerStore } from "@/lib/homeowners/store";
import { indexMatchRows, type MatchIndex } from "./addressMatch";

export async function loadHomeownerMatchIndex(): Promise<MatchIndex> {
  const rows = await homeownerStore().listMatchRows();
  return indexMatchRows(rows);
}
