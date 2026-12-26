/**
 * Configuration management for Browser Control MCP extension
 */

import { ServerMessageRequest } from "@browser-control-mcp/common/server-messages";
import { IMAGE_LIMIT_MB_RANGE, PORT_SCAN_RANGE } from "@browser-control-mcp/common/limits";
export { IMAGE_LIMIT_MB_RANGE };
import { t } from "./i18n";

const DEFAULT_WS_PORT = 8089;
const AUDIT_LOG_SIZE_LIMIT = 100; // Maximum number of audit log entries to keep
const AUDIT_LOG_KEY = "auditLog";

// Define all available tools with their IDs and descriptions
export interface ToolInfo {
  id: string;
  nameKey: string;
}

export const AVAILABLE_TOOLS: ToolInfo[] = [
  {
    id: "open-browser-tab",
    nameKey: "toolOpenBrowserTabName"
  },
  {
    id: "close-browser-tabs",
    nameKey: "toolCloseBrowserTabsName"
  },
  {
    id: "get-list-of-open-tabs",
    nameKey: "toolGetListOfOpenTabsName"
  },
  {
    id: "get-recent-browser-history",
    nameKey: "toolGetRecentBrowserHistoryName"
  },
  {
    id: "get-tab-web-content",
    nameKey: "toolGetTabWebContentName"
  },
  {
    id: "resize-browser-window",
    nameKey: "toolResizeBrowserWindowName"
  },
  {
    id: "find-highlight-in-browser-tab",
    nameKey: "toolFindHighlightInBrowserTabName"
  },
  {
    id: "capture-tab-screenshot",
    nameKey: "toolCaptureTabScreenshotName"
  },
  {
    id: "interact-click",
    nameKey: "toolInteractMouseName"
  },
  {
    id: "interact-type",
    nameKey: "toolInteractKeyboardName"
  },
  {
    id: "execute-javascript",
    nameKey: "toolExecuteJavascriptName"
  },
  {
    id: "get-media-content",
    nameKey: "toolGetMediaContentName"
  },
  {
    id: "download-file",
    nameKey: "toolDownloadFileName"
  },
  {
    id: "upload-files",
    nameKey: "toolUploadFilesName"
  },
  {
    id: "get-network-requests",
    nameKey: "toolGetNetworkRequestsName"
  }
];

// The extension holds a blanket host permission, so the browser no longer stands between the
// server and a page. Arbitrary scripting is the one tool that has to be switched on by hand.
export const DISABLED_BY_DEFAULT_TOOL_IDS: readonly string[] = [
  "execute-javascript",
  "get-media-content",
  "download-file",
  "upload-files",
];

// Map command names to tool IDs
export const COMMAND_TO_TOOL_ID: Record<ServerMessageRequest["cmd"], string> = {
  "open-tab": "open-browser-tab",
  "navigate-tab": "open-browser-tab",
  "close-tabs": "close-browser-tabs",
  "get-tab-list": "get-list-of-open-tabs",
  "get-browser-recent-history": "get-recent-browser-history",
  "read-page": "get-tab-web-content",
  "find-highlight": "find-highlight-in-browser-tab",
  "capture-screenshot": "capture-tab-screenshot",
  "get-media": "get-tab-web-content",
  "fetch-media": "get-media-content",
  "wait-for-page": "get-tab-web-content",
  "click-element": "interact-click",
  "hover-element": "interact-click",
  "drag-element": "interact-click",
  "select-option": "interact-click",
  "scroll-page": "interact-click",
  "type-text": "interact-type",
  "press-key": "interact-type",
  "upload-files": "upload-files",
  "upload-chunk": "upload-files",
  "download-file": "download-file",
  "get-network-requests": "get-network-requests",
  "resize-window": "resize-browser-window",
  "execute-js": "execute-javascript",
};

export const PAGE_ACCESS_COMMANDS: ReadonlySet<ServerMessageRequest["cmd"]> =
  new Set([
    "navigate-tab",
    "read-page",
    "find-highlight",
    "capture-screenshot",
    "get-media",
    "fetch-media",
    "wait-for-page",
    "click-element",
    "hover-element",
    "drag-element",
    "select-option",
    "scroll-page",
    "type-text",
    "press-key",
    "upload-files",
    "upload-chunk",
    "download-file",
    "get-network-requests",
    "execute-js",
  ]);

export type PermissionMode = "denylist" | "allowlist";

export const DEFAULT_PERMISSION_MODE: PermissionMode = "allowlist";

// Older installs may still hold the retired "full" mode, which was denylist with the list
// ignored. Reading it as denylist keeps the stored deny list meaningful instead of dropping it.
function normalizePermissionMode(stored: string | undefined): PermissionMode {
  return stored === "denylist" || stored === "allowlist"
    ? stored
    : stored === "full"
    ? "denylist"
    : DEFAULT_PERMISSION_MODE;
}

export type UrlScope = "https" | "loopback" | "any";

export type ContainerPolicy = "auto" | "inherit" | "fixed";

export type TabOpenPolicy = "autonomous" | "existing" | "agent-window";
export type AgentWindowDisplay = "hidden" | "front";

export const DEFAULT_COOKIE_STORE = "firefox-default";

export interface ContainerChoice {
  policy: ContainerPolicy;
  cookieStoreId?: string;
}

export type ConsoleCaptureLevel = "error" | "warn" | "log";

export const DEFAULT_CONSOLE_LEVEL: ConsoleCaptureLevel = "error";

function normalizeConsoleLevel(
  stored: string | undefined
): ConsoleCaptureLevel {
  return stored === "error" || stored === "warn" || stored === "log"
    ? stored
    : DEFAULT_CONSOLE_LEVEL;
}

export const DEFAULT_URL_SCOPE: UrlScope = "loopback";

export function normalizeUrlScope(stored: string | undefined): UrlScope {
  // "files" and "all" were both the widest rung of an earlier build.
  if (stored === "files" || stored === "all") {
    return "any";
  }
  return stored === "https" || stored === "loopback" || stored === "any"
    ? stored
    : DEFAULT_URL_SCOPE;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}

// Storage schema for tool settings
export interface ToolSettings {
  [toolId: string]: boolean;
}

// Audit log entry interface
export interface AuditLogEntry {
  toolId: string;
  command: string;
  timestamp: number;
  url?: string;
}

// Extended config interface
export interface ExtensionConfig {
  secret: string;
  toolSettings?: ToolSettings;
  domainDenyList?: string[];
  ports: number[];
  auditLog?: AuditLogEntry[];
  permissionMode?: PermissionMode;
  allowedOrigins?: string[];
  highlightEnabled?: boolean;
  auroraEnabled?: boolean;
  focusEnabled?: boolean;
  markEnabled?: boolean;
  badgeEnabled?: boolean;
  disabledPorts?: number[];
  // Retired in favour of containerPolicy; still read once, to carry an existing install over.
  inheritContainer?: boolean;
  // "default" is retired in favour of fixed on the default jar, and read once for the same reason.
  containerPolicy?: ContainerPolicy | "default";
  containerFixedId?: string;
  backgroundMode?: boolean;
  tabOpenPolicy?: TabOpenPolicy;
  agentWindowDisplay?: AgentWindowDisplay;
  agentWindow?: boolean;
  includeHiddenElements?: boolean;
  outlineBoxDepth?: number;
  outlineCharThreshold?: number;
  outlineElementThreshold?: number;
  urlScope?: UrlScope;
  consoleCapture?: boolean;
  consoleLevel?: ConsoleCaptureLevel;
  overlayTimings?: Partial<OverlayTimings>;
  leadMsMigrated?: boolean;
  overlayColors?: StoredOverlayColors;
  imageLimitBytes?: number;
}

export const DEFAULT_IMAGE_LIMIT_BYTES = 8 * 1024 * 1024;

export function clampImageLimitMb(megabytes: number): number {
  return Math.min(
    IMAGE_LIMIT_MB_RANGE.max,
    Math.max(IMAGE_LIMIT_MB_RANGE.min, Math.round(megabytes))
  );
}

export async function getStoredImageLimitMb(): Promise<number | null> {
  const stored = (await peekConfig()).imageLimitBytes;
  if (typeof stored !== "number" || !Number.isFinite(stored)) {
    return null;
  }
  return clampImageLimitMb(stored / (1024 * 1024));
}

export async function getImageLimitBytes(): Promise<number> {
  const mb = await getStoredImageLimitMb();
  return mb === null ? DEFAULT_IMAGE_LIMIT_BYTES : mb * 1024 * 1024;
}

export async function setImageLimitMb(megabytes: number | null): Promise<void> {
  const config = await readConfig();
  if (megabytes === null) {
    delete config.imageLimitBytes;
  } else {
    config.imageLimitBytes = clampImageLimitMb(megabytes) * 1024 * 1024;
  }
  await saveConfig(config);
}

export interface OverlayTimings {
  statusResetMs: number;
  holdReleaseMs: number;
  leadMs: number;
  sweepMs: number;
}

export const DEFAULT_OVERLAY_TIMINGS: OverlayTimings = {
  statusResetMs: 5000,
  holdReleaseMs: 60_000,
  leadMs: 400,
  sweepMs: 2000,
};

export const OVERLAY_TIMING_LIMITS: Record<
  keyof OverlayTimings,
  { min: number; max: number }
> = {
  statusResetMs: { min: 1000, max: 120_000 },
  holdReleaseMs: { min: 10_000, max: 3_600_000 },
  leadMs: { min: 0, max: 5_000 },
  sweepMs: { min: 300, max: 10_000 },
};

export type OverlayAccentKey = "idle" | "read" | "click" | "type" | "exec";

export const OVERLAY_ACCENT_KEYS: readonly OverlayAccentKey[] = [
  "idle",
  "read",
  "click",
  "type",
  "exec",
];

export interface OverlayColors {
  accents: Record<OverlayAccentKey, string>;
  aurora: string[];
}

interface StoredOverlayColors {
  accents?: Partial<Record<OverlayAccentKey, string>>;
  aurora?: string[];
}

export const DEFAULT_OVERLAY_COLORS: OverlayColors = {
  accents: {
    idle: "#b9c0cc",
    read: "#00dfd8",
    click: "#ff007f",
    type: "#a855f7",
    exec: "#ffac1c",
  },
  aurora: ["#ff007f", "#7928ca", "#00dfd8", "#ffac1c"],
};

export const AURORA_COLOR_COUNT = DEFAULT_OVERLAY_COLORS.aurora.length;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function readColor(value: unknown, fallback: string): string {
  return typeof value === "string" && HEX_COLOR.test(value) ? value : fallback;
}

function readTiming(
  value: unknown,
  key: keyof OverlayTimings
): number {
  const limits = OVERLAY_TIMING_LIMITS[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_OVERLAY_TIMINGS[key];
  }
  return Math.min(limits.max, Math.max(limits.min, Math.round(value)));
}

export async function getOverlayTimings(): Promise<OverlayTimings> {
  const stored = (await peekConfig()).overlayTimings ?? {};
  return {
    statusResetMs: readTiming(stored.statusResetMs, "statusResetMs"),
    holdReleaseMs: readTiming(stored.holdReleaseMs, "holdReleaseMs"),
    leadMs: readTiming(stored.leadMs, "leadMs"),
    sweepMs: readTiming(stored.sweepMs, "sweepMs"),
  };
}

export async function setOverlayTimings(
  patch: Partial<OverlayTimings>
): Promise<void> {
  const config = await readConfig();
  config.overlayTimings = { ...config.overlayTimings, ...patch };
  await saveConfig(config);
}

// Earlier saves wrote every timing, so a stored 1000 is the old default rather than a choice.
export async function migrateLeadMs(): Promise<void> {
  const config = await readConfig();
  if (config.leadMsMigrated) {
    return;
  }
  if (config.overlayTimings?.leadMs === 1000) {
    delete config.overlayTimings.leadMs;
  }
  config.leadMsMigrated = true;
  await saveConfig(config);
}

export async function getOverlayColors(): Promise<OverlayColors> {
  const stored = (await peekConfig()).overlayColors ?? {};
  const accents = {} as Record<OverlayAccentKey, string>;
  for (const key of OVERLAY_ACCENT_KEYS) {
    accents[key] = readColor(
      stored.accents?.[key],
      DEFAULT_OVERLAY_COLORS.accents[key]
    );
  }
  const aurora = DEFAULT_OVERLAY_COLORS.aurora.map((fallback, position) =>
    readColor(stored.aurora?.[position], fallback)
  );
  return { accents, aurora };
}

export async function setOverlayColors(patch: {
  accents?: Partial<Record<OverlayAccentKey, string>>;
  aurora?: string[];
}): Promise<void> {
  const config = await readConfig();
  const current = await getOverlayColors();
  config.overlayColors = {
    accents: { ...current.accents, ...patch.accents },
    aurora: patch.aurora ?? current.aurora,
  };
  await saveConfig(config);
}

export async function resetOverlayColors(): Promise<void> {
  const config = await readConfig();
  delete config.overlayColors;
  await saveConfig(config);
}

export async function resetOverlayTimings(): Promise<void> {
  const config = await readConfig();
  delete config.overlayTimings;
  await saveConfig(config);
}

/**
 * Gets the default tool settings (all enabled)
 */
export function getDefaultToolSettings(): ToolSettings {
  const settings: ToolSettings = {};
  AVAILABLE_TOOLS.forEach(tool => {
    settings[tool.id] = !DISABLED_BY_DEFAULT_TOOL_IDS.includes(tool.id);
  });
  return settings;
}

/**
 * Gets the extension configuration from storage
 * @returns A Promise that resolves with the extension configuration
 */
export async function getConfig(): Promise<ExtensionConfig> {
  return copyConfig(await peekConfig());
}

// The shared cached object: only getters that read values out of it, never hand it on, use this.
function peekConfig(): Promise<ExtensionConfig> {
  if (!changeListenerRegistered && browser.storage?.onChanged) {
    changeListenerRegistered = true;
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.config) {
        clearConfigCache();
      }
    });
  }
  if (!cachedConfig) {
    const pending = readConfig();
    cachedConfig = pending;
    pending.catch(() => {
      if (cachedConfig === pending) {
        cachedConfig = null;
      }
    });
  }
  return cachedConfig;
}

export function clearConfigCache(): void {
  cachedConfig = null;
}

let cachedConfig: Promise<ExtensionConfig> | null = null;
let changeListenerRegistered = false;

// A caller may mutate what getConfig returns, so every caller gets its own copy.
function copyConfig(config: ExtensionConfig): ExtensionConfig {
  return JSON.parse(JSON.stringify(config));
}

async function readConfig(): Promise<ExtensionConfig> {
  const configObj = await browser.storage.local.get("config");
  const config: ExtensionConfig = configObj.config || { secret: "" };

  config.toolSettings = { ...getDefaultToolSettings(), ...config.toolSettings };

  config.tabOpenPolicy =
    config.tabOpenPolicy === "existing" || config.tabOpenPolicy === "agent-window"
      ? config.tabOpenPolicy
      : config.tabOpenPolicy === "autonomous"
      ? "autonomous"
      : config.agentWindow === false
      ? "existing"
      : "autonomous";
  config.agentWindowDisplay = config.agentWindowDisplay === "front" ? "front" : "hidden";
  delete config.agentWindow;

  if (!config.ports) {
    config.ports = [DEFAULT_WS_PORT];
  }
  
  return config;
}

/**
 * Saves the extension configuration to storage
 * @param config The configuration to save
 * @returns A Promise that resolves when the configuration is saved
 */
export async function saveConfig(config: ExtensionConfig): Promise<void> {
  await browser.storage.local.set({ config });
  cachedConfig = Promise.resolve(copyConfig(config));
}

/**
 * Gets the secret from storage
 * @returns A Promise that resolves with the secret
 */
export async function getSecret(): Promise<string> {
  const config = await peekConfig();
  return config.secret;
}

/**
 * Generates a new secret and saves it to storage
 * @returns A Promise that resolves with the new secret
 */
export async function generateSecret(): Promise<string> {
  const config = await readConfig();
  config.secret = crypto.randomUUID();
  await saveConfig(config);
  return config.secret;
}

/**
 * Checks if a tool is enabled
 * @param toolId The ID of the tool to check
 * @returns A Promise that resolves with true if the tool is enabled, false otherwise
 */
export async function isToolEnabled(toolId: string): Promise<boolean> {
  return isToolEnabledIn(await peekConfig(), toolId);
}

export function isToolEnabledIn(config: ExtensionConfig | undefined, toolId: string): boolean {
  const stored = config?.toolSettings?.[toolId];
  if (stored === undefined) {
    return !DISABLED_BY_DEFAULT_TOOL_IDS.includes(toolId);
  }
  return stored !== false;
}

/**
 * Checks if a command is allowed based on the tool permissions
 * @param command The command to check
 * @returns A Promise that resolves with true if the command is allowed, false otherwise
 */
export async function isCommandAllowed(command: ServerMessageRequest["cmd"]): Promise<boolean> {
  const toolId = COMMAND_TO_TOOL_ID[command];
  if (!toolId) {
    console.error(`Unknown command: ${command}`);
    return false;
  }
  return isToolEnabled(toolId);
}

/**
 * Sets the enabled status of a tool
 * @param toolId The ID of the tool to update
 * @param enabled Whether the tool should be enabled
 * @returns A Promise that resolves when the setting is saved
 */
export async function setToolEnabled(toolId: string, enabled: boolean): Promise<void> {
  const config = await readConfig();
  
  // Update the setting
  if (!config.toolSettings) {
    config.toolSettings = getDefaultToolSettings();
  }
  config.toolSettings[toolId] = enabled;
  
  // Save back to storage
  await saveConfig(config);
}

/**
 * Gets all tool settings
 * @returns A Promise that resolves with the current tool settings
 */
export async function getAllToolSettings(): Promise<ToolSettings> {
  const config = await getConfig();
  return config.toolSettings || getDefaultToolSettings();
}

export async function getPermissionMode(): Promise<PermissionMode> {
  const config = await peekConfig();
  return normalizePermissionMode(config.permissionMode);
}

export async function setPermissionMode(mode: PermissionMode): Promise<void> {
  const config = await readConfig();
  config.permissionMode = mode;
  await saveConfig(config);
}

// A single highlightEnabled switch predates the split, so a stored false still has to turn
// every part of the overlay off.
function readOverlayFlag(
  value: boolean | undefined,
  legacy: boolean | undefined
): boolean {
  if (value !== undefined) {
    return value;
  }
  return legacy !== false;
}

export async function isAuroraEnabled(): Promise<boolean> {
  const config = await peekConfig();
  return readOverlayFlag(config.auroraEnabled, config.highlightEnabled);
}

export async function setAuroraEnabled(enabled: boolean): Promise<void> {
  const config = await readConfig();
  config.auroraEnabled = enabled;
  await saveConfig(config);
}

export async function isFocusEnabled(): Promise<boolean> {
  const config = await peekConfig();
  return readOverlayFlag(config.focusEnabled, config.highlightEnabled);
}

export async function setFocusEnabled(enabled: boolean): Promise<void> {
  const config = await readConfig();
  config.focusEnabled = enabled;
  await saveConfig(config);
}

export async function isMarkEnabled(): Promise<boolean> {
  const config = await peekConfig();
  return readOverlayFlag(config.markEnabled, config.highlightEnabled);
}

export async function setMarkEnabled(enabled: boolean): Promise<void> {
  const config = await readConfig();
  config.markEnabled = enabled;
  await saveConfig(config);
}

export async function isBadgeEnabled(): Promise<boolean> {
  const config = await peekConfig();
  return readOverlayFlag(config.badgeEnabled, config.highlightEnabled);
}

export async function setBadgeEnabled(enabled: boolean): Promise<void> {
  const config = await readConfig();
  config.badgeEnabled = enabled;
  await saveConfig(config);
}

export async function getDisabledPorts(): Promise<number[]> {
  const config = await getConfig();
  return config.disabledPorts || [];
}

export async function setPortEnabled(
  port: number,
  enabled: boolean
): Promise<void> {
  const config = await readConfig();
  const disabled = new Set(config.disabledPorts || []);
  if (enabled) {
    disabled.delete(port);
  } else {
    disabled.add(port);
  }
  config.disabledPorts = [...disabled].sort((a, b) => a - b);
  await saveConfig(config);
}

export async function getContainerChoice(): Promise<ContainerChoice> {
  const config = await peekConfig();
  if (config.containerPolicy === "fixed" && config.containerFixedId) {
    return { policy: "fixed", cookieStoreId: config.containerFixedId };
  }
  if (config.containerPolicy === "auto" || config.containerPolicy === "inherit") {
    return { policy: config.containerPolicy };
  }
  if (config.containerPolicy === "default" || config.inheritContainer === false) {
    return { policy: "fixed", cookieStoreId: DEFAULT_COOKIE_STORE };
  }
  return { policy: config.inheritContainer ? "inherit" : "auto" };
}

export async function setContainerChoice(choice: ContainerChoice): Promise<void> {
  const config = await readConfig();
  config.containerPolicy = choice.policy;
  if (choice.policy === "fixed") {
    config.containerFixedId = choice.cookieStoreId;
  } else {
    delete config.containerFixedId;
  }
  delete config.inheritContainer;
  await saveConfig(config);
}

export async function isBackgroundMode(): Promise<boolean> {
  const config = await peekConfig();
  return config.backgroundMode !== false;
}

export async function setBackgroundMode(enabled: boolean): Promise<void> {
  const config = await readConfig();
  config.backgroundMode = enabled;
  await saveConfig(config);
}

export async function getTabOpenPolicy(): Promise<TabOpenPolicy> {
  return (await peekConfig()).tabOpenPolicy!;
}

export async function setTabOpenPolicy(policy: TabOpenPolicy): Promise<void> {
  const config = await readConfig();
  config.tabOpenPolicy = policy;
  await saveConfig(config);
}

export async function getAgentWindowDisplay(): Promise<AgentWindowDisplay> {
  return (await peekConfig()).agentWindowDisplay!;
}

export async function setAgentWindowDisplay(display: AgentWindowDisplay): Promise<void> {
  const config = await readConfig();
  config.agentWindowDisplay = display;
  await saveConfig(config);
}

export async function isHiddenElementsIncluded(): Promise<boolean> {
  const config = await peekConfig();
  return config.includeHiddenElements === true;
}

export async function setHiddenElementsIncluded(
  include: boolean
): Promise<void> {
  const config = await readConfig();
  config.includeHiddenElements = include;
  await saveConfig(config);
}

export const OUTLINE_BOX_DEPTH_RANGE = { min: 0, max: 3 };

export async function getOutlineBoxDepth(): Promise<number> {
  const config = await peekConfig();
  const depth = config.outlineBoxDepth;
  if (typeof depth !== "number" || !Number.isFinite(depth)) {
    return 1;
  }
  return Math.min(
    OUTLINE_BOX_DEPTH_RANGE.max,
    Math.max(OUTLINE_BOX_DEPTH_RANGE.min, Math.round(depth))
  );
}

export async function setOutlineBoxDepth(depth: number): Promise<void> {
  const config = await readConfig();
  config.outlineBoxDepth = depth;
  await saveConfig(config);
}

export const DEFAULT_OUTLINE_CHAR_THRESHOLD = 6_000;
export const DEFAULT_OUTLINE_ELEMENT_THRESHOLD = 100;
export const OUTLINE_CHAR_THRESHOLD_RANGE = { min: 0, max: 50_000 };
export const OUTLINE_ELEMENT_THRESHOLD_RANGE = { min: 0, max: 2_000 };

function clampThreshold(
  value: unknown,
  range: { min: number; max: number },
  fallback: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(range.max, Math.max(range.min, Math.round(value)));
}

export async function getOutlineCharThreshold(): Promise<number> {
  const config = await peekConfig();
  return clampThreshold(
    config.outlineCharThreshold,
    OUTLINE_CHAR_THRESHOLD_RANGE,
    DEFAULT_OUTLINE_CHAR_THRESHOLD
  );
}

export async function setOutlineCharThreshold(chars: number): Promise<void> {
  const config = await readConfig();
  config.outlineCharThreshold = chars;
  await saveConfig(config);
}

export async function getOutlineElementThreshold(): Promise<number> {
  const config = await peekConfig();
  return clampThreshold(
    config.outlineElementThreshold,
    OUTLINE_ELEMENT_THRESHOLD_RANGE,
    DEFAULT_OUTLINE_ELEMENT_THRESHOLD
  );
}

export async function setOutlineElementThreshold(
  elements: number
): Promise<void> {
  const config = await readConfig();
  config.outlineElementThreshold = elements;
  await saveConfig(config);
}

export async function isConsoleCaptureEnabled(): Promise<boolean> {
  const config = await peekConfig();
  return config.consoleCapture !== false;
}

export async function setConsoleCapture(enabled: boolean): Promise<void> {
  const config = await readConfig();
  config.consoleCapture = enabled;
  await saveConfig(config);
}

export async function getConsoleCaptureLevel(): Promise<ConsoleCaptureLevel> {
  const config = await peekConfig();
  return normalizeConsoleLevel(config.consoleLevel);
}

export async function setConsoleCaptureLevel(
  level: ConsoleCaptureLevel
): Promise<void> {
  const config = await readConfig();
  config.consoleLevel = level;
  await saveConfig(config);
}

export async function getUrlScope(): Promise<UrlScope> {
  const config = await peekConfig();
  return normalizeUrlScope(config.urlScope);
}

export async function setUrlScope(scope: UrlScope): Promise<void> {
  const config = await readConfig();
  config.urlScope = scope;
  await saveConfig(config);
}

export function isUrlInScope(url: string, scope: UrlScope): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    return false;
  }
  // Viewing source is as far-reaching as the document it shows, so it is judged by that address.
  if (parsed.protocol === "view-source:") {
    return isUrlInScope(parsed.pathname, scope);
  }
  if (parsed.protocol === "https:") {
    return true;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  if (scope === "any") {
    return true;
  }
  return scope === "loopback" && isLoopbackHost(parsed.hostname);
}

export function describeUrlScope(scope: UrlScope): string {
  switch (scope) {
    case "any":
      return "HTTP and HTTPS pages only";
    case "loopback":
      return "HTTPS pages and http:// on localhost only";
    default:
      return "HTTPS pages only";
  }
}

export async function getAllowedOrigins(): Promise<string[]> {
  const config = await getConfig();
  return config.allowedOrigins || [];
}


export async function setAllowedOrigins(origins: string[]): Promise<void> {
  const config = await readConfig();
  config.allowedOrigins = origins;
  await saveConfig(config);
}


export async function isOriginAllowed(url: string | undefined): Promise<boolean> {
  if (!url) {
    return false;
  }
  try {
    const origin = new URL(url).origin;
    const origins = await getAllowedOrigins();
    return origins.includes(origin);
  } catch (error) {
    console.error(`Error checking origin in allow list: ${error}`);
    return false;
  }
}

/**
 * Gets the domain deny list
 * @returns A Promise that resolves with the domain deny list
 */
export async function getDomainDenyList(): Promise<string[]> {
  const config = await getConfig();
  return config.domainDenyList || [];
}

/**
 * Sets the domain deny list
 * @param domains Array of domains to deny
 * @returns A Promise that resolves when the setting is saved
 */
export async function setDomainDenyList(domains: string[]): Promise<void> {
  const config = await readConfig();
  config.domainDenyList = domains;
  await saveConfig(config);
}

/**
 * Checks if a domain is in the deny list
 * @param url The URL to check
 * @returns A Promise that resolves with true if the domain is in the deny list, false otherwise
 */
export async function isDomainInDenyList(url: string): Promise<boolean> {
  try {
    // Extract the domain from the URL
    const urlObj = new URL(url);
    const domain = urlObj.hostname;
    
    // Get the deny list
    const denyList = await getDomainDenyList();
    
    // Check if the domain is in the deny list
    return denyList.some(deniedDomain => 
      domain.toLowerCase() === deniedDomain.toLowerCase() || 
      domain.toLowerCase().endsWith(`.${deniedDomain.toLowerCase()}`)
    );
  } catch (error) {
    console.error(`Error checking domain in deny list: ${error}`);
    // If there's an error parsing the URL, return false
    return false;
  }
}

/**
 * Gets the WebSocket ports list
 * @returns A Promise that resolves with the ports list
 */
export async function getPorts(): Promise<number[]> {
  const config = await getConfig();
  return config.ports || [DEFAULT_WS_PORT];
}

/**
 * Sets the WebSocket ports list
 * @param ports Array of port numbers
 * @returns A Promise that resolves when the setting is saved
 */
export async function setPorts(ports: number[]): Promise<void> {
  const config = await readConfig();
  config.ports = ports;
  await saveConfig(config);
}

export const MAX_SPARE_PORTS = PORT_SCAN_RANGE - 1;

export function probedPorts(fixedPorts: number[], disabledPorts: number[]): number[] {
  const spareBase = Math.max(...fixedPorts) + 1;
  const ports = new Set(fixedPorts);
  for (let port = spareBase; port < spareBase + MAX_SPARE_PORTS; port++) {
    ports.add(port);
  }
  return [...ports].filter((port) => !disabledPorts.includes(port));
}

/**
 * Adds an entry to the audit log
 * @param entry The audit log entry to add
 * @returns A Promise that resolves when the entry is saved
 */
let auditLogWrites: Promise<void> = Promise.resolve();

export function addAuditLogEntry(entry: AuditLogEntry): Promise<void> {
  const write = auditLogWrites.then(async () => {
    const auditLog = [entry, ...(await getAuditLog())].slice(0, AUDIT_LOG_SIZE_LIMIT);
    await browser.storage.local.set({ [AUDIT_LOG_KEY]: auditLog });
  });
  auditLogWrites = write.catch(() => undefined);
  return write;
}

/**
 * Gets the audit log entries
 * @returns A Promise that resolves with the audit log entries
 */
export async function getAuditLog(): Promise<AuditLogEntry[]> {
  const stored = await browser.storage.local.get(AUDIT_LOG_KEY);
  const auditLog = stored[AUDIT_LOG_KEY] as AuditLogEntry[] | undefined;
  if (auditLog) {
    return auditLog;
  }
  const config = await getConfig();
  return config.auditLog || [];
}

/**
 * Clears the audit log
 * @returns A Promise that resolves when the audit log is cleared
 */
export function clearAuditLog(): Promise<void> {
  const clear = auditLogWrites.then(async () => {
    await browser.storage.local.set({ [AUDIT_LOG_KEY]: [] });
    const config = await readConfig();
    if (config.auditLog) {
      delete config.auditLog;
      await saveConfig(config);
    }
  });
  auditLogWrites = clear.catch(() => undefined);
  return clear;
}

/**
 * Gets the tool name by tool ID
 * @param toolId The tool ID to look up
 * @returns The tool name or the tool ID if not found
 */
export function getToolNameById(toolId: string): string {
  const tool = AVAILABLE_TOOLS.find(t => t.id === toolId);
  return tool ? t(tool.nameKey) : toolId;
}
