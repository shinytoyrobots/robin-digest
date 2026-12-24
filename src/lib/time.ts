import { config } from "../config.js";

/** Calendar day (YYYY-MM-DD) in the configured timezone. Lexical order is date order. */
export function localDay(at: Date = new Date(), timeZone: string = config.cronTimezone): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
