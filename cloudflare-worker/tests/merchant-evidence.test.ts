import { expect, it, vi } from "vitest";
import { StoreMonitorDurableObject } from "../src/durableMonitoring";
import { runMonitoringCycle } from "../src/monitor";

vi.mock("../src/monitor", () => ({ runMonitoringCycle: vi.fn() }));

it("distinguishes implicit Discovery, partial failure, backoff and actual recovery", async () => {
  const data = new Map<string, any>();
  const state = { storage: { get: (key: string) => data.get(key), put: (key: string, value: unknown) => data.set(key, value) } };
  const monitor = new StoreMonitorDurableObject(state as unknown as DurableObjectState, { WRITE_STATE: "true" });
  const store = "pixelheart";
  const run = async (minute: number) => {
    await monitor.fetch(new Request("https://store/run", { method: "POST", body: JSON.stringify({
      store, scheduledTime: Date.UTC(2026, 11, 15, 12, minute), officialProducts: []
    }) }));
    return data.get("runtime:health");
  };
  const result = (discovery: boolean, fail: boolean) => ({
    analysis: { onePieceAll: { scanned: discovery } },
    audits: [{ store, sources: [{ sourceUrl: "https://example.test/a" }, ...(fail ? [{ sourceUrl: "https://example.test/b", error: "HTTP 503" }] : [])], candidates: [] }],
    degradedStores: fail ? [{ store, errors: ["HTTP 503"] }] : []
  } as unknown as Awaited<ReturnType<typeof runMonitoringCycle>>);
  vi.mocked(runMonitoringCycle).mockResolvedValueOnce(result(true, false)).mockResolvedValueOnce(result(false, true)).mockResolvedValueOnce(result(false, false));
  const first = await run(1);
  expect(first.lastDiscoveryAt).toBe(first.checkedAt);
  expect(first.lastFastWatchAt).toBeUndefined();
  const partial = await run(2);
  expect(partial.status).toBe("degraded");
  expect(partial.lastFastWatchAt).toBeUndefined();
  expect(await run(3)).toMatchObject({ status: "backoff", successfulMerchantSources: 0, error: "HTTP 503" });
  const recovered = await run(7);
  expect(recovered.lastFastWatchAt).toBe(recovered.checkedAt);
  expect(recovered.error).toBeUndefined();
  expect(runMonitoringCycle).toHaveBeenCalledTimes(3);
});
