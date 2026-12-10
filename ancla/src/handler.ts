import type { Brain } from "./brain.ts";
import { config } from "./config.ts";
import { chooseMode, type Mode } from "./modes.ts";
import { countryFromPhone } from "./dialect.ts";
import type { Store } from "./store/index.ts";
import { costUsd, type Usage, type UsageRecord } from "./pricing.ts";
import { nextOccurrence } from "./recurrence.ts";
import { isValidTime, isValidTimeZone, localMidnightIso, localToIso } from "./time.ts";
import type { BrainOutput, Item, ListItem, Reminder, TurnInput, User } from "./types.ts";

// Mensajes que se cargan (los últimos de la conversación + "lo que te dijo hoy"). Menos contexto = cada respuesta cuesta menos.
const HISTORY_LIMIT = 24;
const MAX_NOTES = 40;
const MAX_ROUTINES = 30;
const MAX_PEOPLE = 40;
const MAX_PENDING_REMINDERS = 40;
const REMINDER_HORIZON_DAYS = 60;
const OBSERVATION_DAYS_IN_CONTEXT = 7;
const OBSERVATION_DAYS_TO_CONSOLIDATE = 14;
const TIMING_DAYS = 60;
const TIMING_LIMIT = 30;
const DEFAULT_SESSION_MINUTES = 45;
const DEFAULT_SESSION_EVERY = 15;
const DAY_MS = 86_400_000;

export interface Deps {
  store: Store;
  brain: Brain;
  now?: () => Date;
}

/** Guarda el costo de una llamada sin frenar ni romper el turno si la base falla. */
export function recordUsage(store: Store, userId: string, kind: UsageRecord["kind"], u: Usage): void {
  store.addUsage({ ...u, userId, kind, costUsd: costUsd(u) }).catch((err) => {
    console.warn(`uso no registrado: ${(err as Error).message}`);
  });
}

export async function findOrCreateUser(
  store: Store,
  phone: string,
  profileName = "",
): Promise<{ user: User; created: boolean }> {
  const existing = await store.getUserByPhone(phone);
  if (existing) return { user: existing, created: false };
  const user = await store.createUser(phone, {
    name: profileName,
    timezone: countryFromPhone(phone)?.timezone ?? config.defaultTimezone,
    morningTime: config.defaultMorningTime,
    eveningTime: config.defaultEveningTime,
  });
  return { user, created: true };
}

export async function getOrCreateUser(store: Store, phone: string, profileName = ""): Promise<User> {
  return (await findOrCreateUser(store, phone, profileName)).user;
}

/**
 * Un turno completo: arma contexto → pregunta al cerebro → aplica cambios → guarda historial.
 * Devuelve el texto a enviar por WhatsApp (el envío lo hace quien llama).
 */
/** Lo que Ancla le va a mandar a la persona: el texto y, si aplica, botones de respuesta rápida. */
export interface TurnResult {
  reply: string;
  quickReplies: string[];
}

export async function runTurn(
  deps: Deps,
  user: User,
  input: TurnInput,
  userText?: string,
  mode: Mode = chooseMode(input),
): Promise<TurnResult> {
  const now = deps.now?.() ?? new Date();
  const { store } = deps;

  const since = new Date(now.getTime() - OBSERVATION_DAYS_IN_CONTEXT * DAY_MS).toISOString();
  const timingSince = new Date(now.getTime() - TIMING_DAYS * DAY_MS).toISOString();
  const [items, history, doneToday, allReminders, observations, timed, lists] = await Promise.all([
    store.listActiveItems(user.id),
    store.recentMessages(user.id, HISTORY_LIMIT),
    store.countDoneSince(user.id, localMidnightIso(now, user.timezone)),
    store.listPendingReminders(user.id),
    store.listObservationsSince(user.id, since, 40),
    store.listTimedItemsSince(user.id, timingSince, TIMING_LIMIT),
    store.listListItems(user.id).catch(() => []),
  ]);

  // Si escribe, ya está presente: los segundos avisos pendientes sobran.
  let reminders = allReminders;
  if (input.type === "message") {
    const nudges = allReminders.filter((r) => r.nudge);
    if (nudges.length) await store.setReminderStatus(nudges.map((r) => r.id), "cancelled");
    reminders = allReminders.filter((r) => !r.nudge);
  }

  const kind = input.type === "message" ? "message" : "event";
  const out = await deps.brain.think({
    user, items, history, input, now, doneToday, reminders, observations, mode, timed, lists,
    onUsage: (u) => recordUsage(store, user.id, kind, u),
  });
  await applyOutput(store, user, items, reminders, out, now, input);
  await applyListChanges(store, user.id, lists, out.list_changes);

  if (input.type === "message") {
    await store.addMessage({ userId: user.id, role: "user", text: userText ?? input.text });
  }
  await store.addMessage({ userId: user.id, role: "assistant", text: out.reply });
  return { reply: out.reply, quickReplies: out.quick_replies };
}

const MAX_LIST_ITEMS = 100;

/** Agrega y quita elementos de sus listas. Un fallo aquí no debe romper la respuesta. */
async function applyListChanges(store: Store, userId: string, current: ListItem[], changes: BrainOutput["list_changes"]) {
  if (changes.length === 0) return;
  try {
    const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    for (const ch of changes) {
      const inList = current.filter((i) => i.list === ch.list);
      const toRemove = ch.clear ? inList : inList.filter((i) => ch.remove.some((r) => norm(r) === norm(i.text)));
      if (toRemove.length) await store.removeListItems(toRemove.map((i) => i.id));
      const left = inList.filter((i) => !toRemove.includes(i));
      const fresh: string[] = [];
      for (const t of ch.add) {
        if (!left.some((i) => norm(i.text) === norm(t)) && !fresh.some((f) => norm(f) === norm(t))) fresh.push(t);
      }
      const room = Math.max(0, MAX_LIST_ITEMS - left.length);
      if (fresh.length && room) await store.addListItems(userId, ch.list, fresh.slice(0, room));
    }
  } catch (err) {
    console.warn(`listas no actualizadas: ${(err as Error).message}`);
  }
}

export async function applyOutput(
  store: Store,
  user: User,
  items: Item[],
  reminders: Reminder[],
  out: BrainOutput,
  now: Date,
  input: TurnInput,
): Promise<void> {
  const nowIso = now.toISOString();
  const byRef = (ref: string): Item | undefined => {
    const m = /^t(\d+)$/.exec(ref.trim());
    return m ? items[Number(m[1]) - 1] : undefined;
  };

  // Pendientes nuevos
  const created = await store.addItems(
    out.new_items.map((n) => ({
      userId: user.id,
      kind: n.kind,
      title: n.title,
      firstStep: n.first_step,
      due: n.due || null,
      estimateMinutes: n.estimate_minutes || null,
    })),
  );

  // Su cálculo de minutos para pendientes que ya existían (para medir después cuánto le tomó de verdad)
  for (const e of out.estimate_updates) {
    const it = byRef(e.ref);
    if (it) await store.updateItem(it.id, { estimateMinutes: e.minutes });
  }

  // Cambios de estado (completado gana sobre empezado si vienen los dos)
  const completed = new Set(out.completed_item_refs.map(byRef).filter(Boolean).map((i) => i!.id));
  const dropped = new Set(out.dropped_item_refs.map(byRef).filter(Boolean).map((i) => i!.id));
  for (const ref of out.started_item_refs) {
    const it = byRef(ref);
    if (it && it.status === "open" && !completed.has(it.id) && !dropped.has(it.id)) {
      await store.updateItem(it.id, { status: "started", startedAt: nowIso });
    }
  }
  for (const id of completed) {
    const it = items.find((i) => i.id === id)!;
    await store.updateItem(id, { status: "done", doneAt: nowIso, startedAt: it.startedAt ?? nowIso });
  }
  for (const id of dropped) if (!completed.has(id)) await store.updateItem(id, { status: "dropped" });

  // Recordatorios: cancelar los que ya no hacen falta y crear los nuevos
  const cancelIds = out.cancel_reminder_refs
    .map((ref) => {
      const m = /^r(\d+)$/.exec(ref.trim());
      return m ? reminders[Number(m[1]) - 1]?.id : undefined;
    })
    .filter((id): id is string => Boolean(id));
  if (cancelIds.length) await store.setReminderStatus(cancelIds, "cancelled");

  const horizon = now.getTime() + REMINDER_HORIZON_DAYS * DAY_MS;
  let room = MAX_PENDING_REMINDERS - (reminders.length - cancelIds.length);
  const newReminders: Parameters<Store["addReminders"]>[0] = [];
  for (const r of out.reminders) {
    let iso = localToIso(r.when, user.timezone);
    if (!iso || room <= 0) continue;
    // "Todos los días a las 8", dicho a las 10: la primera vez es mañana.
    if (r.repeat && Date.parse(iso) <= now.getTime()) iso = nextOccurrence(r.repeat, iso, user.timezone, now);
    if (!iso) continue;
    const t = Date.parse(iso);
    if (t <= now.getTime() || t > horizon) continue; // pasado o demasiado lejano
    const same = (x: { remindAt: string; text: string }) => x.remindAt === iso && x.text === r.text;
    if (reminders.some(same) || newReminders.some(same)) continue;
    newReminders.push({ userId: user.id, remindAt: iso, text: r.text, quote: r.quote, saidAt: nowIso, repeat: r.repeat });
    room--;
  }
  if (newReminders.length) await store.addReminders(newReminders);

  // Lo que estaba haciendo y cómo estaba (se analiza de noche)
  if (input.type === "message" && (out.observation.activity || out.observation.note)) {
    await store.addObservation({ userId: user.id, at: nowIso, ...out.observation });
  }

  // Perfil de la persona
  const patch: Partial<User> = {};
  if (input.type === "message") patch.lastInboundAt = nowIso;

  const focusRef = out.focus_item_ref;
  if (focusRef.startsWith("new:")) {
    const it = created[Number(focusRef.slice(4))];
    if (it) patch.focusItemId = it.id;
  } else if (focusRef) {
    const it = byRef(focusRef);
    if (it) patch.focusItemId = it.id;
  }
  const finishedFocus = user.focusItemId && (completed.has(user.focusItemId) || dropped.has(user.focusItemId));
  if (finishedFocus && patch.focusItemId === undefined) patch.focusItemId = null;

  if (out.energy !== "no_change") patch.energy = out.energy;

  if (out.checkin_in_minutes > 0) {
    patch.checkinAt = new Date(now.getTime() + out.checkin_in_minutes * 60_000).toISOString();
  } else if (input.type === "event" && input.name === "checkin") {
    patch.checkinAt = null;
  }

  // Sesión "acompáñame"
  const session = user.companion ?? null;
  const c = out.companion;
  if (c.action === "start") {
    const minutes = Math.min(Math.max(c.minutes || DEFAULT_SESSION_MINUTES, 10), 240);
    const every = Math.min(Math.max(c.every_minutes || DEFAULT_SESSION_EVERY, 5), 60);
    const it = c.task_ref.startsWith("new:") ? created[Number(c.task_ref.slice(4))] : byRef(c.task_ref);
    // Empezar la sesión es empezar la tarea: así el estimador de tiempos mide desde aquí.
    if (it && it.status === "open" && !completed.has(it.id) && !out.started_item_refs.includes(c.task_ref)) {
      await store.updateItem(it.id, { status: "started", startedAt: nowIso });
    }
    const endsAt = now.getTime() + minutes * 60_000;
    patch.companion = {
      title: c.title || it?.title || "tu sesión",
      itemId: it?.id ?? null,
      startedAt: nowIso,
      endsAt: new Date(endsAt).toISOString(),
      everyMinutes: every,
    };
    patch.checkinAt = new Date(Math.min(now.getTime() + every * 60_000, endsAt)).toISOString();
  } else if (c.action === "stop" || (session?.itemId && completed.has(session.itemId))) {
    // Terminó antes (o terminó la tarea): se cierra sin más check-ins.
    if (session) {
      patch.companion = null;
      if (out.checkin_in_minutes === 0) patch.checkinAt = null;
    }
  } else if (session && input.type === "event" && input.name === "checkin" && out.checkin_in_minutes === 0) {
    // Durante la sesión, los check-ins siguen solos hasta el final (el cierre lo manda companion_end).
    const next = now.getTime() + session.everyMinutes * 60_000;
    if (next < Date.parse(session.endsAt) - 2 * 60_000) patch.checkinAt = new Date(next).toISOString();
  }

  // Corregir su memoria: lo que dijo que no es así (o pidió olvidar) se quita antes de agregar lo nuevo.
  const forget = new Set(out.forget_refs);
  const keep = <T,>(arr: T[], prefix: string) => arr.filter((_, i) => !forget.has(`${prefix}${i + 1}`));
  const baseNotes = keep(user.notes, "n");
  const baseRoutines = keep(user.routines, "u");
  const basePeople = keep(user.people, "p");

  if (out.new_notes.length || baseNotes.length !== user.notes.length) {
    const merged = [...baseNotes, ...out.new_notes.filter((n) => !baseNotes.includes(n))];
    patch.notes = merged.slice(-MAX_NOTES);
  }

  if (out.voice) patch.voice = out.voice;
  if (out.profile) patch.profile = out.profile;
  if (out.people.length || basePeople.length !== user.people.length) {
    const people = [...basePeople];
    for (const p of out.people) {
      const i = people.findIndex((x) => x.name.toLowerCase() === p.name.toLowerCase());
      if (i >= 0) people[i] = { name: people[i].name, relation: p.relation || people[i].relation, note: p.note || people[i].note };
      else people.push(p);
    }
    patch.people = people.slice(-MAX_PEOPLE);
  }
  if (out.new_routines.length || baseRoutines.length !== user.routines.length) {
    const merged = [...baseRoutines, ...out.new_routines.filter((r) => !baseRoutines.includes(r))];
    patch.routines = merged.slice(-MAX_ROUTINES);
  }

  const s = out.settings;
  if (s.name) patch.name = s.name;
  if (s.timezone && isValidTimeZone(s.timezone)) patch.timezone = s.timezone;
  if (isValidTime(s.morning_time)) patch.morningTime = s.morning_time;
  if (isValidTime(s.evening_time)) patch.eveningTime = s.evening_time;
  if (s.proactive !== "no_change") patch.proactive = s.proactive === "on";
  // "No me escribas hoy" / "hasta las 3": pausa hasta una hora local (máximo 14 días).
  if (s.pause_until === "off") patch.pausedUntil = null;
  else if (s.pause_until) {
    const iso = localToIso(s.pause_until, user.timezone);
    if (iso && Date.parse(iso) > now.getTime() && Date.parse(iso) - now.getTime() <= 14 * DAY_MS) patch.pausedUntil = iso;
  }
  // Horas de silencio de todos los días, "22:00-07:00".
  if (s.quiet_hours === "off") patch.quietHours = "";
  else if (/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(s.quiet_hours)) {
    const [a, b] = s.quiet_hours.split("-");
    if (isValidTime(a) && isValidTime(b) && a !== b) patch.quietHours = s.quiet_hours;
  }

  if (Object.keys(patch).length) await store.updateUser(user.id, patch);
}

/**
 * Memoria nocturna: convierte las observaciones de los últimos días en rutinas, perfil y voz.
 * Devuelve true si hubo algo que analizar.
 */
export async function consolidate(deps: Deps, user: User, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - OBSERVATION_DAYS_TO_CONSOLIDATE * DAY_MS).toISOString();
  const observations = await deps.store.listObservationsSince(user.id, since, 150);
  if (observations.length < 3) return false; // todavía no hay material para sacar patrones
  // Si hoy no hubo nada nuevo (no usó Ancla), no se vuelve a analizar lo mismo: cuesta y no aprende nada.
  const dayAgo = new Date(now.getTime() - DAY_MS).toISOString();
  if (!observations.some((o) => o.at >= dayAgo)) return false;

  const out = await deps.brain.consolidate({ user, observations, now, onUsage: (u) => recordUsage(deps.store, user.id, "memory", u) });
  const patch: Partial<User> = {};
  if (out.routines.length) patch.routines = out.routines.slice(0, MAX_ROUTINES);
  if (out.profile) patch.profile = out.profile;
  if (out.voice) patch.voice = out.voice;
  if (Object.keys(patch).length) await deps.store.updateUser(user.id, patch);
  return true;
}
