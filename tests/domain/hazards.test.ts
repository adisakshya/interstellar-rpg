import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  apply,
  asId,
  createHandlers,
  SCHEMA_VERSION,
  type Command,
  type DecisionDef,
  type GameState,
  type HazardDef,
  type RateTable,
  type TimeTables,
} from "../../src/domain";
import { LOCATIONS } from "../../src/content";

// WAVE-001: a consequence lands at the decision's deadline, not at the choice.
const cooper = asId("char", "char.cooper");
const doyle = asId("char", "char.doyle");
const dWave = asId("decision", "decision.wave");
const H = 3600;
const RATES: RateTable = { [LOCATIONS.millerSurface]: 1 / 61362, [LOCATIONS.endurance]: 1 };
const WAVE: DecisionDef = {
  id: dWave,
  owner: cooper,
  triggerT: 1000,
  deadlineT: 5000,
  checkpoint: false,
  options: { leave: [], stay: [] },
};
const HAZARD: HazardDef = {
  id: "hazard.wave",
  atDeadlineOf: dWave,
  whenOption: "stay",
  effects: [{ kind: "SetAvailability", characterId: doyle, reason: "DEAD", cause: "wave" }],
};
const tables = (): TimeTables => ({
  rates: RATES,
  decisions: { [dWave]: WAVE },
  hazards: [HAZARD],
  activities: { work: { atomic: false } },
});
const start = (): GameState => ({
  schemaVersion: SCHEMA_VERSION,
  contentVersion: "t",
  T: 0,
  seq: 0,
  controlled: cooper,
  characters: {
    [cooper]: { id: cooper, tau: 0, location: LOCATIONS.millerSurface, unavailable: null },
    [doyle]: { id: doyle, tau: 0, location: LOCATIONS.millerSurface, unavailable: null },
  },
  resources: {},
  decisions: {},
  knowledge: {},
  playerSeen: [],
  messages: [],
  activities: {},
  processedCommandIds: [],
  rng: { seed: 1, state: 1 },
});
const h = createHandlers(tables());
const resolve = (id: string, option: string): Command => ({
  kind: "ResolveDecision",
  commandId: id,
  decisionId: dWave,
  optionId: option,
});
const work = (id: string, dTau: number): Command => ({
  kind: "AdvanceTime",
  commandId: id,
  actorId: cooper,
  activityId: "work",
  dTau,
});
const doyleState = (s: GameState) => s.characters[doyle]!;

describe("hazards land at the deadline (WAVE-001)", () => {
  it("an early choice kills nobody until the deadline arrives", () => {
    // Resolve early: the warning has not even triggered yet (a hard decision may be resolved early).
    const early = apply(start(), resolve("r1", "stay"), h);
    expect(early.result.kind).toBe("Ok");
    expect(doyleState(early.state).unavailable).toBeNull();
    // Time passes, but stops short of the deadline (T = 5000 is 5000 / 61362 s of Cooper's time away).
    const before = apply(early.state, work("w1", 0.05), h);
    expect(before.state.T).toBeLessThan(5000);
    expect(doyleState(before.state).unavailable).toBeNull();
    // Crossing the deadline: Doyle dies exactly then.
    const across = apply(before.state, work("w2", 0.05), h);
    expect(doyleState(across.state)).toMatchObject({ unavailable: "DEAD", cause: "wave" });
    // His clock stops at the moment of the wave: the deadline, T = 5000, at Miller's rate.
    expect(doyleState(across.state).tau).toBeCloseTo(5000 / 61362, 9);
  });

  it("applies at once when the decision is held at its deadline and then resolved", () => {
    const held = apply(start(), work("w", 1), h); // runs into the deadline: Interrupted, T held at 5000
    expect(held.result.kind).toBe("Interrupted");
    expect(held.state.T).toBe(5000);
    const out = apply(held.state, resolve("r", "stay"), h);
    expect(doyleState(out.state)).toMatchObject({ unavailable: "DEAD", cause: "wave" });
  });

  it("applies exactly once, however many later advances cross the deadline's time", () => {
    const early = apply(start(), resolve("r1", "stay"), h);
    const a = apply(early.state, work("w1", 1), h);
    const dead = doyleState(a.state);
    const b = apply(a.state, work("w2", 1), h);
    expect(doyleState(b.state)).toEqual(dead);
    const events = (b.result.kind === "Ok" ? b.result.events : []).filter((e) => e.kind === "AvailabilityChanged");
    expect(events).toHaveLength(0);
  });

  it("does nothing for the other option", () => {
    const leave = apply(start(), resolve("r1", "leave"), h);
    const a = apply(leave.state, work("w1", 1), h);
    expect(doyleState(a.state).unavailable).toBeNull();
  });

  it("lands inside a choice's own time cost when that spans the deadline", () => {
    const big: DecisionDef = {
      ...WAVE,
      options: { leave: [], stay: [{ kind: "SpendTime", characterId: cooper, dTau: 1 * H }] },
    };
    const hh = createHandlers({ ...tables(), decisions: { [dWave]: big } });
    const out = apply(start(), resolve("r1", "stay"), hh);
    expect(out.result.kind).toBe("Ok");
    expect(doyleState(out.state)).toMatchObject({ unavailable: "DEAD", cause: "wave" });
    // The death is dated at the deadline, not at the end of the spend.
    expect(doyleState(out.state).tau).toBeCloseTo(5000 / 61362, 9);
    expect(out.state.T).toBeGreaterThan(5000);
  });
});

// Follow-up to WAVE-001 (issue #73): what a hazard changes must reach checkpoints and resource use.
describe("hazards and what follows them (issue #73)", () => {
  const dEarly = asId("decision", "decision.early");
  const dCheck = asId("decision", "decision.check");
  const E = LOCATIONS.endurance;
  const EARLY: DecisionDef = {
    id: dEarly,
    owner: cooper,
    triggerT: 1,
    deadlineT: 5,
    checkpoint: false,
    options: { leave: [], stay: [] },
  };
  const hazard: HazardDef = {
    id: "hazard.early",
    atDeadlineOf: dEarly,
    whenOption: "stay",
    effects: [{ kind: "SetAvailability", characterId: doyle, reason: "DEAD", cause: "wave" }],
  };
  const world = (over: Partial<TimeTables> = {}): TimeTables => ({
    rates: { [E]: 1, [LOCATIONS.millerSurface]: 1 },
    decisions: { [dEarly]: EARLY },
    hazards: [hazard],
    activities: { work: { atomic: false } },
    ...over,
  });
  const onEndurance = (resources: GameState["resources"] = {}): GameState => {
    const base = start();
    return {
      ...base,
      resources,
      characters: {
        [cooper]: { ...base.characters[cooper]!, location: E },
        [doyle]: { ...base.characters[doyle]!, location: E },
      },
    };
  };
  const stay = (): Command => ({ kind: "ResolveDecision", commandId: "stay", decisionId: dEarly, optionId: "stay" });
  const food = { id: "food", owner: { character: doyle }, rate: 1 } as const;

  it("a checkpoint taken at the hazard's own moment already holds its effects", () => {
    const check: DecisionDef = { ...EARLY, id: dCheck, triggerT: 5, deadlineT: null, checkpoint: true };
    const hh = createHandlers(world({ decisions: { [dEarly]: EARLY, [dCheck]: check } }));
    const chosen = apply(onEndurance(), stay(), hh);
    const out = apply(chosen.state, work("w", 10), hh);
    expect(out.result.kind).toBe("Ok");
    const cp = out.result.kind === "Ok" ? out.result.checkpoints[0] : undefined;
    expect(cp?.decisionId).toBe(dCheck);
    expect(cp?.state.T).toBe(5);
    expect(cp?.state.characters[doyle]).toMatchObject({ unavailable: "DEAD", cause: "wave" });
    // Restoring it and playing on keeps him dead and applies nothing twice.
    const again = apply(cp!.state, work("w2", 1), hh);
    expect(again.state.characters[doyle]).toMatchObject({ unavailable: "DEAD", cause: "wave" });
    const events = again.result.kind === "Ok" ? again.result.events : [];
    expect(events.filter((e) => e.kind === "AvailabilityChanged")).toHaveLength(0);
  });

  it("a resource stops being used from the moment its owner dies", () => {
    // 100 units at 1 per second; Doyle dies at T=5; advancing to T=10 leaves 95, not 90.
    const hh = createHandlers(world({ resources: { food } }));
    const chosen = apply(onEndurance({ food: { amount: 100 } }), stay(), hh);
    const out = apply(chosen.state, work("w", 10), hh);
    expect(out.state.T).toBe(10);
    expect(out.state.resources.food!.amount).toBeCloseTo(95, 9);
    expect(doyleState(out.state).unavailable).toBe("DEAD");
  });

  it("a resource that would have run out before the hazard's effect is rescheduled, not cut short", () => {
    // Would run dry at T=8 if used all the way; Doyle dies at T=5 with 3 units left, so it never runs dry.
    const hh = createHandlers(world({ resources: { food } }));
    const chosen = apply(onEndurance({ food: { amount: 8 } }), stay(), hh);
    const out = apply(chosen.state, work("w", 10), hh);
    expect(out.state.resources.food!.amount).toBeCloseTo(3, 9);
    const events = out.result.kind === "Ok" ? out.result.events : [];
    expect(events.filter((e) => e.kind === "ResourceDepleted")).toHaveLength(0);
  });

  it("a resource that keeps being used after the hazard still runs out on time", () => {
    // Doyle's hibernating rate (0.5) applies after the hazard: 10 units, 5 used by T=5, 5 left at 0.5 per second: dry at T=15.
    const half = { ...food, rateWhen: { DEAD: 0.5 } };
    const hh = createHandlers(world({ resources: { food: half } }));
    const chosen = apply(onEndurance({ food: { amount: 10 } }), stay(), hh);
    const out = apply(chosen.state, work("w", 20), hh);
    const depleted = (out.result.kind === "Ok" ? out.result.events : []).filter((e) => e.kind === "ResourceDepleted");
    expect(depleted).toHaveLength(1);
    expect(depleted[0]!.T).toBeCloseTo(15, 9);
    expect(out.state.resources.food!.amount).toBe(0);
  });

  it("splitting an advance at the hazard gives the same state as one advance", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1000, noNaN: true }),
        fc.double({ min: 0.1, max: 3, noNaN: true }),
        fc.double({ min: 0.5, max: 50, noNaN: true }),
        (amount, rate, extra) => {
          const hh = createHandlers(world({ resources: { food: { ...food, rate } } }));
          const chosen = apply(onEndurance({ food: { amount } }), stay(), hh).state;
          const whole = apply(chosen, work("a", 5 + extra), hh).state;
          const first = apply(chosen, work("b1", 5), hh).state;
          const split = apply(first, work("b2", extra), hh).state;
          expect(split.T).toBeCloseTo(whole.T, 9);
          expect(split.resources.food!.amount).toBeCloseTo(whole.resources.food!.amount, 6);
          expect(split.characters[doyle]).toEqual(whole.characters[doyle]);
        },
      ),
    );
  });
});
