import { WebsocketClient } from "./client";
import { MessageHandler } from "./message-handler";
import type { PageEventError } from "./message-handler";
import { SessionRegistry } from "./session-channel";
import type { ExtensionConfig } from "./extension-config";
import {
  COMMAND_TO_TOOL_ID,
  clearAuditLog,
  generateSecret,
  getAllToolSettings,
  getConfig,
  getAllowedOrigins,
  getDisabledPorts,
  getDomainDenyList,
  getPermissionMode,
  getPorts,
  isAuroraEnabled,
  isBadgeEnabled,
  isBackgroundMode,
  getTabOpenPolicy,
  getAgentWindowDisplay,
  getContainerChoice,
  DEFAULT_COOKIE_STORE,
  isHiddenElementsIncluded,
  getUrlScope,
  isFocusEnabled,
  isMarkEnabled,
  migrateLeadMs,
  isToolEnabled,
  isToolEnabledIn,
  isDomainInDenyList,
  isOriginAllowed,
  setAuroraEnabled,
  setBadgeEnabled,
  setBackgroundMode,
  setTabOpenPolicy,
  setAgentWindowDisplay,
  setContainerChoice,
  setHiddenElementsIncluded,
  getOutlineBoxDepth,
  setOutlineBoxDepth,
  getOutlineCharThreshold,
  setOutlineCharThreshold,
  getOutlineElementThreshold,
  setOutlineElementThreshold,
  setUrlScope,
  setAllowedOrigins,
  setDomainDenyList,
  setFocusEnabled,
  setMarkEnabled,
  setPermissionMode,
  setPortEnabled,
  setPorts,
  setToolEnabled,
  isConsoleCaptureEnabled,
  getConsoleCaptureLevel,
  setConsoleCapture,
  setConsoleCaptureLevel,
  getStoredImageLimitMb,
  setImageLimitMb,
  getOverlayTimings,
  setOverlayTimings,
  OVERLAY_TIMING_LIMITS,
  probedPorts,
} from "./extension-config";
import {
  grantTabAuthorization,
  hasTabAuthorization,
  revokeTabAuthorization,
  showAuthorizationGrantedFeedback,
} from "./tab-authorization";
import { hasAllUrlsPermission } from "./tab-access";
import { isPageEventMessage, recordPageEvent } from "./page-events";
import { setNetworkLogEnabled } from "./network-log";
import type { PageEventMessage } from "./page-events";
import type {
  ActiveTabStatus,
  PopupRequest,
  PopupStatus,
} from "./popup-messages";

const UNSCRIPTABLE_SCHEME = /^(about|moz-extension|chrome|resource|view-source|data|file):/i;

const NETWORK_TOOL_ID = COMMAND_TO_TOOL_ID["get-network-requests"];

isToolEnabled(NETWORK_TOOL_ID).then(setNetworkLogEnabled, () => setNetworkLogEnabled(true));

interface ConnectionSlot {
  port: number;
  role: "fixed" | "spare";
  client: WebsocketClient;
}

const slots: ConnectionSlot[] = [];
const sessions = new SessionRegistry((channel) => new MessageHandler(channel));

let activeSecret = "";

// An overlay is injected DOM: it does not read storage again on its own, so a look the user
// just changed would otherwise stay stale until the next command arrives.
let overlayLook = "";

function overlayLookOf(config: ExtensionConfig | undefined): string {
  if (!config) {
    return "";
  }
  return JSON.stringify([
    config.highlightEnabled,
    config.auroraEnabled,
    config.focusEnabled,
    config.markEnabled,
    config.badgeEnabled,
    config.overlayColors,
    config.overlayTimings,
  ]);
}

async function refreshOverlays(): Promise<void> {
  for (const handler of sessions.handlers()) {
    await handler.refreshOverlays();
  }
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.config) {
    return;
  }
  const before = changes.config.oldValue as ExtensionConfig | undefined;
  const after = changes.config.newValue as ExtensionConfig;
  setNetworkLogEnabled(isToolEnabledIn(after, NETWORK_TOOL_ID));
  if (after.outlineBoxDepth !== before?.outlineBoxDepth) {
    for (const handler of sessions.handlers()) {
      handler.redrawOutlines().catch((error) => {
        console.error("Could not redraw the page regions:", error);
      });
    }
  }
  const look = overlayLookOf(after);
  if (look === overlayLook) {
    return;
  }
  overlayLook = look;
  refreshOverlays().catch((error) => {
    console.error("Could not apply the new overlay look:", error);
  });
});

function openSlot(port: number, role: ConnectionSlot["role"], secret: string) {
  const wsClient = new WebsocketClient(port, secret);

  slots.push({ port, role, client: wsClient });
  wsClient.connect();

  wsClient.addCloseListener(() => {
    sessions.connectionClosed(wsClient);
    void syncSlotsFromConfig(secret);
  });

  wsClient.addSessionsListener((open) => sessions.sync(wsClient, open));

  wsClient.addMessageListener(async (message) => {
    console.log("Message from server:", message);
    const { channel, handler } = sessions.forCommand(wsClient, message);

    try {
      await handler.handleDecodedMessage(message);
    } catch (error) {
      console.error("Error handling message:", error);
      if (error instanceof Error) {
        await channel.sendErrorToServer(
          message.correlationId,
          error.message,
          error as PageEventError
        );
      }
    }
  });
}

function syncSlots(
  fixedPorts: number[],
  disabledPorts: number[],
  secret: string
) {
  const isDisabled = (port: number) => disabledPorts.includes(port);
  const wanted = probedPorts(fixedPorts, disabledPorts);

  for (const port of wanted) {
    if (!slots.some((slot) => slot.port === port)) {
      openSlot(port, fixedPorts.includes(port) ? "fixed" : "spare", secret);
    }
  }

  for (const slot of [...slots]) {
    const isRetired =
      slot.role === "spare" &&
      !wanted.includes(slot.port) &&
      !slot.client.isConnected();
    // A port switched off in the popup is dropped even while a session holds it: that is the
    // point of the button.
    if (isRetired || isDisabled(slot.port)) {
      // Before disconnect(), whose close listener would give these sessions the grace period.
      if (isDisabled(slot.port)) {
        sessions.endSessionsOf(slot.client);
      }
      slot.client.disconnect();
      slots.splice(slots.indexOf(slot), 1);
    }
  }
}

async function syncSlotsFromConfig(secret: string) {
  syncSlots(await getPorts(), await getDisabledPorts(), secret);
}

async function enablePorts(ports: number[]) {
  for (const port of ports) {
    await setPortEnabled(port, true);
  }
}

// Firefox drops the activeTab grant as soon as the tab navigates or closes, so the tracked
// consent has to follow it.
function initTabAuthorizationTracking() {
  browser.tabs.onUpdated.addListener(
    (tabId) => {
      revokeTabAuthorization(tabId);
    },
    { properties: ["url"] }
  );

  browser.tabs.onRemoved.addListener((tabId) => {
    revokeTabAuthorization(tabId);
  });
}

function describeMissingTab(): ActiveTabStatus {
  return {
    id: null,
    title: "",
    url: "",
    origin: null,
    authorized: false,
    originAllowed: false,
    denied: false,
    scriptable: false,
    cookieStoreId: null,
  };
}

async function describeActiveTab(): Promise<ActiveTabStatus> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    return describeMissingTab();
  }

  const url = tab.url ?? "";
  let origin: string | null = null;
  try {
    const parsed = new URL(url).origin;
    origin = parsed === "null" ? null : parsed;
  } catch (error) {
    origin = null;
  }

  return {
    id: tab.id,
    title: tab.title ?? "",
    url,
    origin,
    authorized: hasTabAuthorization(tab.id, tab.url),
    originAllowed: await isOriginAllowed(url),
    denied: url.length > 0 && (await isDomainInDenyList(url)),
    scriptable: url.length > 0 && !UNSCRIPTABLE_SCHEME.test(url),
    cookieStoreId: tab.cookieStoreId ?? null,
  };
}

async function listKnownContainers(pinned?: string): Promise<string[]> {
  const seen = new Set<string>();
  if (pinned && pinned !== DEFAULT_COOKIE_STORE) {
    seen.add(pinned);
  }
  try {
    for (const tab of await browser.tabs.query({})) {
      const id = tab.cookieStoreId;
      if (id && id !== "firefox-default" && id !== "firefox-private") {
        seen.add(id);
      }
    }
  } catch (error) {
    console.error("Could not list the open tabs' containers:", error);
  }
  return [DEFAULT_COOKIE_STORE, ...[...seen].sort()];
}

async function buildStatus(): Promise<PopupStatus> {
  const container = await getContainerChoice();
  const disabledPorts = await getDisabledPorts();
  const ports = await getPorts();
  const shown = slots.filter(
    (slot) => slot.role === "fixed" || slot.client.isConnected()
  );
  const live = shown.map((slot) => ({
    port: slot.port,
    role: slot.role,
    connected: slot.client.isConnected(),
    disabled: false,
    lastConnectedAt: slot.client.getLastConnectedAt(),
    sessions: sessions.countOf(slot.client),
  }));
  // A switched-off port has no slot behind it, so the popup would lose the row it needs to
  // switch it back on.
  const off = disabledPorts
    .filter((port) => !slots.some((slot) => slot.port === port))
    .map((port) => ({
      port,
      role: ports.includes(port) ? ("fixed" as const) : ("spare" as const),
      connected: false,
      disabled: true,
      lastConnectedAt: null,
      sessions: 0,
    }));

  return {
    connections: [...live, ...off].sort((a, b) => a.port - b.port),
    sessionCount: live
      .filter((connection) => connection.connected)
      .reduce((count, connection) => count + connection.sessions, 0),
    basePort: ports[0] ?? null,
    permissionMode: await getPermissionMode(),
    toolSettings: await getAllToolSettings(),
    auroraEnabled: await isAuroraEnabled(),
    focusEnabled: await isFocusEnabled(),
    markEnabled: await isMarkEnabled(),
    badgeEnabled: await isBadgeEnabled(),
    domainDenyList: await getDomainDenyList(),
    allowedOrigins: await getAllowedOrigins(),
    container,
    containers: await listKnownContainers(container.cookieStoreId),
    backgroundMode: await isBackgroundMode(),
    tabOpenPolicy: await getTabOpenPolicy(),
    agentWindowDisplay: await getAgentWindowDisplay(),
    includeHidden: await isHiddenElementsIncluded(),
    outlineBoxDepth: await getOutlineBoxDepth(),
    outlineCharThreshold: await getOutlineCharThreshold(),
    outlineElementThreshold: await getOutlineElementThreshold(),
    holdSeconds: (await getOverlayTimings()).holdReleaseMs / 1000,
    consoleCapture: await isConsoleCaptureEnabled(),
    consoleLevel: await getConsoleCaptureLevel(),
    imageLimitMb: await getStoredImageLimitMb(),
    urlScope: await getUrlScope(),
    allUrlsGranted: await hasAllUrlsPermission(),
    activeTab: await describeActiveTab(),
  };
}

async function handlePopupRequest(request: PopupRequest): Promise<PopupStatus> {
  switch (request.kind) {
    case "get-status":
      break;
    case "set-tool":
      await setToolEnabled(request.toolId, request.enabled);
      break;
    case "set-permission-mode":
      await setPermissionMode(request.mode);
      break;
    case "set-aurora":
      await setAuroraEnabled(request.enabled);
      break;
    case "set-focus":
      await setFocusEnabled(request.enabled);
      break;
    case "set-mark":
      await setMarkEnabled(request.enabled);
      break;
    case "set-badge":
      await setBadgeEnabled(request.enabled);
      break;
    case "set-base-port":
      await setPorts([request.port]);
      await syncSlotsFromConfig(activeSecret);
      break;
    case "set-port-enabled":
      if (request.enabled) {
        await enablePorts([request.port]);
      } else {
        await setPortEnabled(request.port, false);
      }
      await syncSlotsFromConfig(activeSecret);
      break;
    case "set-all-ports-enabled":
      if (request.enabled) {
        await enablePorts(await getDisabledPorts());
      } else {
        const ports = new Set([
          ...(await getPorts()),
          ...slots.map((slot) => slot.port),
        ]);
        for (const port of ports) {
          await setPortEnabled(port, false);
        }
      }
      await syncSlotsFromConfig(activeSecret);
      break;
    case "set-container-policy":
      await setContainerChoice({
        policy: request.policy,
        cookieStoreId: request.cookieStoreId,
      });
      break;
    case "set-background-mode":
      await setBackgroundMode(request.enabled);
      break;
    case "set-tab-open-policy":
      await setTabOpenPolicy(request.policy);
      break;
    case "set-agent-window-display":
      await setAgentWindowDisplay(request.display);
      break;
    case "set-url-scope":
      await setUrlScope(request.scope);
      break;
    case "set-include-hidden":
      await setHiddenElementsIncluded(request.enabled);
      break;
    case "set-outline-depth":
      await setOutlineBoxDepth(request.depth);
      break;
    case "set-outline-chars":
      await setOutlineCharThreshold(request.chars);
      break;
    case "set-outline-elements":
      await setOutlineElementThreshold(request.elements);
      break;
    case "set-hold-seconds": {
      const limits = OVERLAY_TIMING_LIMITS.holdReleaseMs;
      const holdReleaseMs = Math.min(
        limits.max,
        Math.max(limits.min, Math.round(request.seconds * 1000))
      );
      await setOverlayTimings({ holdReleaseMs });
      break;
    }
    case "set-console-capture":
      await setConsoleCapture(request.enabled);
      break;
    case "set-console-level":
      await setConsoleCaptureLevel(request.level);
      break;
    case "set-image-limit":
      await setImageLimitMb(request.megabytes);
      break;
    case "set-domain-deny-list":
      await setDomainDenyList(request.domains);
      break;
    case "set-allowed-origins":
      await setAllowedOrigins(request.origins);
      break;
    case "authorize-tab": {
      const tab = await browser.tabs.get(request.tabId);
      grantTabAuthorization(request.tabId, tab.url);
      await showAuthorizationGrantedFeedback(request.tabId);
      break;
    }
    case "revoke-tab":
      revokeTabAuthorization(request.tabId);
      break;
    case "clear-audit-log":
      await clearAuditLog();
      break;
    default: {
      const exhaustiveCheck: never = request;
      console.error("Unknown popup request:", exhaustiveCheck);
    }
  }

  return buildStatus();
}

function initPopupChannel() {
  browser.runtime.onMessage.addListener(
    (message: PopupRequest | PageEventMessage, sender) => {
      if (isPageEventMessage(message)) {
        if (sender.tab?.id !== undefined) {
          recordPageEvent(
            sender.tab.id,
            message.channel,
            message.text,
            message.id
          );
        }
        // The answer is the guard's only proof that the report survived its document.
        return Promise.resolve(true);
      }
      return handlePopupRequest(message);
    }
  );
}

async function initExtension() {
  await migrateLeadMs();
  let config = await getConfig();
  if (!config.secret) {
    console.log("No secret found, generating new one");
    await generateSecret();
    // Open the options page to allow the user to view the config:
    await browser.runtime.openOptionsPage();
    config = await getConfig();
  }
  return config;
}

initExtension()
  .then((config) => {
    const secret = config.secret;

    if (!secret) {
      console.error("Secret not found in storage - reinstall extension");
      return;
    }
    if (config.ports.length === 0) {
      console.error("No ports configured in extension config");
      return;
    }
    activeSecret = secret;
    void syncSlotsFromConfig(secret);

    initTabAuthorizationTracking();
    initPopupChannel();
    console.log("Browser extension initialized");
  })
  .catch((error) => {
    console.error("Error initializing extension:", error);
  });
