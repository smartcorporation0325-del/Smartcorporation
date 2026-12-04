import { test } from "node:test";
import assert from "node:assert/strict";
import { handleInbound, NUDGE_AFTER_MINUTES, runTick, type AppDeps } from "../src/app.ts";
import { buildMessages, normalizeOutput, type Brain, type BrainContext } from "../src/brain.ts";
import { getOrCreateUser } from "../src/handler.ts";
import { describeRepeat, nextOccurrence, normalizeRepeat } from "../src/recurrence.ts";
import { MemoryStore } from "../src/store/memory.ts";
import type { BrainOutput } from "../src/types.ts";
import { ConsoleSender, type InboundMessage } from "../src/whatsapp.ts";

const MX = "America/Mexico_City"; // UTC-6, sin horario de verano

test("normalizeRepeat acepta solo reglas válidas y las ordena", () => {
  assert.equal(normalizeRepeat("Daily"), "daily");
  assert.equal(normalizeRepeat("weekly:4, 1,4"), "weekly:1,4");
  assert.equal(normalizeRepeat("monthly:31"), "monthly:31");
  for (const bad of ["", "weekly:", "weekly:7", "monthly:0", "monthly:32", "cada rato", 5, null]) assert.equal(normalizeRepeat(bad), "");
  assert.equal(describeRepeat("weekly:2,4"), "los martes, jueves");
});

test("nextOccurrence: misma hora local, el siguiente día que toca", () => {
  // Miércoles 25 nov 2026, 08:00 en Ciudad de México = 14:00 UTC
  const at = "2026-11-25T14:00:00.000Z";
  const after = new Date(at);
  assert.equal(nextOccurrence("daily", at, MX, after), "2026-11-26T14:00:00.000Z");
  assert.equal(nextOccurrence("weekly:1", at, MX, after), "2026-11-30T14:00:00.000Z", "el lunes siguiente");
  // Viernes 27 → lunes 30 (se salta el fin de semana)
  assert.equal(nextOccurrence("weekdays", "2026-11-27T14:00:00.000Z", MX, new Date("2026-11-27T14:00:00Z")), "2026-11-30T14:00:00.000Z");
  // Día 31 en un mes de 30 días: el último día
  assert.equal(nextOccurrence("monthly:31", "2026-10-31T14:00:00.000Z", MX, new Date("2026-10-31T14:00:00Z")), "2026-11-30T14:00:00.000Z");
  // Si el servidor estuvo caído varios días, no se ponen al día los avisos viejos
  assert.equal(nextOccurrence("daily", at, MX, new Date("2026-11-29T20:00:00Z")), "2026-11-30T14:00:00.000Z");
  assert.equal(nextOccurrence("", at, MX, after), null);
});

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

const msg = (id: string, text: string): InboundMessage => ({ id, from: "521555", profileName: "", type: "text", text });

async function setup() {
  let now = new Date("2026-11-25T16:00:00Z"); // 10:00 en Ciudad de México
  const store = new MemoryStore();
  const brain = new ScriptBrain();
  const sender = new ConsoleSender();
  const deps: AppDeps = { store, brain, sender, now: () => now };
  const user = await getOrCreateUser(store, "521555");
  await store.updateUser(user.id, { lastMorningDate: "2026-12-31", lastEveningDate: "2026-12-31" }); // sin buenos días ni cierre
  const at = (iso: string) => (now = new Date(iso));
  return { store, brain, sender, deps, user, at };
}

test("pastilla todos los días a las 8: empieza mañana, suena, pasa al día siguiente y hay un segundo aviso si no contesta", async () => {
  const { store, brain, sender, deps, user, at } = await setup();
  brain.next = { reminders: [{ when: "2026-11-25T08:00", text: "tomar la pastilla", quote: "recuérdame la pastilla todos los días a las 8", repeat: "daily" }] };
  await handleInbound(deps, msg("p1", "recuérdame la pastilla todos los días a las 8"));
  let [r] = await store.listPendingReminders(user.id);
  assert.equal(r.remindAt, "2026-11-26T14:00:00.000Z", "a las 10 ya pasaron las 8: empieza mañana");
  assert.equal(r.repeat, "daily");

  // Mañana a las 8:05 suena
  at("2026-11-26T14:05:00Z");
  await store.updateUser(user.id, { lastInboundAt: "2026-11-26T03:00:00Z" });
  await runTick(deps);
  const ev = brain.calls.at(-1)!.input;
  assert.ok(ev.type === "event" && ev.name === "reminder");
  let pending = await store.listPendingReminders(user.id);
  assert.deepEqual(
    pending.map((p) => [p.remindAt, !!p.nudge]),
    [["2026-11-26T14:50:00.000Z", true], ["2026-11-27T14:00:00.000Z", false]],
    "segundo aviso a los 45 min y la pastilla de mañana",
  );

  // No contestó: a los 45 min llega el segundo aviso, que no genera otro
  at(new Date(Date.parse("2026-11-26T14:05:00Z") + NUDGE_AFTER_MINUTES * 60_000).toISOString());
  await runTick(deps);
  assert.match(JSON.stringify(buildMessages(brain.calls.at(-1)!)), /SEGUNDO AVISO/);
  pending = await store.listPendingReminders(user.id);
  assert.deepEqual(pending.map((p) => p.remindAt), ["2026-11-27T14:00:00.000Z"]);
  assert.equal(sender.sent.length, 3);

  // Al otro día contesta enseguida: el segundo aviso se cancela solo
  at("2026-11-27T14:05:00Z");
  await store.updateUser(user.id, { lastInboundAt: "2026-11-27T03:00:00Z" }); // dentro de las 24 h de WhatsApp
  await runTick(deps);
  at("2026-11-27T14:10:00Z");
  await handleInbound(deps, msg("p2", "ya me la tomé"));
  [r] = await store.listPendingReminders(user.id);
  assert.equal((await store.listPendingReminders(user.id)).length, 1);
  assert.equal(r.remindAt, "2026-11-28T14:00:00.000Z");
  assert.ok(!brain.calls.at(-1)!.reminders.some((x) => x.nudge), "el modelo ya no ve el segundo aviso");
});

test("los recordatorios de una vez siguen igual: suenan y se marcan enviados, sin segundo aviso", async () => {
  const { store, brain, deps, user, at } = await setup();
  brain.next = { reminders: [{ when: "2026-11-25T11:00", text: "llamar a mamá", quote: "a las 11 llamo a mi mamá", repeat: "" }] };
  await handleInbound(deps, msg("o1", "a las 11 llamo a mi mamá"));
  at("2026-11-25T17:05:00Z");
  await runTick(deps);
  assert.equal((await store.listPendingReminders(user.id)).length, 0);
});

test("'ya no me recuerdes la pastilla' cancela la repetición", async () => {
  const { store, brain, deps, user } = await setup();
  brain.next = { reminders: [{ when: "2026-11-26T08:00", text: "pastilla", quote: "", repeat: "daily" }] };
  await handleInbound(deps, msg("c1", "pastilla todos los días a las 8"));
  brain.next = { cancel_reminder_refs: ["r1"] };
  await handleInbound(deps, msg("c2", "ya no me recuerdes la pastilla"));
  assert.equal((await store.listPendingReminders(user.id)).length, 0);
});
