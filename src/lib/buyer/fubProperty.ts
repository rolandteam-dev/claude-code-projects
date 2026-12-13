/**
 * Map a normalized listing to the property object Follow Up Boss accepts on
 * a property event. Ported from the unmerged property-view helper. This file
 * does not call Follow Up Boss.
 */
import type { Listing } from "@/lib/idx/types";

export type FubProperty = {
  street?: string;
  city?: string;
  state?: string;
  code?: string;
  mlsNumber?: string;
  price?: number;
  forRent?: boolean;
  url?: string;
  bedrooms?: number;
  bathrooms?: number;
  area?: number;
  /** Lot size in acres, the same unit `Listing.lotAcres` uses. */
  lot?: number;
  type?: string;
};

/** Maps our Listing model onto the Follow Up Boss property shape. */
export function toFubProperty(listing: Listing, url: string): FubProperty {
  return {
    street: listing.address.line1,
    city: listing.address.city,
    state: listing.address.state,
    code: listing.address.postalCode,
    mlsNumber: listing.mlsNumber,
    price: listing.listPrice,
    forRent: false,
    url,
    bedrooms: listing.beds,
    bathrooms: listing.baths,
    area: listing.sqft,
    lot: listing.lotAcres,
    type: listing.propertyType,
  };
}
