import { generateJstDatePart } from "../utils/operation-logger.js";

export const DAY_MS = 24 * 60 * 60 * 1000;

export function startOfJstDay(now: Date): number {
  return Date.parse(`${generateJstDatePart(now)}T00:00:00+09:00`);
}
