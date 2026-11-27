import { hexToHsv, hsvToHex } from "../color";
import {
  DEFAULT_IMAGE_LIMIT_BYTES,
  DEFAULT_OVERLAY_COLORS,
  IMAGE_LIMIT_MB_RANGE,
  MAX_SPARE_PORTS,
  getAllToolSettings,
  getConfig,
  getImageLimitBytes,
  getStoredImageLimitMb,
  getTabOpenPolicy,
  isToolEnabled,
  probedPorts,
  setImageLimitMb,
} from "../extension-config";
import { hasAllUrlsPermission } from "../tab-access";

describe("stored tool settings", () => {
  let stored: { config?: Record<string, unknown> };

  beforeEach(() => {
    (browser.storage.local.get as jest.Mock).mockImplementation(async () => stored);
  });

  it("shows a switch saved before the tool existed the way the gate reads it", async () => {
    stored = { config: { secret: "s", toolSettings: { "open-browser-tab": true } } };

    const settings = await getAllToolSettings();
    expect(settings["upload-files"]).toBe(false);
    expect(settings["download-file"]).toBe(false);
    expect(settings["open-browser-tab"]).toBe(true);
    expect(await isToolEnabled("upload-files")).toBe(false);
  });

  it("keeps a switch the user turned on", async () => {
    stored = { config: { secret: "s", toolSettings: { "upload-files": true } } };

    expect((await getAllToolSettings())["upload-files"]).toBe(true);
    expect(await isToolEnabled("upload-files")).toBe(true);
  });
});

describe("tab opening settings", () => {
  it("carries a disabled legacy agent window setting into existing-window opening", async () => {
    (browser.storage.local.get as jest.Mock).mockResolvedValue({
      config: { secret: "s", agentWindow: false },
    });

    expect(await getTabOpenPolicy()).toBe("existing");
  });

  it("lets a selected policy supersede the retired switch", async () => {
    (browser.storage.local.get as jest.Mock).mockResolvedValue({
      config: { secret: "s", agentWindow: false, tabOpenPolicy: "agent-window" },
    });

    expect(await getTabOpenPolicy()).toBe("agent-window");
  });
});

describe("hasAllUrlsPermission", () => {
  afterEach(() => {
    (browser.permissions.contains as jest.Mock).mockReset();
  });

  it("asks for the literal permission captureVisibleTab requires", async () => {
    (browser.permissions.contains as jest.Mock).mockResolvedValue(true);

    await expect(hasAllUrlsPermission()).resolves.toBe(true);
    expect(browser.permissions.contains).toHaveBeenCalledWith({
      origins: ["<all_urls>"],
    });
  });

  it("reports false when the permission is missing", async () => {
    (browser.permissions.contains as jest.Mock).mockResolvedValue(false);

    await expect(hasAllUrlsPermission()).resolves.toBe(false);
  });
});

describe("probedPorts", () => {
  it("leaves out the ports the user switched off", () => {
    const ports = probedPorts([8089], [8089, 8095]);

    expect(ports).not.toContain(8089);
    expect(ports).not.toContain(8095);
    expect(ports).toHaveLength(MAX_SPARE_PORTS - 1);
  });
});

describe("colour conversion", () => {
  const shipped = [
    ...Object.values(DEFAULT_OVERLAY_COLORS.accents),
    ...DEFAULT_OVERLAY_COLORS.aurora,
  ];

  it("round-trips every colour the extension ships with", () => {
    for (const hex of shipped) {
      const hsv = hexToHsv(hex);
      expect(hsvToHex(hsv.h, hsv.s, hsv.v)).toBe(hex);
    }
  });
});

describe("image limit", () => {
  let stored: { config?: Record<string, unknown> };

  beforeEach(() => {
    stored = { config: { secret: "s" } };
    (browser.storage.local.get as jest.Mock).mockImplementation(async () => stored);
    (browser.storage.local.set as jest.Mock).mockImplementation(async (value) => {
      stored = value;
    });
  });

  it("clamps into range and clears back to the default on null", async () => {
    await setImageLimitMb(100000);
    expect(await getStoredImageLimitMb()).toBe(IMAGE_LIMIT_MB_RANGE.max);
    await setImageLimitMb(null);
    expect(await getStoredImageLimitMb()).toBeNull();
    expect(await getImageLimitBytes()).toBe(DEFAULT_IMAGE_LIMIT_BYTES);
  });
});
