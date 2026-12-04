// Recordatorios que se repiten ("todos los días a las 8", "los martes", "cada día 15").
// La regla se guarda como texto corto:
//   "daily"         todos los días
//   "weekdays"      de lunes a viernes
//   "weekly:1,4"    ciertos días de la semana (0 = domingo … 6 = sábado)
//   "monthly:15"    un día del mes (si el mes es más corto, el último día)
//   ""              no se repite

import { localParts, localToIso } from "./time.ts";

const RULE = /^(daily|weekdays|weekly:[0-6](,[0-6])*|monthly:([1-9]|[12]\d|3[01]))$/;

/** Devuelve la regla limpia, o "" si no es válida. */
export function normalizeRepeat(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const r = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!RULE.test(r)) return "";
  if (r.startsWith("weekly:")) {
    const days = [...new Set(r.slice(7).split(",").map(Number))].sort((a, b) => a - b);
    return `weekly:${days.join(",")}`;
  }
  return r;
}

const DAY_NAMES = ["domingos", "lunes", "martes", "miércoles", "jueves", "viernes", "sábados"];

/** Cómo decirlo en el contexto del modelo. */
export function describeRepeat(rule: string): string {
  if (rule === "daily") return "todos los días";
  if (rule === "weekdays") return "de lunes a viernes";
  if (rule.startsWith("weekly:")) return `los ${rule.slice(7).split(",").map((d) => DAY_NAMES[Number(d)]).join(", ")}`;
  if (rule.startsWith("monthly:")) return `cada día ${rule.slice(8)} del mes`;
  return "";
}

function matches(rule: string, y: number, m: number, d: number): boolean {
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (rule === "daily") return true;
  if (rule === "weekdays") return weekday >= 1 && weekday <= 5;
  if (rule.startsWith("weekly:")) return rule.slice(7).split(",").map(Number).includes(weekday);
  if (rule.startsWith("monthly:")) {
    const want = Number(rule.slice(8));
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return d === Math.min(want, last);
  }
  return false;
}

/**
 * Próxima vez que toca, a la misma hora local que `remindAtIso`, estrictamente después de `after`
 * (no se ponen al día los avisos que se perdieron si el servidor estuvo caído). null si la regla no sirve.
 */
export function nextOccurrence(rule: string, remindAtIso: string, timeZone: string, after: Date): string | null {
  if (!normalizeRepeat(rule)) return null;
  const base = localParts(new Date(remindAtIso), timeZone);
  const [y0, m0, d0] = base.date.split("-").map(Number);
  for (let k = 1; k <= 400; k++) {
    const day = new Date(Date.UTC(y0, m0 - 1, d0 + k));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    if (!matches(rule, y, m, d)) continue;
    const pad = (n: number) => String(n).padStart(2, "0");
    const iso = localToIso(`${y}-${pad(m)}-${pad(d)}T${base.time}`, timeZone);
    if (iso && Date.parse(iso) > after.getTime()) return iso;
  }
  return null;
}
