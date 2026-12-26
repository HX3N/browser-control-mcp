import { ExtensionConfig, migrateLeadMs, setOverlayTimings } from "../extension-config";

describe("stored overlay timings", () => {
  let stored: ExtensionConfig;

  beforeEach(() => {
    stored = { secret: "s", ports: [8089] };
    (browser.storage.local.get as jest.Mock).mockImplementation(async () => ({
      config: JSON.parse(JSON.stringify(stored)),
    }));
    (browser.storage.local.set as jest.Mock).mockImplementation(async (items: { config: ExtensionConfig }) => {
      stored = items.config;
    });
  });

  it("saves the changed timing without writing out the others", async () => {
    await setOverlayTimings({ sweepMs: 900 });

    expect(stored.overlayTimings).toEqual({ sweepMs: 900 });
  });

  it("drops a stored lead of the old default once, and keeps one chosen afterwards", async () => {
    stored.overlayTimings = { leadMs: 1000, sweepMs: 900 };

    await migrateLeadMs();

    expect(stored.overlayTimings).toEqual({ sweepMs: 900 });
    expect(stored.leadMsMigrated).toBe(true);

    await setOverlayTimings({ leadMs: 1000 });
    await migrateLeadMs();

    expect(stored.overlayTimings?.leadMs).toBe(1000);
  });

  it("keeps any other stored lead", async () => {
    stored.overlayTimings = { leadMs: 700 };

    await migrateLeadMs();

    expect(stored.overlayTimings).toEqual({ leadMs: 700 });
  });
});
