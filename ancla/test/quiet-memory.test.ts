import { test } from "node:test";
import assert from "node:assert/strict";
import { handleInbound, runTick, type AppDeps } from "../src/app.ts";
import { buildContext, normalizeOutput, type Brain, type BrainContext } from "../src/brain.ts";
import { getOrCreateUser } from "../src/handler.ts";
import { dueEvent, isSilenced } from "../src/scheduler.ts";
import { MemoryStore } from "../src/store/memory.ts";
import type { BrainOutput, User } from "../src/types.ts";
import { ConsoleSender, type InboundMessage } from "../src/whatsapp.ts";

class ScriptBrain implements Brain {
  calls: BrainContext[] = [];
  next: Partial<BrainOutput> = {};
  async consolidate() {
    return { routines: [], profile: "", voice: "" };
  }
  async think(ctx: BrainContext) {
    this.calls.push(ctx);
    const out = normalizeOutput({ reply: "ok", ...this.next });
    this.next = {};
    return out;
  }
}

const settings = (p: Partial<BrainOutput["settings"]>) => ({
  settings: { name: "", timezone: "", morning_time: "", evening_time: "", proactive: "no_change" as const, pause_until: "", quiet_hours: "", ...p },
});
const msg = (id: string, text: string): InboundMessage => ({ id, from: "521555", profileName: "", type: "text", text });

async function setup(now = new Date("2026-12-07T16:00:00Z")) {
  // 10:00 en Ciudad de México
  const store = new MemoryStore();
  const brain = new ScriptBrain();
  const sender = new ConsoleSender();
  const deps: AppDeps = { store, brain, sender, now: () => now };
  const user = await getOrCreateUser(store, "521555");
  const fresh = async () => (await store.getUserByPhone("521555"))!;
  return { store, brain, sender, deps, user, fresh };
}

test("'no me escribas hoy': pausa hasta mañana, salen solo los recordatorios que pidió", async () => {
  const { store, brain, deps, user, fresh } = await setup();
  brain.next = settings({ pause_until: "2026-12-08T08:30" });
  await handleInbound(deps, msg("q1", "no me escribas hoy porfa"));
  let u = await fresh();
  assert.equal(u.pausedUntil, "2026-12-08T14:30:00.000Z");
  assert.match(buildContext({ ...brain.calls[0], user: u }), /PAUSA: pidió que no le escribas por tu cuenta hasta 2026-12-08 a las 08:30/);

  // El cierre del día y un check-in no salen; un recordatorio que ella pidió sí, pero su segundo aviso no
  const evening = new Date("2026-12-08T03:05:00Z"); // 21:05
  await store.updateUser(user.id, { checkinAt: "2026-12-07T20:00:00Z" });
  u = await fresh();
  assert.equal(dueEvent(u, evening), null);
  const [r] = await store.addReminders([{ userId: user.id, remindAt: "2026-12-08T03:00:00Z", text: "pastilla", quote: "", saidAt: "", repeat: "", nudge: false }]);
  const [n] = await store.addReminders([{ userId: user.id, remindAt: "2026-12-08T03:00:00Z", text: "pastilla", quote: "", saidAt: "", repeat: "", nudge: true }]);
  assert.equal(dueEvent(u, evening, [r, n]), "reminder");
  assert.equal(dueEvent(u, evening, [n]), null, "el segundo aviso espera");

  // Al día siguiente, terminada la pausa, el buenos días sale normal
  assert.equal(dueEvent(u, new Date("2026-12-08T14:35:00Z")), "checkin");

  // "ya puedes escribirme" la quita
  brain.next = settings({ pause_until: "off" });
  await handleInbound(deps, msg("q2", "ya puedes escribirme"));
  assert.equal((await fresh()).pausedUntil, null);
});

test("pausas raras se ignoran: en el pasado o de más de 14 días", async () => {
  const { brain, deps, fresh } = await setup();
  brain.next = settings({ pause_until: "2026-12-01T08:00" });
  await handleInbound(deps, msg("q3", "x"));
  brain.next = settings({ pause_until: "2027-03-01T08:00" });
  await handleInbound(deps, msg("q4", "y"));
  assert.equal((await fresh()).pausedUntil, null);
});

test("horas de silencio de todos los días, también cruzando la medianoche", async () => {
  const { brain, deps, fresh } = await setup();
  brain.next = settings({ quiet_hours: "22:00-07:30" });
  await handleInbound(deps, msg("q5", "no me escribas después de las 10 ni antes de las 7:30"));
  const u: User = await fresh();
  assert.equal(u.quietHours, "22:00-07:30");
  assert.equal(isSilenced(u, new Date("2026-12-08T04:30:00Z")), true, "22:30");
  assert.equal(isSilenced(u, new Date("2026-12-08T13:00:00Z")), true, "07:00");
  assert.equal(isSilenced(u, new Date("2026-12-08T13:40:00Z")), false, "07:40");
  assert.equal(isSilenced(u, new Date("2026-12-08T20:00:00Z")), false, "14:00");

  brain.next = settings({ quiet_hours: "a las 10" });
  await handleInbound(deps, msg("q6", "z"));
  assert.equal((await fresh()).quietHours, "22:00-07:30", "un formato inválido no cambia nada");
  brain.next = settings({ quiet_hours: "off" });
  await handleInbound(deps, msg("q7", "ya no hace falta el silencio"));
  assert.equal((await fresh()).quietHours, "");
});

test("en horas de silencio el reloj no manda nada por su cuenta", async () => {
  const { store, brain, deps, user } = await setup(new Date("2026-12-08T14:40:00Z")); // 08:40, hora del buenos días
  await store.updateUser(user.id, { quietHours: "07:00-09:00", lastInboundAt: "2026-12-08T03:00:00Z" });
  assert.equal(await runTick(deps), 0);
  assert.equal(brain.calls.length, 0);
});

test("corregir la memoria: 'no tengo hermanos' quita la nota equivocada y guarda la correcta", async () => {
  const { store, brain, deps, user, fresh } = await setup();
  await store.updateUser(user.id, {
    notes: ["Trabaja en Mbtek", "Tiene un hermano", "Le gusta el café"],
    routines: ["Se despierta a las 6"],
    people: [{ name: "Andy", relation: "entrevistador", note: "" }, { name: "Luis", relation: "hermano", note: "" }],
  });
  await handleInbound(deps, msg("m0", "hola"));
  const ctx = buildContext(brain.calls[0]);
  assert.match(ctx, /n2 Tiene un hermano/);
  assert.match(ctx, /u1 Se despierta a las 6/);
  assert.match(ctx, /p2 Luis \(hermano\)/);

  brain.next = { forget_refs: ["n1", "n2", "P2", "x9"], new_notes: ["Ya no trabaja en Mbtek"] };
  await handleInbound(deps, msg("m1", "no tengo hermanos, y ya no trabajo con mbtek"));
  const u = await fresh();
  assert.deepEqual(u.notes, ["Le gusta el café", "Ya no trabaja en Mbtek"]);
  assert.deepEqual(u.people.map((p) => p.name), ["Andy"]);
  assert.deepEqual(u.routines, ["Se despierta a las 6"], "lo que no se nombró no se toca");
});
