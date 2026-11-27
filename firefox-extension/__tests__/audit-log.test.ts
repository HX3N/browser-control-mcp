import {
  AuditLogEntry,
  addAuditLogEntry,
  getAuditLog,
  getConfig,
  saveConfig,
} from "../extension-config";

const entry = (n: number): AuditLogEntry => ({
  toolId: "read-page",
  command: `command-${n}`,
  timestamp: n,
});

describe("audit log", () => {
  let stored: Record<string, unknown>;

  beforeEach(() => {
    stored = {};
    (browser.storage.local.get as jest.Mock).mockImplementation(
      async (key: string | string[] | null) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const keys = key === null ? Object.keys(stored) : ([] as string[]).concat(key);
        const found: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in stored) found[k] = JSON.parse(JSON.stringify(stored[k]));
        }
        return found;
      }
    );
    (browser.storage.local.set as jest.Mock).mockImplementation(
      async (value: Record<string, unknown>) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        stored = { ...stored, ...JSON.parse(JSON.stringify(value)) };
      }
    );
  });

  it("keeps every entry when several are added at once, newest first", async () => {
    const entries = [1, 2, 3, 4, 5].map(entry);

    await Promise.all(entries.map(addAuditLogEntry));

    expect(await getAuditLog()).toEqual([...entries].reverse());
  });

  it("does not overwrite a setting changed while an entry is being written", async () => {
    stored = { config: { secret: "s", ports: [8089] } };

    await Promise.all([
      addAuditLogEntry(entry(1)),
      getConfig().then((config) => saveConfig({ ...config, highlightEnabled: false })),
    ]);

    expect((await getConfig()).highlightEnabled).toBe(false);
    expect(await getAuditLog()).toEqual([entry(1)]);
  });

  it("reads a log that is only stored inside the config", async () => {
    const legacy = [entry(2), entry(1)];
    stored = { config: { secret: "s", ports: [8089], auditLog: legacy } };

    expect(await getAuditLog()).toEqual(legacy);
  });
});
