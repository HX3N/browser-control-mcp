import type {
  CaptureScreenshotServerMessage,
  ClickElementServerMessage,
  FindHighlightServerMessage,
  NavigateTabServerMessage,
  ElementTarget,
  ExtensionMessage,
  ExecuteJsServerMessage,
  FetchMediaServerMessage,
  GetNetworkRequestsServerMessage,
  GetPageMediaServerMessage,
  HoverElementServerMessage,
  DragElementServerMessage,
  DownloadFileServerMessage,
  UploadChunkServerMessage,
  ReadPageServerMessage,
  PressKeyServerMessage,
  ResizeWindowServerMessage,
  ScrollPageServerMessage,
  SelectOptionServerMessage,
  ServerMessageRequest,
  TypeTextServerMessage,
  UploadFilesServerMessage,
  ViewportRegion,
  WaitForPageServerMessage,
  InteractionResultExtensionMessage,
  PageRegion,
} from "@browser-control-mcp/common";
import {
  CAPTURE,
  FIND_MATCHES,
  READ_ELEMENTS_DEFAULT,
  TEXT_SETTLE_MS,
  WAIT_TIMEOUT_MS,
} from "@browser-control-mcp/common/limits";
import type { SessionChannel } from "./session-channel";
import { t } from "./i18n";
import {
  isCommandAllowed,
  isDomainInDenyList,
  COMMAND_TO_TOOL_ID,
  getToolNameById,
  addAuditLogEntry,
  isAuroraEnabled,
  isBadgeEnabled,
  isFocusEnabled,
  getOutlineBoxDepth,
  getOutlineCharThreshold,
  getOutlineElementThreshold,
  isMarkEnabled,
  getContainerChoice,
  isHiddenElementsIncluded,
  getOverlayColors,
  getOverlayTimings,
  isBackgroundMode,
  getTabOpenPolicy,
  getAgentWindowDisplay,
  getUrlScope,
  isUrlInScope,
  describeUrlScope,
  isConsoleCaptureEnabled,
  getConsoleCaptureLevel,
  getImageLimitBytes,
} from "./extension-config";
import { ensureTabAccess } from "./tab-access";
import {
  DetachedFrame,
  listDetachedFrames,
  parseFrameRef,
  stampFrameRef,
  TOP_FRAME_ID,
} from "./frames";
import { formatScript } from "./format-script";
import {
  buildSnapshotCode,
  formatPageItems,
  PageElementItem,
  PageReadResult,
} from "./page-snapshot";
import {
  isElementTargeted,
  LIB_INSTALL_CODE,
  needsOf,
  RESOLVER_PRELUDE,
  targetLiteral,
} from "./injected-common";
import {
  buildDownloadUrlCode,
  buildUploadChunkCode,
  buildInPageNavigateCode,
  buildInPageNavigationCheckCode,
  InPageNavigationCheck,
  InPageNavigationStart,
} from "./interaction-scripts";
import {
  buildAttachOverlayCode,
  buildRestOverlayCode,
  buildConcealOverlayCode,
  buildDetachOverlayCode,
  buildOutlineOverlayCode,
  buildReclaimTabMarkCode,
  buildRevealOverlayCode,
  buildScriptResultOverlayCode,
  OutlineRegionMark,
  OverlayResult,
  OverlayState,
  OVERLAY_INSTALL_CODE,
} from "./highlight-overlay";
import {
  DIALOG_GUARD_PROBE,
  buildDialogGuardCode,
  registerDialogGuard,
  unregisterDialogGuard,
} from "./dialog-guard";
import type { ConsoleLevel } from "./dialog-guard";
import {
  awaitTextChange,
  drainPageEvents,
  forgetPageEvents,
  noteCommittedDocument,
  recordPageEvent,
  resolveTextWait,
  TextWaitOutcome,
  takeUnguardedDocuments,
} from "./page-events";
import { forgetNetworkLog, readNetworkLog } from "./network-log";
import {
  buildClickCode,
  buildElementBoxCode,
  buildExecuteJsCode,
  buildFrameBoxCode,
  buildHoverCode,
  buildDragCode,
  buildFindCode,
  FindMatchResult,
  buildMediaFetchCode,
  buildMediaListCode,
  MediaFetchResult,
  MediaListResult,
  buildPressKeyCode,
  buildQuietProbeCode,
  QuietProbeResult,
  buildRegionBoxCode,
  buildScrollCode,
  buildSelectOptionCode,
  buildTextResultCode,
  buildTextWatchCode,
  buildTypeCode,
  buildUploadFilesCode,
  buildWaitProbeCode,
  ElementBoxResult,
  InteractionScriptResult,
  TextWatchOutcome,
  TextWatchResult,
  WaitProbeResult,
} from "./interaction-scripts";

// Time to let a newly foregrounded tab paint before capturing it
const TAB_PAINT_DELAY_MS = 250;

const SCRIPT_STALL_MS = 3000;
// Reads and page-supplied code can be slow without being frozen, but this still has to answer
// inside the server's own response budget for those commands, which is 15 seconds.
const LONG_SCRIPT_STALL_MS = 10_000;
const SCRIPT_STALLED = "__bcm_script_stalled__";
const STALL_PROBE_MS = 1500;

class StalledPageError extends Error {}

export interface PageEventError extends Error {
  dialogs?: string[];
  consoleMessages?: string[];
}
const SCROLL_SETTLE_MS = 150;
const BLANK_URL = "about:blank";

const idleStatus = () => t("overlayIdle");

const NAVIGATION_COMMIT_CAP_MS = 10_000;
const NAVIGATION_QUIET_MS = 800;
const NAVIGATION_QUIET_CAP_MS = 3_000;
const HISTORY_MOVE_GRACE_MS = 1_000;
const IN_PAGE_ROUTE_POLL_MS = 250;
const IN_PAGE_ROUTE_WAIT_MS = 1_500;
const MARK_RECLAIM_GAP_MS = 2_000;
const MARK_ICON_PREFIX = "data:image/svg+xml";

interface CommitWatch {
  done: Promise<boolean>;
  committed: () => boolean;
  cancel: () => void;
}

const MAX_PAGE_TEXT_LENGTH = 50_000;
const MAX_NARROWED_TEXT_LENGTH = 20_000;
const MAX_SCRIPT_RESULT_LENGTH = 20_000;
const SLICE_OVERLAP_PX = 80;
// A fetch spends real network time, so it gets a longer leash than an in-page script.
const MEDIA_FETCH_STALL_MS = 60_000;
const DOWNLOAD_WAIT_MS = 60_000;
// Decoding a chunk is real work, not a frozen page, so the deadlock timer has to clear it.
const UPLOAD_SCRIPT_STALL_MS = 30_000;
const MEDIA_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);
const WAIT_POLL_INTERVAL_MS = 200;
const WAIT_WATCH_SLICE_MS = 5000;
const MAX_ADDED_TEXT_LENGTH = 20_000;
// Zen hands a new tab the container of the tab in front when tabs.create names none, so the
// default container has to be named outright to be reached.

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const origin = new URL(a).origin;
    return origin !== "null" && origin === new URL(b).origin;
  } catch (error) {
    return false;
  }
}

interface OverlayExtras {
  drop?: ElementTarget;
  detail?: string;
  scriptLabel?: string;
  resting?: boolean;
  swipe?: string;
  frameId?: number;
}

function formatForOverlay(code: string): string {
  try {
    return formatScript(code) || code;
  } catch (error) {
    return code;
  }
}

function buildTargetProbeCode(target: ElementTarget): string {
  return `(function () {
${RESOLVER_PRELUDE}
  try { return !!__bcmResolve(${targetLiteral(target)}); } catch (err) { return false; }
})();`;
}

function stampFramePage(page: PageReadResult, frameId: number): void {
  for (const item of page.items) {
    if (item.kind === "element") {
      item.ref = stampFrameRef(item.ref, frameId);
    }
  }
  for (const region of page.outline ?? []) {
    region.ref = stampFrameRef(region.ref, frameId);
  }
}

function frameHeading(frame: DetachedFrame): string {
  try {
    const url = new URL(frame.url);
    return `frame ${url.host}${url.pathname}`;
  } catch (error) {
    return `frame ${frame.url || frame.frameId}`;
  }
}

function hiddenLast(frames: DetachedFrame[]): DetachedFrame[] {
  return [...frames].sort((a, b) => Number(!!a.hidden) - Number(!!b.hidden));
}

// Applied to the answer of a frame that is not shown: its document judges itself as if it were.
function hideFramePage(page: PageReadResult, includeHidden: boolean): void {
  page.items = includeHidden
    ? page.items
        .filter((item): item is PageElementItem => item.kind === "element")
        .map((item) => ({ ...item, hidden: true, level: undefined }))
    : [];
  page.hiddenElements = page.totalElements;
  page.listedElements = includeHidden ? page.listedElements : 0;
  page.elementsTruncated = includeHidden && page.elementsTruncated;
  page.hiddenTextChars = 0;
  page.collapsed = [];
}

function hideFrameMedia(media: MediaListResult, includeHidden: boolean): void {
  media.hiddenItems = includeHidden ? media.totalItems : media.totalItems + media.hiddenItems;
  media.totalItems = includeHidden ? media.totalItems : 0;
  media.items = includeHidden ? media.items.map((item) => ({ ...item, hidden: true })) : [];
  media.isTruncated = includeHidden && media.isTruncated;
}

function elementTargetOf(target: ElementTarget): ElementTarget | undefined {
  if (!target.ref && !target.selector) {
    return undefined;
  }
  return { ref: target.ref, selector: target.selector, index: target.index };
}

export class MessageHandler {
  private client: SessionChannel;
  private claimedTabs: Map<number, ReturnType<typeof setTimeout>> = new Map();
  private openedTabs: Set<number> = new Set();
  private textBaselines: Map<number, Map<string, string>> = new Map();
  private behindTabsNoticed: Set<number> = new Set();
  private knownMediaUrls: Map<number, Set<string>> = new Map();
  private lastMarkReclaim: Map<number, number> = new Map();
  private shownOutlines: Map<number, PageRegion[]> = new Map();
  private commitWaits: Map<number, (committed: boolean) => void> = new Map();
  private frameByRequest: WeakMap<object, number> = new WeakMap();
  private tabByRequest: WeakMap<object, Promise<browser.tabs.Tab>> = new WeakMap();
  private attendedTabId: number | undefined;
  private busyTabs: Map<number, number> = new Map();

  private readonly onTabRemoved = (tabId: number) => {
    this.forgetTab(tabId);
  };

  // A page that calls alert() while loading freezes before any command arrives, and no API can
  // answer a dialog that is already open: the guard has to be in before the document runs a line.
  private readonly onNavigationCommitted = (details: {
    frameId: number;
    tabId: number;
    url: string;
  }) => {
    if (details.frameId !== 0) {
      return;
    }
    this.knownMediaUrls.delete(details.tabId);
    this.textBaselines.delete(details.tabId);
    resolveTextWait(details.tabId, "navigated");
    // A tab opened by openUrl parks on about:blank first; that commit is the parking, not the page.
    if (details.url !== BLANK_URL) {
      this.commitWaits.get(details.tabId)?.(true);
    }
    if (!this.isGuarded(details.tabId)) {
      return;
    }
    if (details.url && details.url !== BLANK_URL) {
      noteCommittedDocument(details.tabId, details.url);
    }
    this.guardDialogs(details.tabId, "document_start").catch(() => undefined);
  };

  // The overlay is injected DOM, so a navigation wipes it and nothing puts it back on its own.
  private readonly onTabUpdated = (
    tabId: number,
    changeInfo: { status?: string; favIconUrl?: string }
  ) => {
    if (!this.claimedTabs.has(tabId)) {
      return;
    }
    if (changeInfo.status === "complete") {
      void this.redrawOverlay(tabId);
    } else if (
      // The browser fetches /favicon.ico on its own after the load, which changes no DOM.
      changeInfo.favIconUrl &&
      !changeInfo.favIconUrl.startsWith(MARK_ICON_PREFIX)
    ) {
      void this.reclaimTabMark(tabId);
    }
  };

  constructor(client: SessionChannel) {
    this.client = client;
    browser.tabs.onRemoved.addListener(this.onTabRemoved);
    browser.webNavigation.onCommitted.addListener(this.onNavigationCommitted);
    browser.tabs.onUpdated.addListener(this.onTabUpdated, {
      properties: ["status", "favIconUrl"],
    });
  }

  public dispose(): void {
    browser.tabs.onRemoved.removeListener(this.onTabRemoved);
    browser.webNavigation.onCommitted.removeListener(this.onNavigationCommitted);
    browser.tabs.onUpdated.removeListener(this.onTabUpdated);
  }

  private async consoleLevel(): Promise<ConsoleLevel> {
    return (await isConsoleCaptureEnabled())
      ? await getConsoleCaptureLevel()
      : "off";
  }

  private async redrawOverlay(tabId: number): Promise<void> {
    try {
      await this.guardDialogs(tabId);
      await this.attachOverlay(tabId, "idle", idleStatus());
    } catch (error) {
      console.error("Could not redraw the overlay on tab", tabId, error);
    }
  }

  private async reclaimTabMark(tabId: number): Promise<void> {
    const now = Date.now();
    if (now - (this.lastMarkReclaim.get(tabId) ?? 0) < MARK_RECLAIM_GAP_MS) {
      return;
    }
    this.lastMarkReclaim.set(tabId, now);
    try {
      await this.runScript(tabId, { code: buildReclaimTabMarkCode() });
    } catch (error) {
      console.error("Could not reclaim the tab mark on tab", tabId, error);
    }
  }

  public async handleDecodedMessage(req: ServerMessageRequest): Promise<void> {
    const tabId = "tabId" in req ? req.tabId : undefined;
    if (tabId !== undefined) {
      this.busyTabs.set(tabId, (this.busyTabs.get(tabId) ?? 0) + 1);
    }
    try {
      await this.dispatch(req);
    } catch (error) {
      // sendResource is what drains these on the way out, and a failure never reaches it.
      if (error instanceof Error && "tabId" in req) {
        const seen = drainPageEvents(req.tabId);
        if (seen.dialogs.length > 0) {
          (error as PageEventError).dialogs = seen.dialogs;
        }
        if (seen.console.length > 0) {
          (error as PageEventError).consoleMessages = seen.console;
        }
      }
      throw error;
    } finally {
      if (tabId !== undefined) {
        const left = (this.busyTabs.get(tabId) ?? 1) - 1;
        if (left > 0) {
          this.busyTabs.set(tabId, left);
        } else {
          this.busyTabs.delete(tabId);
          if (tabId !== this.attendedTabId && this.claimedTabs.has(tabId)) {
            await this.restOverlay(tabId);
          }
        }
      }
    }
  }

  private async dispatch(req: ServerMessageRequest): Promise<void> {
    const isAllowed =
      (await isCommandAllowed(req.cmd)) ||
      (req.cmd === "resize-window" && (await this.isOwnPopupWindow(req.tabId)));
    if (!isAllowed) {
      const toolId = COMMAND_TO_TOOL_ID[req.cmd];
      throw new Error(
        `Command '${req.cmd}' is disabled in extension settings: '${getToolNameById(toolId)}' in the extension popup is off.`
      );
    }

    if ("expectedOrigin" in req && req.expectedOrigin && "tabId" in req) {
      await this.ensureExpectedOrigin(req, req.expectedOrigin);
    }

    this.routeFrames(req);

    this.addAuditLogForReq(req).catch((error) => {
      console.error("Failed to add audit log entry:", error);
    });

    switch (req.cmd) {
      case "open-tab":
        await this.openUrl(req.correlationId, req.url, req.cookieStoreId, req.newWindow);
        break;
      case "navigate-tab":
        await this.navigateTab(req);
        break;
      case "close-tabs":
        await this.closeTabs(req.correlationId, req.tabIds);
        break;
      case "get-tab-list":
        await this.sendTabs(req.correlationId);
        break;
      case "get-browser-recent-history":
        await this.sendRecentHistory(req.correlationId, req.searchQuery);
        break;
      case "read-page":
        await this.sendPage(req);
        break;
      case "find-highlight":
        await this.findAndHighlightText(req);
        break;
      case "capture-screenshot":
        await this.captureScreenshot(req);
        break;
      case "get-media":
        await this.sendPageMedia(req);
        break;
      case "fetch-media":
        await this.fetchMedia(req);
        break;
      case "click-element":
        await this.clickElement(req);
        break;
      case "hover-element":
        await this.hoverElement(req);
        break;
      case "drag-element":
        await this.dragElement(req);
        break;
      case "upload-files":
        await this.uploadFiles(req);
        break;
      case "upload-chunk":
        await this.stageUploadChunk(req);
        break;
      case "download-file":
        await this.downloadFile(req);
        break;
      case "resize-window":
        await this.resizeWindow(req);
        break;
      case "get-network-requests":
        await this.sendNetworkRequests(req);
        break;
      case "type-text":
        await this.typeText(req);
        break;
      case "press-key":
        await this.pressKey(req);
        break;
      case "scroll-page":
        await this.scrollPage(req);
        break;
      case "select-option":
        await this.selectOption(req);
        break;
      case "execute-js":
        await this.executeJs(req);
        break;
      case "wait-for-page":
        await this.waitForPage(req);
        break;
      default:
        const _exhaustiveCheck: never = req;
        console.error("Invalid message received:", req);
    }
  }

  private async addAuditLogForReq(req: ServerMessageRequest) {
    // Get the URL in context (either from param or from the tab)
    let contextUrl: string | undefined;
    if ("url" in req && req.url) {
      contextUrl = req.url;
    }
    if ("tabId" in req) {
      try {
        const tab = await this.tabOf(req);
        contextUrl = tab.url;
      } catch (error) {
        console.error("Failed to get tab URL for audit log:", error);
      }
    }

    const toolId = COMMAND_TO_TOOL_ID[req.cmd];
    const auditEntry = {
      toolId,
      command: req.cmd,
      timestamp: Date.now(),
      url: contextUrl
    };
    
    await addAuditLogEntry(auditEntry);
  }

  private async ensureUrlInScope(url: string): Promise<void> {
    const scope = await getUrlScope();
    if (!isUrlInScope(url, scope)) {
      console.error("URL out of scope:", url);
      throw new Error(
        `Refused to open ${url}: the extension is set to open ${describeUrlScope(
          scope
        )} ("Allowed addresses" in the popup).`
      );
    }
  }

  private async ensureExpectedOrigin(
    req: { tabId: number },
    expected: string
  ): Promise<void> {
    const tabId = req.tabId;
    const tab = await this.tabOf(req);
    await ensureTabAccess(tab);
    if (tab.url && sameOrigin(tab.url, expected)) {
      return;
    }
    throw new Error(
      `Tab ${tabId} is on ${tab.url ?? "a page with no address"}, not on ${expected}. ` +
        `The page moved after it was read, so its refs no longer describe what is on screen. ` +
        `Read the tab again and retry against what it shows now.`
    );
  }

  private async openUrl(
    correlationId: string,
    url: string,
    requested?: string,
    newWindow?: boolean
  ): Promise<void> {
    const policy = await getTabOpenPolicy();
    const ownWindow = policy === "agent-window" || (policy === "autonomous" && newWindow === true);
    await this.ensureUrlInScope(url);

    if (await isDomainInDenyList(url)) {
      throw new Error("Domain in user defined deny list");
    }

    // contentScripts.register resolves in the parent process before the content processes have
    // heard of it, so a tab created straight onto the URL can load its first document unguarded.
    // Parking on about:blank and navigating afterwards buys the registration time to spread.
    const { cookieStoreId: container, ignored } = await this.resolveCookieStore(
      requested
    );
    const active = !(await isBackgroundMode());
    const tab = await browser.tabs.create(
      container
        ? { url: BLANK_URL, cookieStoreId: container, active }
        : { url: BLANK_URL, active }
    );

    if (tab.id !== undefined) {
      this.openedTabs.add(tab.id);
      if (ownWindow) {
        const display = await getAgentWindowDisplay();
        const browserWindow = await browser.windows.getLastFocused({ windowTypes: ["normal"] });
        const { left = 0, top = 0, width = 0, height = 0 } = browserWindow;
        // Zen copies the pinned tabs and workspace into a normal window and focuses it;
        // a popup it leaves alone.
        const own = await browser.windows.create({ tabId: tab.id, type: "popup", focused: false });
        if (own.id !== undefined) {
          await browser.windows.update(own.id, {
            left: Math.round(left + (width - (own.width ?? 0)) / 2),
            top: Math.round(top + (height - (own.height ?? 0)) / 2),
          });
          if (display === "hidden") {
            await browser.windows.update(own.id, { focused: true });
          }
        }
        // Firefox still counts the browser window as focused, so focusing it alone does nothing
        // and the unfocused popup stays on top; focus the popup first, then hand focus back.
        if (display === "hidden" && browserWindow.id !== undefined) {
          await browser.windows.update(browserWindow.id, { focused: true });
        }
      }
    }

    let registration = await registerDialogGuard(
      url,
      buildDialogGuardCode(await this.consoleLevel()),
      container
    );

    try {
      if (tab.id !== undefined) {
        const committing = this.waitForCommit(tab.id);
        let settled: boolean;
        try {
          await browser.tabs.update(tab.id, { url });
          if (!registration) {
            this.guardDialogs(tab.id, "document_start").catch(() => undefined);
          }
          settled = await committing.done;
        } finally {
          committing.cancel();
        }
        await unregisterDialogGuard(registration);
        registration = null;
        if (settled) {
          await this.awaitDomQuiet(tab.id);
        }
        await this.verifyGuard(tab.id);
        await this.attachOverlay(tab.id, "read", t("overlayOpen"));
      }
    } finally {
      await unregisterDialogGuard(registration);
    }

    const opened: ExtensionMessage = {
      resource: "opened-tab-id",
      correlationId,
      tabId: tab.id,
      cookieStoreId: tab.cookieStoreId,
      ...(ignored ? { containerIgnored: true } : {}),
      ...(ownWindow ? { agentWindow: true } : {}),
      ...(policy === "existing" && newWindow ? { newWindowIgnored: true } : {}),
    };
    if (tab.id === undefined) {
      await this.client.sendResourceToServer(opened);
      return;
    }
    await this.sendResource(opened, tab.id);
  }

  // A redirect leaves more than one document behind, and only the guard that ran in each of them
  // can say it was there: probing the tab afterwards only ever reaches the last one.
  private async verifyGuard(tabId: number): Promise<void> {
    const missed = takeUnguardedDocuments(tabId);
    if (missed.length === 0) {
      return;
    }
    for (const url of missed) {
      recordPageEvent(
        tabId,
        "console",
        `guard: no dialog guard reported itself on ${url}, so a dialog raised while ` +
          "that document loaded may have gone unanswered and unreported"
      );
    }
    try {
      await this.guardDialogs(tabId);
    } catch (error) {
      console.error("Could not re-inject the dialog guard on tab", tabId, error);
    }
  }

  private async navigateTab(
    req: NavigateTabServerMessage & { correlationId: string }
  ): Promise<void> {
    const inHistory = req.url === "back" || req.url === "forward";
    if (!inHistory) {
      await this.ensureUrlInScope(req.url);
      if (await isDomainInDenyList(req.url)) {
        throw new Error("Domain in user defined deny list");
      }
    }

    const current = await this.prepareTabAccess(req);
    await this.attachOverlay(req.tabId, "read", t("overlayNavigate"));

    // A history move has no URL to register a guard for until the document has committed;
    // the onCommitted listener injects it then, which is the same cover a reload gets.
    const registration = inHistory
      ? null
      : await registerDialogGuard(
          req.url,
          buildDialogGuardCode(await this.consoleLevel()),
          current.cookieStoreId
        );
    let settled: boolean;
    let inPage = false;
    const committing = this.waitForCommit(req.tabId);
    try {
      let outcome: boolean | null;
      if (inHistory) {
        if (req.url === "back") {
          await browser.tabs.goBack(req.tabId);
        } else {
          await browser.tabs.goForward(req.tabId);
        }
        outcome = await Promise.race([
          committing.done,
          this.historyEnd(req.tabId, current.url),
        ]);
      } else {
        const route = await this.routeWithinPage(
          req.tabId,
          req.url,
          current.url,
          committing
        );
        if (route === "routed") {
          inPage = true;
          outcome = true;
        } else {
          if (route === "none") {
            await browser.tabs.update(req.tabId, { url: req.url });
          }
          outcome = await committing.done;
        }
      }
      if (outcome === null) {
        throw new Error(
          `Tab ${req.tabId} has no page to go ${req.url} to; it is still on ${current.url}.`
        );
      }
      settled = outcome;
    } finally {
      committing.cancel();
      await unregisterDialogGuard(registration);
    }
    // The commit only says the new document arrived; frameworks keep re-rendering after it, and
    // refs taken then die. No commit means nothing new to watch, and the budget is mostly spent.
    if (settled) {
      await this.awaitDomQuiet(req.tabId);
    }
    // The guard announces itself from the document it loaded in, which lands after the commit
    // that released this command: verifying any earlier names documents that were guarded.
    if (inHistory) {
      // A document restored from the back-forward cache commits without loading, so no guard
      // announces itself in it; the one it had is still there, and re-injecting covers the rest.
      takeUnguardedDocuments(req.tabId);
      await this.guardDialogs(req.tabId);
    } else if (inPage) {
      this.knownMediaUrls.delete(req.tabId);
      this.textBaselines.delete(req.tabId);
    } else {
      await this.verifyGuard(req.tabId);
    }
    const tab = await browser.tabs.get(req.tabId);
    if (inHistory && tab.url && (await isDomainInDenyList(tab.url))) {
      throw new Error(
        `The tab went ${req.url} to ${tab.url}, which is on the user's deny list; the page was not read.`
      );
    }

    await this.sendResource(
      {
        resource: "tab-navigated",
        correlationId: req.correlationId,
        tabId: req.tabId,
        url: tab.url ?? req.url,
        title: tab.title ?? "",
        settled,
        inPage,
      },
      req.tabId
    );
  }

  // A router that ignores the hand-over leaves the address changed and the page as it was, so
  // the page has to prove it reacted with a DOM change before the load is skipped.
  private async routeWithinPage(
    tabId: number,
    url: string,
    currentUrl: string | undefined,
    commit: CommitWatch
  ): Promise<"routed" | "loading" | "none"> {
    if (!currentUrl || !sameOrigin(currentUrl, url)) {
      return "none";
    }
    let start: InPageNavigationStart;
    try {
      const results = await this.runScript(tabId, {
        code: buildInPageNavigateCode(url),
      });
      start = results[0] as InPageNavigationStart;
    } catch (error) {
      console.error("Could not hand the address to the page:", error);
      return "none";
    }
    if (!start.via) {
      return "none";
    }
    const deadline = Date.now() + IN_PAGE_ROUTE_WAIT_MS;
    for (;;) {
      await delay(IN_PAGE_ROUTE_POLL_MS);
      // The tab also reports loading while the document being left finishes, and acting on that
      // skips both the address restore and the load; only a commit proves a new document arrived.
      if (commit.committed()) {
        return "loading";
      }
      const final = Date.now() >= deadline;
      let check: InPageNavigationCheck;
      try {
        const results = await this.runScript(tabId, {
          code: buildInPageNavigationCheckCode(start, final),
        });
        check = results[0] as InPageNavigationCheck;
      } catch (error) {
        return commit.committed() ? "loading" : "none";
      }
      if (check.moved) {
        return "routed";
      }
      if (final) {
        return "none";
      }
    }
  }

  // goBack and goForward resolve without moving when the history ends there, and the commit
  // wait would only run to its cap. Resolves only when the tab visibly never left.
  private historyEnd(
    tabId: number,
    urlBefore: string | undefined
  ): Promise<null> {
    return new Promise((resolve) => {
      setTimeout(async () => {
        try {
          const tab = await browser.tabs.get(tabId);
          if (tab.status === "complete" && tab.url === urlBefore) {
            resolve(null);
          }
        } catch (error) {
          console.error("Could not read the tab after a history move:", error);
        }
      }, HISTORY_MOVE_GRACE_MS);
    });
  }

  private async awaitDomQuiet(tabId: number): Promise<void> {
    const startedAt = Date.now();
    for (;;) {
      let wait = WAIT_POLL_INTERVAL_MS;
      try {
        const results = await this.runScript(tabId, {
          code: buildQuietProbeCode(false),
          runAt: "document_start",
        });
        const probe = results[0] as QuietProbeResult;
        if (probe.sinceMs >= NAVIGATION_QUIET_MS) {
          break;
        }
        wait = NAVIGATION_QUIET_MS - probe.sinceMs;
      } catch (error) {
        // A document still parsing stalls the first probes; one bad probe must not end the watch.
        console.error("Could not probe tab", tabId, "for quiet:", error);
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= NAVIGATION_QUIET_CAP_MS) {
        break;
      }
      await delay(Math.min(wait, NAVIGATION_QUIET_CAP_MS - elapsed));
    }
    try {
      await this.runScript(tabId, {
        code: buildQuietProbeCode(true),
        runAt: "document_start",
      });
    } catch (error) {
      console.error("Could not detach the quiet watch on tab", tabId, error);
    }
  }

  private waitForCommit(tabId: number): CommitWatch {
    let seen = false;
    let resolve: (committed: boolean) => void = () => undefined;
    const done = new Promise<boolean>((r) => {
      resolve = r;
    });
    const finish = (committed: boolean) => {
      clearTimeout(timer);
      seen = seen || committed;
      // A newer wait for the same tab may have replaced this entry; only remove our own.
      if (this.commitWaits.get(tabId) === finish) {
        this.commitWaits.delete(tabId);
      }
      resolve(committed);
    };
    const timer = setTimeout(() => finish(false), NAVIGATION_COMMIT_CAP_MS);
    this.commitWaits.set(tabId, finish);
    return { done, committed: () => seen, cancel: () => finish(false) };
  }

  // Container tabs each keep their own cookie jar, so the one a tab opens in decides whether the
  // page reads as signed in. Only the auto policy lets the command name that jar.
  private async resolveCookieStore(
    requested: string | undefined
  ): Promise<{ cookieStoreId?: string; ignored: boolean }> {
    const choice = await getContainerChoice();
    const ignored = requested !== undefined && choice.policy !== "auto";
    if (choice.policy === "fixed") {
      return { cookieStoreId: choice.cookieStoreId, ignored };
    }
    if (choice.policy === "auto" && requested !== undefined) {
      return { cookieStoreId: requested, ignored };
    }
    try {
      const inFront = await this.findTabInFront();
      return { cookieStoreId: inFront?.cookieStoreId, ignored };
    } catch (error) {
      console.error("Could not read the active tab container:", error);
      return { ignored };
    }
  }

  // Zen holds one active tab per workspace and hides the ones off screen, so an active query can
  // answer with a tab from a workspace the user is not looking at - and its container with it.
  private async findTabInFront(): Promise<browser.tabs.Tab | undefined> {
    const pick = (tabs: browser.tabs.Tab[]): browser.tabs.Tab | undefined =>
      tabs.find((tab) => !tab.hidden) ?? tabs[0];

    const lastFocused = await browser.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    const fromLastFocused = pick(lastFocused);
    if (fromLastFocused) {
      return fromLastFocused;
    }
    return pick(await browser.tabs.query({ active: true }));
  }

  private async closeTabs(
    correlationId: string,
    tabIds: number[]
  ): Promise<void> {
    await browser.tabs.remove(tabIds);
    await this.client.sendResourceToServer({
      resource: "tabs-closed",
      correlationId,
    });
  }

  private async sendTabs(correlationId: string): Promise<void> {
    const tabs = await browser.tabs.query({});
    await this.client.sendResourceToServer({
      resource: "tabs",
      correlationId,
      tabs: tabs.map((tab) => ({
        id: tab.id,
        url: tab.url,
        title: tab.title,
        lastAccessed: tab.lastAccessed,
        cookieStoreId: tab.cookieStoreId,
        held: tab.id !== undefined && this.isGuarded(tab.id),
      })),
    });
  }

  private async sendRecentHistory(
    correlationId: string,
    searchQuery: string | null = null
  ): Promise<void> {
    const historyItems = await browser.history.search({
      text: searchQuery ?? "", // Search for all URLs (empty string matches everything)
      maxResults: 200, // Limit to 200 results
      startTime: 0, // Search from the beginning of time
    });
    const filteredHistoryItems = historyItems.filter((item) => {
      return !!item.url;
    });
    await this.client.sendResourceToServer({
      resource: "history",
      correlationId,
      historyItems: filteredHistoryItems,
    });
  }

  // Check that the user has granted permission to access the URL's domain.
  // This will open the options page with a URL parameter to request permission
  // and throw an error to indicate that the request cannot proceed until permission is granted.
  private async checkForUrlPermission(url: string | undefined): Promise<void> {
    if (url) {
      const origin = new URL(url).origin;
      // view-source:, data:, about: and file: all report "null", which is not a match pattern
      // Firefox accepts, and there is no domain behind them for the user to grant either.
      if (origin === "null") {
        return;
      }
      const granted = await browser.permissions.contains({
        origins: [`${origin}/*`],
      });

      if (!granted) {
        // Open the options page with a URL parameter to request permission:
        const optionsUrl = browser.runtime.getURL("options.html");
        const urlWithParams = `${optionsUrl}?requestUrl=${encodeURIComponent(
          url
        )}`;

        await browser.tabs.create({ url: urlWithParams });
        throw new Error(
          `The user has not yet granted permission to access the domain "${origin}". A dialog is now being opened to request permission. If the user grants permission, you can try the request again.`
        );
      }
    }
  }

  private async checkForGlobalPermission(permissions: string[]): Promise<void> {
    const granted = await browser.permissions.contains({
      permissions,
    });

    if (!granted) {
      // Open the options page with a URL parameter to request permission:
      const optionsUrl = browser.runtime.getURL("options.html");
      const urlWithParams = `${optionsUrl}?requestPermissions=${encodeURIComponent(
        JSON.stringify(permissions)
      )}`;

      await browser.tabs.create({ url: urlWithParams });
      throw new Error(
        `The user has not yet granted permission for the following operations: ${permissions.join(
          ", "
        )}. A dialog is now being opened to request permission. If the user grants permission, you can try the request again.`
      );
    }
  }

  private async sendPage(
    req: ReadPageServerMessage & { correlationId: string }
  ): Promise<void> {
    const { correlationId, tabId } = req;
    const scoped = isElementTargeted(req);
    const offset = Math.max(0, req.offset ?? 0);

    await this.prepareTabAccess(req);

    const frameId = await this.resolveTargetFrame(req);

    await this.attachOverlay(
      tabId,
      "read",
      scoped ? t("overlayReadingElement") : t("overlayReadingContent"),
      scoped ? req : undefined,
      { frameId }
    );

    const includeHidden = await isHiddenElementsIncluded();
    const snapshot = {
      maxElements: Math.max(1, req.maxElements ?? READ_ELEMENTS_DEFAULT),
      includeHidden,
      full: req.full === true || offset > 0,
      controlsOnly: req.controlsOnly === true,
      includeSelectors: req.includeSelectors === true,
      outlineChars: await getOutlineCharThreshold(),
      outlineElements: await getOutlineElementThreshold(),
    };
    const results = await this.runScript(
      tabId,
      {
        code: buildSnapshotCode({
          ...snapshot,
          target: scoped ? req : undefined,
        }),
        frameId,
        matchAboutBlank: true,
      },
      LONG_SCRIPT_STALL_MS
    );
    const page = results[0] as PageReadResult;
    if (page.scopeUnreachableFrame) {
      const src = page.scopeUnreachableFrame.src || "no src";
      throw new Error(
        `The scoped element is a frame from another origin (${src}), which its document cannot ` +
        `be walked into from here. Read the page without a ref or selector: the frame's content ` +
        `appears under a "## frame ..." heading with refs like f3e12, which every tool accepts.`
      );
    }
    if (frameId !== TOP_FRAME_ID) {
      stampFramePage(page, frameId);
    }
    if (!scoped && !page.outline) {
      await this.mergeDetachedFrames(tabId, page, snapshot);
    }
    if (page.outline && (await isFocusEnabled())) {
      void this.showOutlineRegions(tabId, page.outline);
      this.shownOutlines.set(tabId, page.outline);
    }
    const whole = formatPageItems(page.items, {
      includeSelectors: req.includeSelectors === true,
      includeHrefs: req.includeHrefs === true,
    });
    const limit =
      scoped || snapshot.full || snapshot.controlsOnly ? MAX_NARROWED_TEXT_LENGTH : MAX_PAGE_TEXT_LENGTH;
    const text = page.outline ? "" : whole.slice(offset, offset + limit);

    await this.sendResource(
      {
        resource: "page",
        correlationId,
        tabId,
        url: page.url,
        title: page.title,
        text,
        isTruncated: offset + text.length < whole.length,
        totalLength: whole.length,
        totalElements: page.totalElements,
        listedElements: page.listedElements,
        hiddenElements: page.hiddenElements,
        hiddenListed: includeHidden,
        hiddenTextChars: page.hiddenTextChars,
        elementsTruncated: page.elementsTruncated,
        scrollY: page.scrollY,
        scrollHeight: page.scrollHeight,
        scrollMax: page.scrollMax,
        collapsed: page.collapsed,
        unreachableFrames: page.unreachableFrames,
        scope: page.scope,
        outline: page.outline,
        outlineOmitted: page.outlineOmitted,
      },
      tabId
    );
  }

  private async mergeDetachedFrames(
    tabId: number,
    page: PageReadResult,
    snapshot: {
      maxElements: number;
      includeHidden: boolean;
      full?: boolean;
      controlsOnly?: boolean;
      includeSelectors?: boolean;
    }
  ): Promise<void> {
    const frames = hiddenLast(await this.detachedFrames(tabId));
    if (frames.length === 0) {
      return;
    }
    const code = buildSnapshotCode({
      ...snapshot,
      outlineChars: Number.MAX_SAFE_INTEGER,
      outlineElements: Number.MAX_SAFE_INTEGER,
    });
    const wasRead = new Set<number | undefined>();
    const framePages = await Promise.all(
      frames.map((frame) =>
        this.runScript(
          tabId,
          { code, frameId: frame.frameId, matchAboutBlank: true },
          LONG_SCRIPT_STALL_MS
        ).then(
          (results) => results?.[0] as PageReadResult | undefined,
          () => undefined
        )
      )
    );

    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const framePage = framePages[i];
      if (!framePage) {
        continue;
      }
      stampFramePage(framePage, frame.frameId);
      if (frame.hidden) {
        hideFramePage(framePage, snapshot.includeHidden);
      }
      if (framePage.items.length > 0) {
        page.items.push({ kind: "text", text: frameHeading(frame), level: 2 });
        page.items.push(...framePage.items);
      }
      page.totalElements += framePage.totalElements;
      page.listedElements += framePage.listedElements;
      page.hiddenElements += framePage.hiddenElements;
      page.hiddenTextChars += framePage.hiddenTextChars;
      page.elementsTruncated = page.elementsTruncated || framePage.elementsTruncated;
      page.collapsed = page.collapsed.concat(framePage.collapsed);
      wasRead.add(frame.frameId);
    }

    page.unreachableFrames = page.unreachableFrames.filter(
      (entry) => !wasRead.has(entry.frameId)
    );
  }

  private async showOutlineRegions(
    tabId: number,
    outline: PageRegion[]
  ): Promise<void> {
    // __bcmOutline emits its regions depth-first, so a region's descendants are the run that
    // follows it until the depth drops back; that is what makes a level readable from the list.
    // The setting is a floor, not a ceiling: it says how large a group has to be to earn a box.
    const reach = await getOutlineBoxDepth();
    const marks: OutlineRegionMark[] = [];
    for (let i = 0; i < outline.length; i++) {
      const region = outline[i];
      let deepest = region.depth;
      for (let j = i + 1; j < outline.length && outline[j].depth > region.depth; j++) {
        deepest = Math.max(deepest, outline[j].depth);
      }
      const level = deepest - region.depth;
      if (level < reach) {
        continue;
      }
      marks.push({
        ref: region.ref,
        label: region.name ? `${region.ref} ${region.name}` : region.ref,
        level,
        depth: region.depth,
      });
    }
    try {
      await this.runScript(tabId, { code: buildOutlineOverlayCode(marks) });
    } catch (error) {
      console.error("Could not outline the page regions on tab", tabId, error);
    }
  }

  private async findAndHighlightText(
    req: FindHighlightServerMessage & { correlationId: string }
  ): Promise<void> {
    const { correlationId, tabId, queryPhrase } = req;
    const tab = await browser.tabs.get(tabId);

    await ensureTabAccess(tab);

    await this.checkForGlobalPermission(["find"]);
    const includeHidden = await isHiddenElementsIncluded();
    await this.attachOverlay(tabId, "read", t("overlayFind"));

    const caseSensitive = req.caseSensitive === true;
    const findResults = await browser.find.find(queryPhrase, {
      tabId,
      caseSensitive,
    });

    // If there are results, highlight them
    if (findResults.count > 0) {
      // Firefox only auto-scrolls to a hit in the active tab, so foregrounding is what makes
      // the highlight visible. In background mode the marks are still drawn, just not scrolled to.
      if (!(await isBackgroundMode())) {
        await browser.tabs.update(tabId, { active: true });
      }
      browser.find.highlightResults({
        tabId,
      });
    }

    await this.guardDialogs(tabId);
    const budget = Math.max(1, Math.min(FIND_MATCHES.max, req.maxMatches ?? FIND_MATCHES.default));
    const frames = hiddenLast(await this.detachedFrames(tabId)).filter(
      (frame) => includeHidden || !frame.hidden
    );
    const pass = (byName: boolean, reach: DetachedFrame[]) =>
      this.findInDocuments(tabId, reach, budget, (maxMatches) =>
        buildFindCode(queryPhrase, maxMatches, includeHidden, caseSensitive, byName)
      );
    let found = await pass(false, frames);
    if (found.matches.length === 0) {
      found = await pass(true, found.answered);
    }

    await this.sendResource(
      {
        resource: "find-highlight-result",
        correlationId,
        noOfResults: findResults.count,
        matches: found.matches,
        hiddenListed: includeHidden,
        ...(found.more ? { moreMatches: true } : {}),
      },
      tabId
    );
  }

  private async findInDocuments(
    tabId: number,
    frames: DetachedFrame[],
    budget: number,
    code: (maxMatches: number) => string
  ): Promise<{ matches: FindMatchResult[]; more: boolean; answered: DetachedFrame[] }> {
    const located = await this.runScript(tabId, { code: code(budget) }, LONG_SCRIPT_STALL_MS);
    const top = located[0] as { matches: FindMatchResult[]; more?: boolean };
    const matches = top.matches;
    let more = top.more === true;
    const answered: DetachedFrame[] = [];
    // A frame past the budget still runs with none left, so a match there reports that more exist.
    for (const frame of frames) {
      if (more) {
        break;
      }
      let inFrame: { matches: FindMatchResult[]; more?: boolean } | undefined;
      try {
        const result = await this.runScript(
          tabId,
          { code: code(budget - matches.length), frameId: frame.frameId, matchAboutBlank: true },
          LONG_SCRIPT_STALL_MS
        );
        inFrame = result?.[0] as typeof inFrame;
      } catch (error) {
        continue;
      }
      answered.push(frame);
      more = inFrame?.more === true;
      for (const match of inFrame?.matches ?? []) {
        match.ref = stampFrameRef(match.ref, frame.frameId);
        match.frame = match.frame ?? frameHeading(frame);
        if (frame.hidden) {
          match.hidden = true;
        }
        for (const control of match.controls ?? []) {
          control.ref = stampFrameRef(control.ref, frame.frameId);
          if (frame.hidden) {
            control.hidden = true;
          }
        }
        matches.push(match);
      }
    }
    return { matches, more, answered };
  }

  private async captureScreenshot(
    req: CaptureScreenshotServerMessage & { correlationId: string }
  ): Promise<void> {
    const { correlationId, tabId } = req;
    const format = req.format ?? "jpeg";
    const quality = req.quality ?? CAPTURE.quality;
    const scale = req.scale ?? CAPTURE.scale;
    const tab = await browser.tabs.get(tabId);

    await ensureTabAccess(tab);

    await this.runScript(tabId, { code: buildConcealOverlayCode(), allFrames: true, matchAboutBlank: true }).catch(
      () => undefined
    );
    await delay(SCROLL_SETTLE_MS);

    if (tab.windowId === undefined) {
      throw new Error(`Tab ${tabId} does not belong to a window`);
    }

    let restoreTabId: number | undefined;
    try {
      const maxSlices = Math.max(
        1,
        Math.min(req.maxSlices ?? CAPTURE.slices, CAPTURE.maxSlices)
      );
      const box = isElementTargeted(req)
        ? await this.measureElement(tabId, req, await this.resolveTargetFrame(req))
        : req.region
          ? await this.measureRegion(tabId, req.region)
          : null;
      const rects = box ? sliceRects(box, maxSlices) : [undefined];

      let sliced = rects.length > 1;
      const dataUrls: string[] = [];
      try {
        for (const rect of rects) {
          dataUrls.push(
            await browser.tabs.captureTab(tabId, {
              format,
              quality,
              scale,
              ...(rect ? { rect } : {}),
            })
          );
        }
      } catch (error) {
        // captureTab reaches a tab wherever it sits, while captureVisibleTab only ever returns
        // the window's active tab, so falling back means bringing the target to the front.
        dataUrls.length = 0;
        sliced = false;
        restoreTabId = tab.active
          ? undefined
          : await this.activateTabForCapture(tabId, tab.windowId);
        try {
          dataUrls.push(
            await browser.tabs.captureVisibleTab(tab.windowId, {
              format,
              quality,
              scale,
              ...(box ? { rect: box.rect } : {}),
            })
          );
        } catch (fallbackError) {
          throw new Error(
            `Firefox refused to capture tab ${tabId}: ${
              fallbackError instanceof Error
                ? fallbackError.message
                : String(fallbackError)
            }. The extension no longer holds the <all_urls> permission it was installed with.`
          );
        }
      }
      const parsed = dataUrls.map(parseImageDataUrl);
      const imageBytes = parsed.reduce(
        (sum, image) => sum + base64ByteLength(image.imageData),
        0
      );
      const size = await measureImage(dataUrls[0]);
      const lastRect = rects[rects.length - 1];
      const clipped =
        sliced && box && lastRect
          ? lastRect.y + lastRect.height < box.fullBottom
          : box?.clipped ?? false;
      await this.sendResource(
        {
          resource: "screenshot",
          correlationId,
          tabId,
          imageData: parsed[0].imageData,
          mimeType: parsed[0].mimeType,
          ...(size ? { imageWidth: size.width, imageHeight: size.height } : {}),
          imageBytes,
          ...(parsed.length > 1
            ? { extraSlices: parsed.slice(1).map((image) => image.imageData) }
            : {}),
          ...(box
            ? {
                captured: {
                  label: box.label,
                  width: Math.round(box.rect.width),
                  height: Math.round(box.rect.height),
                  elementWidth: box.elementWidth,
                  elementHeight: box.elementHeight,
                  clipped,
                  ...(sliced ? { slices: parsed.length } : {}),
                  scrollY: box.scrollY,
                  scrollHeight: box.scrollHeight,
                  scrollMax: box.scrollMax,
                },
              }
            : {}),
        },
        tabId
      );
    } finally {
      if (restoreTabId !== undefined) {
        try {
          await browser.tabs.update(restoreTabId, { active: true });
        } catch (error) {
          console.error("Failed to restore the previously active tab:", error);
        }
      }
      await this.runScript(tabId, { code: buildRevealOverlayCode(), allFrames: true, matchAboutBlank: true }).catch(
        () => undefined
      );
      await this.attachOverlay(
        tabId,
        "read",
        isElementTargeted(req) ? t("overlayCaptureElement") : t("overlayCapture"),
        isElementTargeted(req) ? req : undefined
      );
    }
  }

  private async sendPageMedia(
    req: GetPageMediaServerMessage & { correlationId: string }
  ): Promise<void> {
    const { correlationId, tabId } = req;
    const scoped = isElementTargeted(req);

    await this.prepareTabAccess(req);

    const frameId = await this.resolveTargetFrame(req);

    await this.attachOverlay(
      tabId,
      "read",
      scoped ? t("overlayMediaListElement") : t("overlayMediaList"),
      scoped ? req : undefined,
      { frameId }
    );

    const includeHidden = await isHiddenElementsIncluded();
    const results = await this.runScript(
      tabId,
      {
        code: buildMediaListCode(scoped ? req : undefined, includeHidden),
        frameId,
        matchAboutBlank: true,
      },
      LONG_SCRIPT_STALL_MS
    );
    const media = results[0] as MediaListResult;

    if (!scoped && frameId === TOP_FRAME_ID) {
      const frames = hiddenLast(await this.detachedFrames(tabId));
      for (const frame of frames) {
        let inFrame: MediaListResult | undefined;
        try {
          const framed = await this.runScript(
            tabId,
            {
              code: buildMediaListCode(undefined, includeHidden),
              frameId: frame.frameId,
              matchAboutBlank: true,
            },
            LONG_SCRIPT_STALL_MS
          );
          inFrame = framed?.[0] as MediaListResult | undefined;
        } catch (error) {
          continue;
        }
        if (!inFrame) {
          continue;
        }
        if (frame.hidden) {
          hideFrameMedia(inFrame, includeHidden);
        }
        const heading = frameHeading(frame);
        for (const item of inFrame.items) {
          media.items.push({ ...item, frame: item.frame ?? heading });
        }
        media.totalItems += inFrame.totalItems;
        media.hiddenItems += inFrame.hiddenItems;
        media.isTruncated = media.isTruncated || inFrame.isTruncated;
        media.unreachableFrames = Math.max(
          0,
          media.unreachableFrames + inFrame.unreachableFrames - 1
        );
      }
    }
    const scope = await getUrlScope();
    const items = media.items.filter((item) => isUrlInScope(item.url, scope));

    let known = this.knownMediaUrls.get(tabId);
    if (!known) {
      known = new Set();
      this.knownMediaUrls.set(tabId, known);
    }
    for (const item of items) {
      known.add(item.url);
    }

    await this.sendResource(
      {
        resource: "page-media",
        correlationId,
        tabId,
        items,
        totalItems: media.totalItems,
        hiddenItems: media.hiddenItems,
        hiddenListed: includeHidden,
        isTruncated: media.isTruncated,
        unreachableFrames: media.unreachableFrames,
      },
      tabId
    );
  }

  private async fetchMedia(
    req: FetchMediaServerMessage & { correlationId: string }
  ): Promise<void> {
    const { correlationId, tabId, url } = req;

    await this.prepareTabAccess(req);

    // The model must not be able to point the user's cookies at an address of its own choosing:
    // only what list-page-media saw on this page is reachable.
    const known = this.knownMediaUrls.get(tabId);
    if (!known || !known.has(url)) {
      throw new Error(
        `This URL was not listed by list-page-media on tab ${tabId}. Call list-page-media ` +
          `first; only URLs from its answer for this page can be fetched.`
      );
    }

    await this.attachOverlay(tabId, "read", t("overlayFetchMedia"));

    const results = await this.runScript(
      tabId,
      { code: buildMediaFetchCode(url, await getImageLimitBytes()) },
      MEDIA_FETCH_STALL_MS
    );
    const fetched = results[0] as MediaFetchResult;
    if (!MEDIA_IMAGE_TYPES.has(fetched.mimeType)) {
      throw new Error(
        `The server answered with ${
          fetched.mimeType || "an unknown content type"
        }, not an image format the client can display (jpeg, png, gif, webp).`
      );
    }

    const size = await measureImage(
      `data:${fetched.mimeType};base64,${fetched.base64}`
    );
    await this.sendResource(
      {
        resource: "media-content",
        correlationId,
        tabId,
        imageData: fetched.base64,
        mimeType: fetched.mimeType,
        byteLength: fetched.byteLength,
        ...(size ? { imageWidth: size.width, imageHeight: size.height } : {}),
      },
      tabId
    );
  }

  private async downloadFile(
    req: DownloadFileServerMessage & { correlationId: string }
  ): Promise<void> {
    const { correlationId, tabId } = req;
    const tab = await this.prepareTabAccess(req);

    let url: string;
    if (isElementTargeted(req)) {
      const frameId = await this.resolveTargetFrame(req);
      await this.attachOverlay(tabId, "click", t("overlayDownload"), req, {
        frameId,
      });
      const results = await this.runScript(tabId, {
        code: buildDownloadUrlCode(req),
        frameId,
        matchAboutBlank: true,
      });
      url = results[0] as string;
    } else if (req.url) {
      const known = this.knownMediaUrls.get(tabId);
      if (!known || !known.has(req.url)) {
        throw new Error(
          `This URL was not listed by list-page-media on tab ${tabId}. Pass the ref of a link ` +
            `or media element from read-page, or a URL from list-page-media's answer for this page.`
        );
      }
      url = req.url;
      await this.attachOverlay(tabId, "click", t("overlayDownload"));
    } else {
      throw new Error(
        "A download needs the ref or selector of a link or media element, or a URL from list-page-media."
      );
    }

    const finished = this.waitForDownload();
    const id = await browser.downloads.download({
      url,
      cookieStoreId: tab.cookieStoreId,
      saveAs: false,
      conflictAction: "uniquify",
      ...(req.filename ? { filename: req.filename } : {}),
    });
    const state = await finished(id);
    const [item] = await browser.downloads.search({ id });
    if (state === "interrupted") {
      throw new Error(
        `The browser could not download ${url}: ${item?.error ?? "the download was interrupted"}.`
      );
    }
    await this.sendResource(
      {
        resource: "download-result",
        correlationId,
        tabId,
        url,
        path: item?.filename ?? "",
        state,
        ...(state === "complete" && item
          ? { bytes: item.fileSize, ...(item.mime ? { mimeType: item.mime } : {}) }
          : {}),
      },
      tabId
    );
  }

  // Registered before download() is called: a small file can reach "complete" before the id
  // resolves, and a listener added after that would never hear it.
  private waitForDownload(): (
    id: number
  ) => Promise<"complete" | "interrupted" | "in_progress"> {
    const settled = new Map<number, "complete" | "interrupted">();
    let waiting: { id: number; resolve: (state: "complete" | "interrupted") => void } | null =
      null;
    const listener = (delta: browser.downloads._OnChangedDownloadDelta) => {
      const state = delta.state?.current;
      if (state !== "complete" && state !== "interrupted") {
        return;
      }
      if (waiting && waiting.id === delta.id) {
        waiting.resolve(state);
      } else {
        settled.set(delta.id, state);
      }
    };
    browser.downloads.onChanged.addListener(listener);
    return (id) =>
      new Promise((resolve) => {
        const done = settled.get(id);
        if (done) {
          browser.downloads.onChanged.removeListener(listener);
          resolve(done);
          return;
        }
        const timer = setTimeout(() => {
          browser.downloads.onChanged.removeListener(listener);
          resolve("in_progress");
        }, DOWNLOAD_WAIT_MS);
        waiting = {
          id,
          resolve: (state) => {
            clearTimeout(timer);
            browser.downloads.onChanged.removeListener(listener);
            resolve(state);
          },
        };
      });
  }

  private async measureElement(
    tabId: number,
    target: ElementTarget,
    frameId: number = TOP_FRAME_ID
  ): Promise<ElementBoxResult> {
    const code =
      frameId === TOP_FRAME_ID
        ? buildElementBoxCode(target)
        : buildFrameBoxCode(await this.outermostFrameUrl(tabId, frameId));
    const results = await this.runScript(tabId, { code });
    return results[0] as ElementBoxResult;
  }

  // The frame element itself is in the outermost document this session can still walk, which is
  // the first ancestor that is not cross-origin to the top.
  private async outermostFrameUrl(
    tabId: number,
    frameId: number
  ): Promise<string> {
    const frames = await this.detachedFrames(tabId);
    const byId = new Map(frames.map((frame) => [frame.frameId, frame]));
    let frame = byId.get(frameId);
    if (!frame) {
      throw new Error(
        `Frame ${frameId} is no longer on tab ${tabId}. Read the page again and retry.`
      );
    }
    while (byId.has(frame.parentFrameId)) {
      frame = byId.get(frame.parentFrameId)!;
    }
    return frame.url;
  }

  private async measureRegion(
    tabId: number,
    region: ViewportRegion
  ): Promise<ElementBoxResult> {
    const results = await this.runScript(tabId, {
      code: buildRegionBoxCode(region),
    });
    return results[0] as ElementBoxResult;
  }

  // Foregrounds the tab to be captured, returning the tab that was active before, if any.
  private async activateTabForCapture(
    tabId: number,
    windowId: number
  ): Promise<number | undefined> {
    const [previouslyActive] = await browser.tabs.query({
      active: true,
      windowId,
    });
    await browser.tabs.update(tabId, { active: true });
    await new Promise((resolve) => setTimeout(resolve, TAB_PAINT_DELAY_MS));
    return previouslyActive?.id;
  }

  // A tab authorized in the popup carries activeTab, which already covers scripting, so
  // asking for a host permission on top of it would be a prompt the user cannot act on.
  private async prepareTabAccess(req: { tabId: number }): Promise<browser.tabs.Tab> {
    const tab = await this.tabOf(req);
    const grant = await ensureTabAccess(tab);
    if (!grant.viaTabAuthorization) {
      await this.checkForUrlPermission(tab.url);
    }
    await this.guardDialogs(req.tabId);
    return tab;
  }

  private tabOf(req: { tabId: number }): Promise<browser.tabs.Tab> {
    let tab = this.tabByRequest.get(req);
    if (!tab) {
      tab = browser.tabs.get(req.tabId);
      this.tabByRequest.set(req, tab);
    }
    return tab;
  }

  // A native dialog blocks the page's own script, so executeScript would never return and the
  // command would only time out. The dialog has to be stopped before it opens.
  private async guardDialogs(
    tabId: number,
    runAt: "document_start" | "document_end" = "document_end"
  ): Promise<void> {
    try {
      if (runAt === "document_end") {
        const probe = await this.runScript(tabId, { code: DIALOG_GUARD_PROBE, runAt });
        if (probe?.[0] === true) {
          return;
        }
      }
      const code = buildDialogGuardCode(await this.consoleLevel());
      await this.runScript(tabId, { code, runAt });
    } catch (error) {
      // A page that cannot be scripted at all is not worth failing a command over, but a
      // frozen one is: every later command would hang the same way.
      if (error instanceof StalledPageError) {
        throw error;
      }
      console.error("Could not install the dialog guard on tab", tabId, error);
    }
  }

  private async detachedFrames(tabId: number): Promise<DetachedFrame[]> {
    return listDetachedFrames(tabId, (frameId, code) =>
      this.runScript(tabId, { code, frameId, matchAboutBlank: true })
    );
  }

  private frameOf(req: object): number {
    return this.frameByRequest.get(req) ?? TOP_FRAME_ID;
  }

  private routeFrames(req: ServerMessageRequest): void {
    const carrier = req as ServerMessageRequest &
      ElementTarget & { to?: ElementTarget; frameRef?: string };
    const frames = new Set<number>();

    if (typeof carrier.ref === "string") {
      const parsed = parseFrameRef(carrier.ref);
      carrier.ref = parsed.ref;
      frames.add(parsed.frameId);
    }
    const within = (carrier as { within?: ElementTarget }).within;
    if (within && typeof within.ref === "string") {
      const parsed = parseFrameRef(within.ref);
      within.ref = parsed.ref;
      frames.add(parsed.frameId);
    }
    if (carrier.to && typeof carrier.to.ref === "string") {
      const parsed = parseFrameRef(carrier.to.ref);
      carrier.to.ref = parsed.ref;
      frames.add(parsed.frameId);
    }
    if (typeof carrier.frameRef === "string") {
      frames.add(parseFrameRef(carrier.frameRef).frameId);
    }

    if (frames.size > 1) {
      throw new Error(
        "The refs in this command name different frames. A command acts inside one document, " +
          "so a drag or a drop cannot cross a frame boundary."
      );
    }
    const [frameId] = frames;
    if (frameId !== undefined && frameId !== TOP_FRAME_ID) {
      this.frameByRequest.set(req, frameId);
    }
  }

  private async frameForSelector(
    tabId: number,
    target: ElementTarget
  ): Promise<number> {
    const code = buildTargetProbeCode(target);
    try {
      const results = await this.runScript(tabId, { code });
      if (results?.[0] === true) {
        return TOP_FRAME_ID;
      }
    } catch (error) {
      return TOP_FRAME_ID;
    }
    for (const frame of await this.detachedFrames(tabId)) {
      try {
        const results = await this.runScript(tabId, {
          code,
          frameId: frame.frameId,
          matchAboutBlank: true,
        });
        if (results?.[0] === true) {
          return frame.frameId;
        }
      } catch (error) {
        continue;
      }
    }
    return TOP_FRAME_ID;
  }

  private async resolveTargetFrame(
    req: ServerMessageRequest & ElementTarget & { tabId: number }
  ): Promise<number> {
    const known = this.frameOf(req);
    if (known !== TOP_FRAME_ID || req.ref || !req.selector) {
      return known;
    }
    const frameId = await this.frameForSelector(req.tabId, elementTargetOf(req)!);
    if (frameId !== TOP_FRAME_ID) {
      this.frameByRequest.set(req, frameId);
    }
    return frameId;
  }

  private async runScript(
    tabId: number,
    details: browser.extensionTypes.InjectDetails,
    stallMs: number = SCRIPT_STALL_MS
  ): Promise<any[]> {
    const results = await this.raceScript(tabId, details, stallMs);
    const need = details.allFrames ? null : needsOf(results);
    if (!need) {
      return results;
    }
    const install = need === "overlay" ? OVERLAY_INSTALL_CODE : LIB_INSTALL_CODE;
    const again = await this.raceScript(tabId, { ...details, code: `${install}\n${details.code}` }, stallMs);
    if (needsOf(again)) {
      throw new Error("The page helpers could not be installed in this document.");
    }
    return again;
  }

  // An open dialog suspends the page, so executeScript never settles. Racing it against a timer
  // is the only way to tell that apart from a slow script, and the tab itself still answers.
  private async raceScript(
    tabId: number,
    details: browser.extensionTypes.InjectDetails,
    stallMs: number
  ): Promise<any[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(SCRIPT_STALLED)), stallMs);
    });

    try {
      return await Promise.race([
        // Injection defaults to document_idle, which waits for the load event; a page holding an
        // unfinished subresource never fires it, and every command there pays the stall timer.
        browser.tabs.executeScript(tabId, { runAt: "document_end", ...details }),
        stalled,
      ]);
    } catch (error) {
      if (error instanceof Error && error.message === SCRIPT_STALLED) {
        throw new StalledPageError(await this.describeStalledTab(tabId, stallMs));
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async describeStalledTab(tabId: number, stallMs: number): Promise<string> {
    let title = "";
    try {
      const tab = await browser.tabs.get(tabId);
      title = tab.title ? ` ("${tab.title}")` : "";
    } catch (error) {
      return `Tab ${tabId} stopped responding and can no longer be read; it may have been closed.`;
    }

    const readyState = await this.probeStalledTab(tabId);
    if (readyState && readyState !== "loading") {
      return (
        `Tab ${tabId}${title} is responding, but the command's script did not finish within ` +
        `${stallMs / 1000} seconds. It was not cancelled and may still finish in the page.`
      );
    }
    if (readyState) {
      return (
        `Tab ${tabId}${title} is not frozen, but the command's script never got to run: the document ` +
        `is still loading (readyState "${readyState}"). ` +
        `Wait for the page to finish loading and run the command again.`
      );
    }

    return (
      `Tab ${tabId}${title} is open but its scripts are frozen, which is what a native dialog does: ` +
      `alert, confirm and prompt suspend the page until someone answers them. The extension ` +
      `answers them silently, but only through a guard that has to be in place before the page runs, ` +
      `and a tab this session never opened or navigated was never given one. ` +
      `The dialog has to be closed in the browser before this command can run.`
    );
  }

  // A document_start injection runs even while the parser sits blocked on a script, but never in
  // a page a dialog has suspended - which tells a slow load apart from a frozen page.
  private async probeStalledTab(tabId: number): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), STALL_PROBE_MS);
    });
    try {
      const results = await Promise.race([
        browser.tabs.executeScript(tabId, {
          code: "document.readyState",
          runAt: "document_start",
          matchAboutBlank: true,
        }),
        gaveUp,
      ]);
      const state = results?.[0];
      return typeof state === "string" ? state : undefined;
    } catch (error) {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendResource(
    message: ExtensionMessage,
    tabId: number
  ): Promise<void> {
    const seen = drainPageEvents(tabId);
    if (seen.dialogs.length > 0) {
      message.dialogs = seen.dialogs;
    }
    if (seen.console.length > 0) {
      message.consoleMessages = seen.console;
    }
    if (message.resource !== "upload-chunk-ack") {
      let tab: browser.tabs.Tab | undefined;
      try {
        tab = await browser.tabs.get(tabId);
      } catch {
        tab = undefined;
      }
      if (tab?.active === false) {
        if (!this.behindTabsNoticed.has(tabId)) {
          this.behindTabsNoticed.add(tabId);
          message.tabBehind = true;
        }
      } else {
        this.behindTabsNoticed.delete(tabId);
      }
    }
    await this.client.sendResourceToServer(message);
  }


  // The overlay stays up for as long as this session holds the tab, so every command renews
  // the idle timer rather than scheduling its own teardown.
  private async attachOverlay(
    tabId: number,
    state: OverlayState,
    status: string,
    target?: ElementTarget,
    extras: OverlayExtras = {}
  ): Promise<OverlayResult | null> {
    this.shownOutlines.delete(tabId);

    const showAurora = await isAuroraEnabled();
    const showFocus = await isFocusEnabled();
    const showBadge = await isBadgeEnabled();
    const markTab = await isMarkEnabled();
    if (!showAurora && !showFocus && !showBadge && !markTab) {
      return null;
    }
    const colors = await getOverlayColors();
    const timings = await getOverlayTimings();
    this.touchTab(tabId, timings.holdReleaseMs);
    if (!extras.resting) {
      await this.attendTab(tabId);
    }
    const frameId = extras.frameId ?? TOP_FRAME_ID;
    const inFrame = frameId !== TOP_FRAME_ID;
    const shared = {
      status,
      state,
      idleStatus: idleStatus(),
      resetAfterMs:
        state === "read" || state === "exec" ? 0 : timings.statusResetMs,
      sweepMs: timings.sweepMs,
      accents: colors.accents,
      aurora: colors.aurora,
      resting: extras.resting === true,
      detail: extras.detail,
      scriptLabel: extras.scriptLabel,
    };

    let drawn: OverlayResult | null = null;
    try {
      const results = await this.runScript(tabId, {
        code: buildAttachOverlayCode({
          ...shared,
          markTab,
          showAurora,
          showFocus,
          showBadge,
          target: inFrame ? undefined : target,
          drop: inFrame ? undefined : extras.drop,
          swipe: inFrame ? undefined : extras.swipe,
        }),
      });
      drawn = (results?.[0] as OverlayResult) ?? null;
    } catch (error) {
      console.error("Failed to draw the interaction overlay:", error);
    }

    if (!inFrame || !showFocus || !target) {
      return drawn;
    }

    try {
      const framed = await this.runScript(tabId, {
        frameId,
        matchAboutBlank: true,
        code: buildAttachOverlayCode({
          ...shared,
          markTab: false,
          showAurora: false,
          showFocus: true,
          showBadge: false,
          target,
          drop: extras.drop,
          swipe: extras.swipe,
        }),
      });
      return (framed?.[0] as OverlayResult) ?? drawn;
    } catch (error) {
      console.error("Failed to draw the overlay inside frame", frameId, error);
      return drawn;
    }
  }

  private async attendTab(tabId: number): Promise<void> {
    const previous = this.attendedTabId;
    this.attendedTabId = tabId;
    if (
      previous === undefined ||
      previous === tabId ||
      !this.claimedTabs.has(previous) ||
      this.busyTabs.has(previous)
    ) {
      return;
    }
    await this.restOverlay(previous);
  }

  private async restOverlay(tabId: number): Promise<void> {
    try {
      await this.runScript(tabId, { code: buildRestOverlayCode(), allFrames: true, matchAboutBlank: true });
    } catch (error) {
      console.error("Could not rest the overlay on tab", tabId, error);
    }
  }

  private touchTab(tabId: number, holdMs: number): void {
    const existing = this.claimedTabs.get(tabId);
    if (existing) {
      clearTimeout(existing);
    }
    this.claimedTabs.set(
      tabId,
      setTimeout(() => {
        void this.releaseHold(tabId);
      }, holdMs)
    );
  }

  private async releaseHold(tabId: number): Promise<void> {
    if (!this.openedTabs.has(tabId)) {
      await this.releaseTab(tabId);
      return;
    }
    const timer = this.claimedTabs.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    this.claimedTabs.delete(tabId);
    if (this.attendedTabId === tabId) {
      this.attendedTabId = undefined;
    }
    try {
      await this.runScript(tabId, {
        code: buildDetachOverlayCode(),
        allFrames: true,
        matchAboutBlank: true,
      });
    } catch (error) {
      console.error("Could not remove the overlay from tab", tabId, error);
    }
  }

  public async redrawOutlines(): Promise<void> {
    if (!(await isFocusEnabled())) {
      return;
    }
    for (const [tabId, outline] of [...this.shownOutlines]) {
      await this.showOutlineRegions(tabId, outline);
    }
  }

  public async refreshOverlays(): Promise<void> {
    const anyPart =
      (await isAuroraEnabled()) ||
      (await isFocusEnabled()) ||
      (await isBadgeEnabled()) ||
      (await isMarkEnabled());

    for (const tabId of [...this.claimedTabs.keys()]) {
      try {
        if (anyPart) {
          await this.attachOverlay(tabId, "idle", idleStatus(), undefined, {
            resting: tabId !== this.attendedTabId && !this.busyTabs.has(tabId),
          });
        } else {
          await this.runScript(tabId, {
            code: buildDetachOverlayCode(),
          });
        }
      } catch (error) {
        console.error("Could not refresh the overlay on tab", tabId, error);
      }
    }
  }

  private isGuarded(tabId: number): boolean {
    return this.claimedTabs.has(tabId) || this.openedTabs.has(tabId);
  }

  private forgetTab(tabId: number): void {
    this.openedTabs.delete(tabId);
    this.knownMediaUrls.delete(tabId);
    this.textBaselines.delete(tabId);
    this.behindTabsNoticed.delete(tabId);
    this.lastMarkReclaim.delete(tabId);
    this.shownOutlines.delete(tabId);
    if (this.attendedTabId === tabId) {
      this.attendedTabId = undefined;
    }
    forgetPageEvents(tabId);
    forgetNetworkLog(tabId);
    const timer = this.claimedTabs.get(tabId);
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    this.claimedTabs.delete(tabId);
  }

  private async releaseTab(tabId: number): Promise<boolean> {
    if (!this.claimedTabs.has(tabId) && !this.openedTabs.has(tabId)) {
      return false;
    }
    this.forgetTab(tabId);
    try {
      await this.runScript(tabId, {
        code: buildDetachOverlayCode(),
        allFrames: true,
        matchAboutBlank: true,
      });
    } catch (error) {
      console.error("Could not remove the overlay from tab", tabId, error);
    }
    return true;
  }

  public async releaseAllTabs(): Promise<number[]> {
    const tabIds = [...new Set([...this.claimedTabs.keys(), ...this.openedTabs])];
    for (const tabId of tabIds) {
      await this.releaseTab(tabId);
    }
    return tabIds;
  }

  private async performInteraction(
    req: ServerMessageRequest & ElementTarget & { tabId: number },
    state: OverlayState,
    label: string,
    action: InteractionResultExtensionMessage["action"],
    code: string,
    stallMs?: number,
    extras?: OverlayExtras
  ): Promise<void> {
    await this.prepareTabAccess(req);

    if (!(await isBackgroundMode())) {
      await browser.tabs.update(req.tabId, { active: true });
    }

    const frameId = await this.resolveTargetFrame(req);

    const shown = await this.attachOverlay(
      req.tabId,
      state,
      label,
      elementTargetOf(req),
      { ...extras, frameId }
    );
    if (shown?.rect) {
      await delay((await getOverlayTimings()).leadMs);
    }

    const results = await this.runScript(
      req.tabId,
      { code, frameId, matchAboutBlank: true },
      stallMs
    );
    const result = results[0] as InteractionScriptResult;

    const detail =
      action === "scroll" &&
      (req as ScrollPageServerMessage).direction === "element" &&
      shown?.wasInView &&
      result.scrollY === 0
        ? `${result.detail}. The element was already inside the viewport, so nothing moved.`
        : result.detail;

    await this.sendResource(
      {
        resource: "interaction-result",
        correlationId: req.correlationId,
        tabId: req.tabId,
        action,
        target: result.target,
        detail,
        url: result.url,
        scrollY: result.scrollY,
        scrollHeight: result.scrollHeight,
        scrollMax: result.scrollMax,
      },
      req.tabId
    );
  }

  private async clickElement(
    req: ClickElementServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.performInteraction(
      req,
      "click",
      t("overlayClick"),
      "click",
      buildClickCode(req)
    );
  }

  private async hoverElement(
    req: HoverElementServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.performInteraction(
      req,
      "click",
      t("overlayHover"),
      "hover",
      buildHoverCode(req)
    );
  }

  private async dragElement(
    req: DragElementServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.performInteraction(
      req,
      "click",
      t("overlayDrag"),
      "drag",
      buildDragCode(req),
      undefined,
      { drop: elementTargetOf(req.to) }
    );
  }

  private async uploadFiles(
    req: UploadFilesServerMessage & { correlationId: string }
  ): Promise<void> {
    if (req.files.length === 0) {
      throw new Error("An upload needs at least one file.");
    }
    await this.performInteraction(
      req,
      "type",
      t("overlayUpload"),
      "upload",
      buildUploadFilesCode(req),
      UPLOAD_SCRIPT_STALL_MS
    );
  }

  private async stageUploadChunk(
    req: UploadChunkServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.prepareTabAccess(req);
    const frameId = await this.resolveTargetFrame(req);
    await this.attachOverlay(req.tabId, "type", t("overlayUpload"), undefined, {
      frameId,
    });
    const results = await this.runScript(
      req.tabId,
      {
        code: buildUploadChunkCode(req.uploadId, req.base64),
        frameId,
        matchAboutBlank: true,
      },
      UPLOAD_SCRIPT_STALL_MS
    );
    const staged = results[0] as { stagedBytes: number };
    await this.sendResource(
      {
        resource: "upload-chunk-ack",
        correlationId: req.correlationId,
        tabId: req.tabId,
        uploadId: req.uploadId,
        stagedBytes: staged.stagedBytes,
      },
      req.tabId
    );
  }

  private async isOwnPopupWindow(tabId: number): Promise<boolean> {
    if (!this.openedTabs.has(tabId) || (await getTabOpenPolicy()) === "existing") {
      return false;
    }
    const tab = await browser.tabs.get(tabId);
    if (tab.windowId === undefined) {
      return false;
    }
    const window = await browser.windows.get(tab.windowId);
    return window.type === "popup";
  }

  private async resizeWindow(
    req: ResizeWindowServerMessage & { correlationId: string }
  ): Promise<void> {
    const tab = await browser.tabs.get(req.tabId);
    if (tab.windowId === undefined) {
      throw new Error(`Tab ${req.tabId} does not belong to a window`);
    }
    const { width, height, left, top } = req;
    const updated = await browser.windows.update(tab.windowId, {
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(left !== undefined ? { left } : {}),
      ...(top !== undefined ? { top } : {}),
      state: "normal",
    });
    await this.client.sendResourceToServer({
      resource: "window-resized",
      correlationId: req.correlationId,
      tabId: req.tabId,
      width: updated.width ?? width ?? 0,
      height: updated.height ?? height ?? 0,
      left: updated.left ?? left ?? 0,
      top: updated.top ?? top ?? 0,
    });
  }

  private async sendNetworkRequests(
    req: GetNetworkRequestsServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.prepareTabAccess(req);
    await this.attachOverlay(req.tabId, "read", t("overlayNetwork"));
    const scope = await getUrlScope();
    const log = readNetworkLog(req.tabId, {
      urlPattern: req.urlPattern,
      limit: req.limit,
      clear: req.clear,
    });
    await this.sendResource(
      {
        resource: "network-requests",
        correlationId: req.correlationId,
        tabId: req.tabId,
        requests: log.requests.filter((record) =>
          isUrlInScope(record.url, scope)
        ),
        total: log.total,
      },
      req.tabId
    );
  }

  private async typeText(
    req: TypeTextServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.performInteraction(
      req,
      "type",
      t("overlayType"),
      "type",
      buildTypeCode(req)
    );
  }

  private async pressKey(
    req: PressKeyServerMessage & { correlationId: string }
  ): Promise<void> {
    // Label only: a shortcut reads as Control+A, never Control+a. The event still carries the
    // key exactly as it was sent.
    const combo = req.modifiers?.length
      ? `${req.modifiers.join("+")}+${
          req.key.length === 1 ? req.key.toUpperCase() : req.key
        }`
      : req.key;
    await this.performInteraction(
      req,
      "type",
      t("overlayPressKey", combo),
      "press-key",
      buildPressKeyCode(req)
    );
  }

  private async scrollPage(
    req: ScrollPageServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.performInteraction(
      req,
      "read",
      t("overlayScroll"),
      "scroll",
      buildScrollCode(req),
      undefined,
      { swipe: req.direction }
    );
  }

  private async selectOption(
    req: SelectOptionServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.performInteraction(
      req,
      "click",
      t("overlaySelect"),
      "select-option",
      buildSelectOptionCode(req)
    );
  }

  private async executeJs(
    req: ExecuteJsServerMessage & { correlationId: string }
  ): Promise<void> {
    await this.prepareTabAccess(req);

    const frameId = this.frameOf(req);

    await this.attachOverlay(req.tabId, "exec", t("overlayExecuteJs"), undefined, {
      detail: formatForOverlay(req.code),
      scriptLabel: t("overlayScriptLabel"),
      frameId,
    });

    let results;
    try {
      results = await this.runScript(
        req.tabId,
        {
          code: buildExecuteJsCode(req.code, MAX_SCRIPT_RESULT_LENGTH),
          frameId,
          matchAboutBlank: true,
        },
        LONG_SCRIPT_STALL_MS
      );
    } catch (error) {
      // A page that froze mid-script would freeze the drawing too, and the failure has to
      // reach the caller either way.
      void this.drawScriptResult(
        req.tabId,
        error instanceof Error ? error.message : String(error),
        true
      );
      throw error;
    }
    const output = results[0];

    void this.drawScriptResult(
      req.tabId,
      output.isTruncated ? `${output.result}…` : output.result,
      false
    );

    await this.sendResource(
      {
        resource: "script-result",
        correlationId: req.correlationId,
        tabId: req.tabId,
        result: output.result,
        isTruncated: output.isTruncated,
      },
      req.tabId
    );
  }

  private async drawScriptResult(
    tabId: number,
    text: string,
    isError: boolean
  ): Promise<void> {
    if (!(await isBadgeEnabled())) {
      return;
    }
    try {
      await this.runScript(tabId, {
        code: buildScriptResultOverlayCode(
          text,
          isError ? t("overlayErrorLabel") : t("overlayResultLabel"),
          isError
        ),
      });
    } catch (error) {
      console.error("Failed to draw the script result overlay:", error);
    }
  }

  private async waitForPage(
    req: WaitForPageServerMessage & { correlationId: string }
  ): Promise<void> {
    const timeoutMs = Math.min(
      WAIT_TIMEOUT_MS.max,
      Math.max(
        0,
        req.timeoutMs ??
          (req.selector ? WAIT_TIMEOUT_MS.selector : WAIT_TIMEOUT_MS.text)
      )
    );
    const startedAt = Date.now();

    const within = isElementTargeted(req.within) ? req.within : undefined;
    // The steps before the watch inject scripts of their own, and a page still parsing stalls
    // them; a wait is the one command whose budget exists to sit that out, so they retry on it,
    // and the watch itself runs on whatever the retries left.
    let frameId: number;
    for (;;) {
      try {
        await this.prepareTabAccess(req);
        frameId = within
          ? await this.resolveTargetFrame({
              ...req,
              ref: within.ref,
              selector: within.selector,
              index: within.index,
            })
          : this.frameOf(req);
        break;
      } catch (error) {
        if (
          !(error instanceof StalledPageError) ||
          Date.now() - startedAt >= timeoutMs
        ) {
          throw error;
        }
        this.tabByRequest.delete(req);
        await delay(WAIT_POLL_INTERVAL_MS);
      }
    }

    const budgeted = {
      ...req,
      timeoutMs: Math.max(0, timeoutMs - (Date.now() - startedAt)),
    };
    if (req.selector) {
      await this.waitForElement(budgeted, req.selector, within, frameId);
    } else {
      await this.waitForTextChange(budgeted, within, frameId);
    }
  }

  private async waitForElement(
    req: WaitForPageServerMessage & { correlationId: string },
    selector: string,
    within: ElementTarget | undefined,
    frameId: number
  ): Promise<void> {
    await this.attachOverlay(
      req.tabId,
      "read",
      within ? t("overlayWaitElement") : t("overlayWait"),
      within,
      { frameId }
    );

    const timeoutMs = Math.min(
      WAIT_TIMEOUT_MS.max,
      Math.max(0, req.timeoutMs ?? WAIT_TIMEOUT_MS.selector)
    );
    const code = buildWaitProbeCode({ selector, state: req.state, within });
    const startedAt = Date.now();

    let probe: WaitProbeResult = { matchCount: 0, satisfied: false };
    let watching = false;
    // A stalled probe is a page not ready to answer, not a failed wait: keep polling, and hand
    // the stall out only when the deadline passes without the page ever answering.
    while (true) {
      const watchMs = Math.min(WAIT_WATCH_SLICE_MS, timeoutMs - (Date.now() - startedAt));
      const watch = watching && watchMs > 0;
      try {
        const results = await this.runScript(
          req.tabId,
          {
            code: watch ? buildWaitProbeCode({ selector, state: req.state, within, watchMs }) : code,
            frameId,
            matchAboutBlank: true,
          },
          watch ? watchMs + SCRIPT_STALL_MS : SCRIPT_STALL_MS
        );
        probe = (await results[0]) as WaitProbeResult;
        watching = true;
      } catch (error) {
        // A watch cut short, by a navigation among others, hands over to a plain probe, which
        // fails the way a probe always has.
        if (watch) {
          watching = false;
          await delay(WAIT_POLL_INTERVAL_MS);
          continue;
        }
        if (
          !(error instanceof StalledPageError) ||
          Date.now() - startedAt >= timeoutMs
        ) {
          throw error;
        }
        await delay(WAIT_POLL_INTERVAL_MS);
        continue;
      }
      if (probe.satisfied || Date.now() - startedAt >= timeoutMs) {
        break;
      }
    }

    await this.sendResource(
      {
        resource: "page-wait-result",
        correlationId: req.correlationId,
        tabId: req.tabId,
        mode: "element",
        navigated: false,
        found: probe.satisfied,
        elapsedMs: Date.now() - startedAt,
        matchCount: probe.matchCount,
      },
      req.tabId
    );
  }

  private async waitForTextChange(
    req: WaitForPageServerMessage & { correlationId: string },
    within: ElementTarget | undefined,
    frameId: number
  ): Promise<void> {
    await this.attachOverlay(
      req.tabId,
      "read",
      within ? t("overlayWaitTextElement") : t("overlayWaitText"),
      within,
      { frameId }
    );

    const timeoutMs = Math.min(
      WAIT_TIMEOUT_MS.max,
      Math.max(0, req.timeoutMs ?? WAIT_TIMEOUT_MS.text)
    );
    const settleMs = Math.min(
      TEXT_SETTLE_MS.max,
      Math.max(0, req.settleMs ?? TEXT_SETTLE_MS.default)
    );
    const startedAt = Date.now();

    // Anything the page said since the last wait has to be diffed against where that wait
    // stopped, not against the page as it looks now, or it is swallowed while the caller thinks.
    const scopeKey = JSON.stringify([
      frameId,
      within?.ref,
      within?.selector,
      within?.index,
    ]);
    const held =
      this.textBaselines.get(req.tabId) ?? new Map<string, string>();
    const carried = held.get(scopeKey) ?? null;

    let watch: TextWatchResult;
    // Same tolerance as the element wait: a stall is a page not ready for the watch yet, and
    // the watch re-arms with only the time the wait has left.
    while (true) {
      const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
      try {
        const watchResults = await this.runScript(
          req.tabId,
          {
            code: buildTextWatchCode(
              within,
              req.correlationId,
              carried,
              settleMs,
              remainingMs
            ),
            frameId,
            matchAboutBlank: true,
          },
          LONG_SCRIPT_STALL_MS
        );
        watch = watchResults[0] as TextWatchResult;
        break;
      } catch (error) {
        if (
          !(error instanceof StalledPageError) ||
          Date.now() - startedAt >= timeoutMs
        ) {
          throw error;
        }
        await delay(WAIT_POLL_INTERVAL_MS);
      }
    }

    let outcome: TextWaitOutcome = "changed";
    let result: TextWatchOutcome = {
      added: watch.added ?? "",
      removed: watch.removed ?? "",
      text: watch.current,
    };

    if (!watch.settled) {
      // The hold would otherwise expire under a wait longer than holdReleaseMs and end it.
      const timings = await getOverlayTimings();
      this.extendHold(req.tabId, timeoutMs + timings.holdReleaseMs);
      outcome = await awaitTextChange(req.tabId, req.correlationId, timeoutMs);
      this.extendHold(req.tabId, timings.holdReleaseMs);
      if (outcome === "navigated") {
        result = { added: "", removed: "", text: watch.baseline };
      } else {
        const resultScript = await this.runScript(
          req.tabId,
          { code: buildTextResultCode(within), frameId, matchAboutBlank: true },
          LONG_SCRIPT_STALL_MS
        );
        result = resultScript[0] as TextWatchOutcome;
      }
    }

    const changed =
      outcome !== "navigated" &&
      (result.added.length > 0 || result.removed.length > 0);

    if (outcome === "navigated") {
      this.textBaselines.delete(req.tabId);
    } else {
      held.set(scopeKey, changed ? result.text : watch.baseline);
      this.textBaselines.set(req.tabId, held);
    }

    await this.sendResource(
      {
        resource: "page-wait-result",
        correlationId: req.correlationId,
        tabId: req.tabId,
        mode: "text",
        changed,
        navigated: outcome === "navigated",
        fresh: carried === null,
        addedText: result.added.slice(0, MAX_ADDED_TEXT_LENGTH),
        rewritten: result.removed.length > 0,
        removedChars: result.removed.length,
        elapsedMs: Date.now() - startedAt,
      },
      req.tabId
    );
  }

  private extendHold(tabId: number, holdMs: number): void {
    if (this.claimedTabs.has(tabId)) {
      this.touchTab(tabId, holdMs);
    }
  }


}

function sliceRects(
  box: ElementBoxResult,
  maxSlices: number
): { x: number; y: number; width: number; height: number }[] {
  if (maxSlices <= 1 || !box.clipped) {
    return [box.rect];
  }
  const rects = [];
  let top = box.fullTop;
  while (top < box.fullBottom && rects.length < maxSlices) {
    const height = Math.min(CAPTURE.sliceHeightPx, box.fullBottom - top);
    rects.push({ x: box.rect.x, y: top, width: box.rect.width, height });
    if (top + height >= box.fullBottom) {
      break;
    }
    top = top + height - SLICE_OVERLAP_PX;
  }
  return rects;
}

function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

async function measureImage(
  dataUrl: string
): Promise<{ width: number; height: number } | undefined> {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size;
  } catch (error) {
    return undefined;
  }
}

function parseImageDataUrl(dataUrl: string): {
  mimeType: string;
  imageData: string;
} {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) {
    throw new Error("The browser returned a screenshot in an unexpected format");
  }
  return { mimeType: match[1], imageData: match[2] };
}
