/**
 * Search criteria for a Ruuster email.
 *
 * Click history wins, then Follow Up Boss city/price, then the fallback:
 * Henderson and Las Vegas single-family homes from $350,000 to $750,000.
 */
export const FALLBACK_CITIES = ["Henderson", "Las Vegas"] as const;
export const FALLBACK_MIN_PRICE = 350_000;
export const FALLBACK_MAX_PRICE = 750_000;

export type SearchCriteria = {
  cities: string[];
  minPrice: number;
  maxPrice: number;
  source: "clicks" | "fub" | "fallback";
};

export type CriteriaPerson = {
  price?: number;
  cities?: string[];
  custom?: Record<string, unknown>;
};

function money(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === "string") {
    const n = Number(value.replace(/[$,\s]/g, ""));
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return undefined;
}

function cityName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 40) return undefined;
  return text.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function citiesFrom(values: unknown): string[] {
  const raw = Array.isArray(values) ? values : typeof values === "string" ? values.split(/[,;/]/) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const city = cityName(item);
    if (!city) continue;
    const key = city.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(city);
  }
  return out;
}

function customLookup(custom: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv, key: string): unknown {
  if (!custom) return undefined;
  const named = (env[key] ?? "").trim();
  if (named && custom[named] != null) return custom[named];
  return undefined;
}

export function fallbackCriteria(): SearchCriteria {
  return {
    cities: [...FALLBACK_CITIES],
    minPrice: FALLBACK_MIN_PRICE,
    maxPrice: FALLBACK_MAX_PRICE,
    source: "fallback",
  };
}

function bandAround(price: number): { minPrice: number; maxPrice: number } {
  const minPrice = Math.max(50_000, Math.round(price * 0.85));
  const maxPrice = Math.round(price * 1.15);
  return { minPrice, maxPrice: Math.max(maxPrice, minPrice + 25_000) };
}

/**
 * Prior Ruuster clicks store the cities and prices the contact actually opened.
 * A later email stays inside that band instead of jumping back to the fallback.
 */
export function criteriaFromClicks(
  clicks: readonly { city?: string; price?: number }[],
): SearchCriteria | null {
  const cities = citiesFrom(clicks.map((click) => click.city).filter(Boolean));
  const prices = clicks.map((click) => click.price).filter((price): price is number => typeof price === "number" && price > 0);
  if (!cities.length && !prices.length) return null;
  const fallback = fallbackCriteria();
  if (prices.length) {
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    const around = bandAround((low + high) / 2);
    return {
      cities: cities.length ? cities : fallback.cities,
      minPrice: Math.min(around.minPrice, Math.round(low * 0.9)),
      maxPrice: Math.max(around.maxPrice, Math.round(high * 1.1)),
      source: "clicks",
    };
  }
  return { ...fallback, cities, source: "clicks" };
}

export function criteriaFromFub(person: CriteriaPerson, env: NodeJS.ProcessEnv = process.env): SearchCriteria | null {
  const custom = person.custom ?? {};
  const cities = citiesFrom([
    ...(person.cities ?? []),
    customLookup(custom, env, "RUUSTER_FUB_CITY_FIELD"),
    custom.city,
    custom.City,
  ]);
  const minCustom = money(customLookup(custom, env, "RUUSTER_FUB_MIN_PRICE_FIELD"));
  const maxCustom = money(customLookup(custom, env, "RUUSTER_FUB_MAX_PRICE_FIELD"));
  const price = money(person.price) ?? money(custom.price) ?? money(custom.Price);
  if (!cities.length && !minCustom && !maxCustom && !price) return null;
  const fallback = fallbackCriteria();
  if (minCustom || maxCustom) {
    return {
      cities: cities.length ? cities : fallback.cities,
      minPrice: minCustom ?? fallback.minPrice,
      maxPrice: maxCustom ?? fallback.maxPrice,
      source: "fub",
    };
  }
  if (price) {
    const band = bandAround(price);
    return {
      cities: cities.length ? cities : fallback.cities,
      minPrice: band.minPrice,
      maxPrice: band.maxPrice,
      source: "fub",
    };
  }
  return { ...fallback, cities, source: "fub" };
}

export function resolveCriteria(args: {
  clicks?: readonly { city?: string; price?: number }[];
  person?: CriteriaPerson;
  env?: NodeJS.ProcessEnv;
}): SearchCriteria {
  return criteriaFromClicks(args.clicks ?? []) ?? criteriaFromFub(args.person ?? {}, args.env) ?? fallbackCriteria();
}
