import { config } from "./config.ts";
import { localParts, toMinutes } from "./time.ts";
import type { Reminder, User } from "./types.ts";

/** Ventana después de la hora programada en la que todavía se manda el mensaje (por si el cron se atrasa). */
const GRACE_MINUTES = 90;

/** Un recordatorio que lleva más de esto vencido ya no se manda como aviso (sale como "VENCIDO" en el contexto). */
const REMINDER_STALE_HOURS = 6;

export type DueEvent = "reminder" | "morning" | "evening" | "checkin" | "companion_end" | "weekly";

/** ¿Pidió que no le escriba ("no me escribas hoy") o está en sus horas de silencio? */
export function isSilenced(user: User, now: Date): boolean {
  if (user.pausedUntil && Date.parse(user.pausedUntil) > now.getTime()) return true;
  const m = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(user.quietHours ?? "");
  if (!m) return false;
  const t = localParts(now, user.timezone).minutes;
  const from = toMinutes(m[1]);
  const to = toMinutes(m[2]);
  return from < to ? t >= from && t < to : t >= from || t < to; // "22:00-07:00" cruza la medianoche
}

/** Recordatorios que salen ahora: en pausa o en silencio salen los que ella pidió, pero no los segundos avisos. */
export function remindersToSend(user: User, pending: Reminder[], now: Date): Reminder[] {
  const due = dueReminders(pending, now);
  return isSilenced(user, now) ? due.filter((r) => !r.nudge) : due;
}

/** Recordatorios que ya les toca salir (vencidos hace menos de REMINDER_STALE_HOURS). */
export function dueReminders(pending: Reminder[], now: Date): Reminder[] {
  return pending.filter((r) => {
    const age = now.getTime() - Date.parse(r.remindAt);
    return age >= 0 && age < REMINDER_STALE_HOURS * 3_600_000;
  });
}

/**
 * Decide qué mensaje proactivo le toca a una persona en este momento (como máximo uno por tick).
 * Función pura: fácil de probar.
 */
export function dueEvent(user: User, now: Date, pending: Reminder[] = []): DueEvent | null {
  // Los recordatorios los pidió ella, así que salen aunque haya apagado los mensajes proactivos.
  if (remindersToSend(user, pending, now).length) return "reminder";
  // "No me escribas hoy" y horas de silencio: nada más por iniciativa propia.
  if (isSilenced(user, now)) return null;
  // La sesión "acompáñame" también la pidió ella: sus check-ins y su cierre salen siempre.
  const checkinDue = Boolean(user.checkinAt && new Date(user.checkinAt).getTime() <= now.getTime());
  if (user.companion) {
    if (Date.parse(user.companion.endsAt) <= now.getTime()) return "companion_end";
    if (checkinDue) return "checkin";
  }
  if (!user.proactive) return null;
  const local = localParts(now, user.timezone);

  const inWindow = (hhmm: string) => {
    const diff = local.minutes - toMinutes(hhmm);
    return diff >= 0 && diff < GRACE_MINUTES;
  };

  if (checkinDue) return "checkin";
  if (user.lastMorningDate !== local.date && inWindow(user.morningTime)) return "morning";
  if (user.lastEveningDate !== local.date && inWindow(user.eveningTime)) return "evening";
  // Resumen semanal (por defecto, domingo 17:00). Si la base no tiene la columna (undefined), no se manda:
  // sin poder marcarlo como enviado, saldría en cada revisión.
  const isWeeklyDay = new Date(`${local.date}T12:00:00Z`).getUTCDay() === config.weeklyDay;
  if (user.lastWeeklyDate !== undefined && user.lastWeeklyDate !== local.date && isWeeklyDay && inWindow(config.weeklyTime)) {
    return "weekly";
  }
  return null;
}

/** ¿Seguimos dentro de la ventana de 24 h de WhatsApp para mandar texto libre? */
export function withinServiceWindow(user: User, now: Date): boolean {
  if (!user.lastInboundAt) return false;
  return now.getTime() - new Date(user.lastInboundAt).getTime() < 24 * 60 * 60 * 1000 - 5 * 60 * 1000;
}
