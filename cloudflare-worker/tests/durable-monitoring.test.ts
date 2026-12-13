import { describe, expect, it, vi } from "vitest";
import {
  CADENCE_SAMPLE_CYCLES,
  DURABLE_TARGET_GB_SECONDS_PER_DAY,
  STORE_DO_BATCH_SIZE,
  assertRuntimeReadiness,
  projectCadenceBudget,
  runDistributedMonitoringCycle,
  selectStoresForCycle,
  type RuntimeEnv
} from "../src/durableMonitoring";

function runtimeBindings(): Pick<RuntimeEnv, "STORE_MONITORS" | "CALENDAR_COORDINATOR"> {
  return {
    STORE_MONITORS: {} as DurableObjectNamespace,
    CALENDAR_COORDINATOR: {} as DurableObjectNamespace
  };
}

describe("Fast Watch Durable Objects à budget borné", () => {
  it("ne sollicite pas les six boutiques protégées sans feed et reporte seulement Ludiworld hors quart d'heure", () => {
    const selection = selectStoresForCycle({}, {
      scheduledTime: Date.UTC(2026, 7, 10, 8, 1, 0)
    });

    expect(selection.discovery).toBe(false);
    expect(selection.pendingAuthorizedFeedStores).toEqual([
      "playin",
      "cultura",
      "micromania",
      "fnac",
      "carrefour",
      "king-jouet"
    ]);
    expect(selection.deferredDiscoveryStores).toEqual(["ludiworld"]);
    expect(selection.stores).toHaveLength(18);
    expect(selection.stores).toContain("plaza-tcg");
    expect(selection.stores).toContain("otakuland");
    expect(selection.stores).toContain("esprit-jeu");
    expect(selection.stores).toContain("la-grande-recre");
    expect(selection.stores).toContain("bcd-jeux");
  });

  it("ajoute Ludiworld lors de la Discovery et garde les marchands actifs", () => {
    const selection = selectStoresForCycle({}, {
      scheduledTime: Date.UTC(2026, 7, 10, 8, 15, 0)
    });

    expect(selection.discovery).toBe(true);
    expect(selection.stores).toHaveLength(19);
    expect(selection.stores).toContain("ludiworld");
    expect(selection.stores).toContain("plaza-tcg");
    expect(selection.stores).toContain("otakuland");
    expect(selection.stores).toContain("esprit-jeu");
    expect(selection.stores).toContain("la-grande-recre");
    expect(selection.stores).toContain("bcd-jeux");
  });

  it("sépare forceStore de forceDiscovery", () => {
    const fastOnly = selectStoresForCycle({}, {
      scheduledTime: Date.UTC(2026, 7, 10, 8, 1, 0),
      forceStore: "maxireves"
    });
    const discovery = selectStoresForCycle({}, {
      scheduledTime: Date.UTC(2026, 7, 10, 8, 1, 0),
      forceStore: "maxireves",
      forceDiscovery: true
    });

    expect(fastOnly.stores).toEqual(["maxireves"]);
    expect(fastOnly.discovery).toBe(false);
    expect(discovery.stores).toEqual(["maxireves"]);
    expect(discovery.discovery).toBe(true);
  });

  it("projette exactement un échantillon de quinze minutes sur 24 heures et garde la marge cible", () => {
    const cycles = Array.from({ length: CADENCE_SAMPLE_CYCLES }, () => ({
      durableDurationMs: 40_000,
      durableRequestCount: 18
    }));
    const budget = projectCadenceBudget(cycles);

    expect(budget.sampleCycles).toBe(15);
    expect(budget.projectedGbSecondsPerDay).toBeLessThan(DURABLE_TARGET_GB_SECONDS_PER_DAY);
    expect(budget.projectedDurableRequestsPerDay).toBeLessThan(100_000);
    expect(budget.pass).toBe(true);
  });

  it("inclut le temps mural et l'appel du coordinateur dans le budget automatique", () => {
    const cycles = Array.from({ length: CADENCE_SAMPLE_CYCLES }, () => ({
      durableDurationMs: 40_000,
      durableRequestCount: 18,
      wallDurationMs: 10_000
    }));
    expect(projectCadenceBudget(cycles)).toMatchObject({
      sampleCoordinatorDurationMs: 150_000,
      projectedGbSecondsPerDay: 9_216,
      projectedDurableRequestsPerDay: 27_360,
      targetGbSecondsPerDay: 8_450,
      targetRequestsPerDay: 65_000,
      pass: false
    });
  });

  it("lance le marchand suivant dès qu'un slot se libère et conserve l'ordre du cycle", async () => {
    const scheduledTime = Date.UTC(2026, 7, 10, 8, 1);
    const started: string[] = [];
    let active = 0;
    let peak = 0;
    let releaseSlow!: () => void;
    let releaseFirstGroup!: () => void;
    let signalNextStart!: () => void;
    const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const firstGroup = new Promise<void>((resolve) => { releaseFirstGroup = resolve; });
    const nextStarted = new Promise<void>((resolve) => { signalNextStart = resolve; });
    const env = {
      ...runtimeBindings(),
      ACTIVE_STORES: "maxireves,oupi,pixelheart,fantasy-sphere,ludisphere,parkage,ultrajeux",
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "dry-run",
      SCHEDULER_MODE: "disabled",
      RUNTIME_TEST_MODE: "true",
      RUNTIME_TEST_RUN_ID: "pool-test",
      CALENDAR_COORDINATOR: {
        idFromName: vi.fn(),
        get: () => ({ fetch: () => Response.json({
          activeProducts: [],
          officialCatalogProductIds: [],
          acceptedLanguages: [],
          extraSourcesByStore: {},
          durationMs: 0
        }) })
      },
      STORE_MONITORS: {
        idFromName: vi.fn(),
        get: () => ({ fetch: async (request: Request) => {
          const { store, summaryOnly } = await request.json() as { store: string; summaryOnly: boolean };
          expect(summaryOnly).toBe(true);
          active++;
          peak = Math.max(peak, active);
          started.push(store);
          const position = started.length;
          if (position === STORE_DO_BATCH_SIZE) releaseFirstGroup();
          if (store === "maxireves") await slow;
          else if (position <= STORE_DO_BATCH_SIZE) await firstGroup;
          active--;
          if (position > STORE_DO_BATCH_SIZE) signalNextStart();
          return Response.json({ status: "completed", durationMs: 0, merchantDurationMs: 0 });
        } })
      }
    } as unknown as RuntimeEnv;

    const cycle = runDistributedMonitoringCycle(env, { mode: "test", scheduledTime, summaryOnly: true });
    try {
      await nextStarted;
      expect(active).toBe(1);
      expect(peak).toBe(STORE_DO_BATCH_SIZE);
    } finally {
      releaseSlow();
    }
    expect((await cycle).stores.map(({ store }) => store)).toEqual(started);
  });

  it("refuse un PASS si l'échantillon n'a pas exactement une Discovery et quatorze Fast Watch", () => {
    const incomplete = Array.from({ length: CADENCE_SAMPLE_CYCLES - 1 }, () => ({
      durableDurationMs: 1_000,
      durableRequestCount: 1
    }));

    const budget = projectCadenceBudget(incomplete);
    expect(budget.sampleCycles).toBe(14);
    expect(budget.pass).toBe(false);
  });

  it("refuse le verdict PASS au-dessus du plafond opérationnel même sous le quota officiel", () => {
    const cycles = Array.from({ length: CADENCE_SAMPLE_CYCLES }, () => ({
      durableDurationMs: 50_000,
      durableRequestCount: 18
    }));
    const budget = projectCadenceBudget(cycles);

    expect(budget.projectedGbSecondsPerDay).toBeGreaterThan(DURABLE_TARGET_GB_SECONDS_PER_DAY);
    expect(budget.projectedGbSecondsPerDay).toBeLessThan(13_000);
    expect(budget.pass).toBe(false);
  });

  it("refuse un test isolé qui pourrait envoyer sur Discord ou lancer un scheduler", () => {
    expect(() => assertRuntimeReadiness({
      ...runtimeBindings(),
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "live",
      SCHEDULER_MODE: "disabled",
      RUNTIME_TEST_MODE: "true",
      RUNTIME_TEST_RUN_ID: "123"
    }, "test")).toThrow(/dry-run/);

    expect(() => assertRuntimeReadiness({
      ...runtimeBindings(),
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "dry-run",
      SCHEDULER_MODE: "live",
      RUNTIME_TEST_MODE: "true",
      RUNTIME_TEST_RUN_ID: "123"
    }, "test")).toThrow(/scheduler/i);
  });

  it("autorise uniquement le cron isolé explicite avec Discord dry-run", () => {
    expect(() => assertRuntimeReadiness({
      ...runtimeBindings(),
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "dry-run",
      SCHEDULER_MODE: "test",
      CRON_CONFIGURED: "true",
      RUNTIME_TEST_MODE: "true",
      RUNTIME_TEST_RUN_ID: "isolated-123"
    }, "test")).not.toThrow();

    expect(() => assertRuntimeReadiness({
      ...runtimeBindings(),
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "dry-run",
      SCHEDULER_MODE: "test",
      CRON_CONFIGURED: "false",
      RUNTIME_TEST_MODE: "true",
      RUNTIME_TEST_RUN_ID: "isolated-123"
    }, "test")).toThrow(/CRON_CONFIGURED/);
  });

  it("refuse le LIVE si les 25 boutiques et le webhook officiel ne sont pas tous validés", () => {
    expect(() => assertRuntimeReadiness({
      ...runtimeBindings(),
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "live",
      SCHEDULER_MODE: "live",
      ACTIVE_STORES: "maxireves",
      DISCORD_WEBHOOK_URL: "https://example.com/api/webhooks/1/token"
    }, "live")).toThrow(/webhook Discord LIVE/);

    expect(() => assertRuntimeReadiness({
      ...runtimeBindings(),
      MONITORING_ENABLED: "true",
      WRITE_STATE: "true",
      DISCORD_MODE: "live",
      SCHEDULER_MODE: "live",
      ACTIVE_STORES: "maxireves",
      DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/token"
    }, "live")).toThrow(/25 boutiques/);
  });
});
