import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { ClaudeBrain, extractJson, listOpsToChanges, normalizeOutput } from "../src/brain.ts";

// El "formulario" de salida no puede crecer sin límite: si la API lo rechaza por tamaño, Ancla sigue sin él.

test("list_ops y estimate_ops (texto simple) se convierten a cambios", () => {
  assert.deepEqual(listOpsToChanges(["agregar|La lista del súper|leche", "agregar|súper|pan", "quitar|súper|café", "vaciar|viaje", "cualquier|cosa|x", "agregar||sin lista"]), [
    { list: "súper", add: ["leche", "pan"], remove: ["café"], clear: false },
    { list: "viaje", add: [], remove: [], clear: true },
  ]);
  const o = normalizeOutput({ reply: "x", list_ops: ["agregar|súper|huevos"], estimate_ops: ["t2=15", "T1 = 30", "basura"] });
  assert.deepEqual(o.list_changes, [{ list: "súper", add: ["huevos"], remove: [], clear: false }]);
  assert.deepEqual(o.estimate_updates, [{ ref: "t2", minutes: 15 }, { ref: "t1", minutes: 30 }]);
});

test("extractJson saca el objeto aunque venga con ```json o texto alrededor", () => {
  assert.equal(extractJson('```json\n{"reply":"hola"}\n```'), '{"reply":"hola"}');
  assert.equal(extractJson('Aquí va: {"a":{"b":1}} listo'), '{"a":{"b":1}}');
});

test("si la API dice que la gramática es muy grande, reintenta sin formato estricto y responde igual", async () => {
  const bodies: any[] = [];
  const client = new Anthropic({
    apiKey: "test",
    maxRetries: 0,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (body.output_config?.format) {
        return new Response(
          JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "The compiled grammar is too large, which would cause performance issues." } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_details: null,
          content: [{ type: "text", text: '```json\n{"reply":"¡Aquí estoy!","list_ops":["agregar|súper|leche"]}\n```' }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  const logs: string[] = [];
  const brain = new ClaudeBrain(client, (m) => logs.push(m));
  const ctx = {
    user: {
      id: "u", phone: "584120000000", name: "", timezone: "America/Caracas", morningTime: "08:30", eveningTime: "21:00",
      proactive: true, energy: "unknown" as const, focusItemId: null, notes: [], voice: "", routines: [], profile: "",
      people: [], lastInboundAt: null, lastMorningDate: null, lastEveningDate: null, checkinAt: null, createdAt: "",
    },
    items: [], history: [], reminders: [], observations: [], doneToday: 0,
    now: new Date("2026-12-04T22:00:00Z"), input: { type: "message" as const, text: "agrega leche" },
  };

  const out = await brain.think(ctx);
  assert.equal(out.reply, "¡Aquí estoy!");
  assert.deepEqual(out.list_changes, [{ list: "súper", add: ["leche"], remove: [], clear: false }]);
  assert.equal(bodies.length, 2);
  assert.ok(JSON.stringify(bodies[1].system).includes("Responde SOLO con un objeto JSON"), "el esquema va como instrucción");
  assert.ok(logs.some((l) => l.includes("demasiado grande")));

  // Desde ahí ya no intenta el formato estricto (no gasta una llamada fallida por mensaje)
  await brain.think(ctx);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2].output_config.format, undefined);
});

test("contexto más liviano: solo los últimos 12 mensajes y los muy largos recortados", async () => {
  const { buildMessages } = await import("../src/brain.ts");
  const history = Array.from({ length: 30 }, (_, i) => ({
    userId: "u", role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: i === 29 ? "x".repeat(2000) : `m${i}`, createdAt: "",
  }));
  const msgs = buildMessages({
    user: {
      id: "u", phone: "584120000000", name: "", timezone: "America/Caracas", morningTime: "08:30", eveningTime: "21:00",
      proactive: true, energy: "unknown", focusItemId: null, notes: [], voice: "", routines: [], profile: "",
      people: [], lastInboundAt: null, lastMorningDate: null, lastEveningDate: null, checkinAt: null, createdAt: "",
    },
    items: [], history, reminders: [], observations: [], doneToday: 0,
    now: new Date("2026-12-10T14:00:00Z"), input: { type: "message", text: "hola" },
  });
  const text = JSON.stringify(msgs);
  assert.ok(!text.includes('"m17"'), "lo más viejo no se manda");
  assert.ok(text.includes('"m18"'));
  assert.ok(!text.includes("x".repeat(800)), "un mensaje enorme se recorta");
});
