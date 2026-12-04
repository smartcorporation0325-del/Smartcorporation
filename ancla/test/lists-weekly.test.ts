import { test } from "node:test";
import assert from "node:assert/strict";
import { handleInbound, runTick, type AppDeps } from "../src/app.ts";
import { buildContext, buildMessages, listName, normalizeOutput, type Brain, type BrainContext } from "../src/brain.ts";
import { getOrCreateUser } from "../src/handler.ts";
import { dueEvent } from "../src/scheduler.ts";
import { MemoryStore } from "../src/store/memory.ts";
import type { BrainOutput } from "../src/types.ts";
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

const msg = (id: string, text: string): InboundMessage => ({ id, from: "521555", profileName: "", type: "text", text });
const change = (list: string, add: string[] = [], remove: string[] = [], clear = false) => ({ list, add, remove, clear });

async function setup(now = new Date("2026-12-04T16:00:00Z")) {
  const store = new MemoryStore();
  const brain = new ScriptBrain();
  const sender = new ConsoleSender();
  const deps: AppDeps = { store, brain, sender, now: () => now };
  const user = await getOrCreateUser(store, "521555");
  return { store, brain, sender, deps, user };
}

test("listName limpia el nombre de la lista", () => {
  assert.equal(listName("  La lista del Súper "), "súper");
  assert.equal(listName("lista de regalos"), "regalos");
  assert.equal(listName("Viaje a Mérida"), "viaje a mérida");
});

test("listas: agregar sin duplicados, ver en el contexto, quitar lo comprado y vaciar", async () => {
  const { store, brain, deps, user } = await setup();
  brain.next = { list_changes: [change("La lista del súper", ["leche", "pan", "Leche"])] };
  await handleInbound(deps, msg("l1", "agrega leche y pan a la del súper"));
  brain.next = { list_changes: [change("súper", ["huevos", "pan"]), change("viaje", ["cargador"])] };
  await handleInbound(deps, msg("l2", "y huevos. para el viaje el cargador"));

  let items = await store.listListItems(user.id);
  assert.deepEqual(items.filter((i) => i.list === "súper").map((i) => i.text), ["leche", "pan", "huevos"]);

  brain.next = { list_changes: [change("súper", [], ["Leché"])] }; // quita sin importar mayúsculas ni tildes
  await handleInbound(deps, msg("l3", "ya compré la leche"));
  assert.match(buildContext(brain.calls.at(-1)!), /Sus listas:\n- súper \(3\): leche; pan; huevos\n- viaje \(1\): cargador/);
  items = await store.listListItems(user.id);
  assert.deepEqual(items.filter((i) => i.list === "súper").map((i) => i.text), ["pan", "huevos"]);

  brain.next = { list_changes: [change("súper", [], [], true)] };
  await handleInbound(deps, msg("l4", "ya hice todo el súper"));
  assert.deepEqual((await store.listListItems(user.id)).map((i) => i.list), ["viaje"]);

  await handleInbound(deps, msg("l5", "/olvidar todo"));
  assert.equal((await store.listListItems(user.id)).length, 0, "/olvidar todo también borra las listas");
});

test("normalizeOutput: list_changes raros se descartan", () => {
  const o = normalizeOutput({ reply: "x", list_changes: [{ list: "", add: ["a"] }, { list: "Súper", add: ["  pan ", 3], remove: "x", clear: "sí" }, "basura"] });
  assert.deepEqual(o.list_changes, [{ list: "súper", add: ["pan"], remove: [], clear: false }]);
});

test("resumen semanal: el domingo a las 17:00 de su hora, una sola vez, con los datos de la semana", async () => {
  // Domingo 6 de diciembre de 2026, 17:05 en Ciudad de México = 23:05 UTC
  const sunday = new Date("2026-12-06T23:05:00Z");
  const { store, brain, sender, deps, user } = await setup(sunday);
  await store.updateUser(user.id, { lastInboundAt: "2026-12-06T20:00:00Z", lastMorningDate: "2026-12-06", lastEveningDate: "2026-12-06" });
  const [a, b] = await store.addItems(
    ["Pagar luz", "Informe"].map((title) => ({ userId: user.id, kind: "task" as const, title, firstStep: "", due: null, estimateMinutes: 10 })),
  );
  await store.updateItem(a.id, { status: "done", startedAt: "2026-12-03T15:00:00Z", doneAt: "2026-12-03T15:25:00Z" });
  await store.addItems([{ userId: user.id, kind: "task", title: "Llamar al banco", firstStep: "", due: null, estimateMinutes: null }]);
  void b;

  assert.equal(dueEvent((await store.getUserByPhone("521555"))!, new Date("2026-12-05T23:05:00Z")), null, "el sábado no");
  await runTick(deps);
  const ev = brain.calls.at(-1)!.input;
  assert.ok(ev.type === "event" && ev.name === "weekly");
  if (ev.type === "event" && ev.name === "weekly") {
    assert.equal(ev.week.doneCount, 1);
    assert.equal(ev.week.stillOpen, 2);
    assert.deepEqual(ev.week.timing, [{ title: "Pagar luz", estimate: 10, actual: 25 }]);
  }
  assert.match(JSON.stringify(buildMessages(brain.calls.at(-1)!)), /Terminó 1 cosas en los últimos 7 días: \\"Pagar luz\\"/);
  assert.equal(sender.sent.length, 1);

  // La siguiente revisión del mismo domingo no lo repite
  assert.equal(await runTick(deps), 0);
  assert.equal((await store.getUserByPhone("521555"))!.lastWeeklyDate, "2026-12-06");
});

test("sin la columna en la base (lastWeeklyDate undefined) no se manda, para no repetirlo en cada revisión", async () => {
  const { store, user } = await setup();
  const u = { ...(await store.getUserByPhone("521555"))!, lastWeeklyDate: undefined, lastMorningDate: "2026-12-06", lastEveningDate: "2026-12-06" };
  assert.equal(dueEvent(u, new Date("2026-12-06T23:05:00Z")), null);
  void user;
});
