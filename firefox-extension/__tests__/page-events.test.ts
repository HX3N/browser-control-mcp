import {
  awaitTextChange,
  drainPageEvents,
  forgetPageEvents,
  noteCommittedDocument,
  recordPageEvent,
  resolveTextWait,
  takeUnguardedDocuments,
} from "../page-events";

describe("page events", () => {
  afterEach(() => {
    forgetPageEvents(1);
    forgetPageEvents(2);
  });

  it("survives the document that produced it", () => {
    recordPageEvent(1, "dialog", "alert: raised before the redirect");
    recordPageEvent(1, "dialog", "alert: raised after it");

    expect(drainPageEvents(1).dialogs).toEqual([
      "alert: raised before the redirect",
      "alert: raised after it",
    ]);
  });

  it("empties on drain so one command never reports another's events", () => {
    recordPageEvent(1, "dialog", "alert: once");

    expect(drainPageEvents(1).dialogs).toHaveLength(1);
    expect(drainPageEvents(1).dialogs).toHaveLength(0);
  });

  it("keeps a guard announcement out of the console channel", () => {
    recordPageEvent(1, "guard", "https://example.com/");

    expect(drainPageEvents(1)).toEqual({ dialogs: [], console: [] });
  });

  it("names the documents that committed without a guard", () => {
    noteCommittedDocument(1, "https://example.com/first");
    noteCommittedDocument(1, "https://example.com/second");
    recordPageEvent(1, "guard", "https://example.com/second");

    expect(takeUnguardedDocuments(1)).toEqual(["https://example.com/first"]);
  });

  it("drops a report that arrives twice under one id", () => {
    recordPageEvent(1, "dialog", "alert: said once", "g1:1");
    recordPageEvent(1, "dialog", "alert: said once", "g1:1");

    expect(drainPageEvents(1).dialogs).toEqual(["alert: said once"]);
  });

});

describe("waiting for a text change", () => {
  it("ends as soon as the watcher reports", async () => {
    const wait = awaitTextChange(1, "c1", 5000);
    recordPageEvent(1, "text-change", "c1");

    await expect(wait).resolves.toBe("changed");
  });

  it("ends when the tab navigates instead", async () => {
    const wait = awaitTextChange(1, "c1", 5000);
    resolveTextWait(1, "navigated");

    await expect(wait).resolves.toBe("navigated");
  });

  it("ignores a watcher left behind by an earlier wait", async () => {
    const wait = awaitTextChange(1, "c2", 20);
    recordPageEvent(1, "text-change", "c1");

    await expect(wait).resolves.toBe("timeout");
  });

  it("never lands in the events a command drains", () => {
    recordPageEvent(1, "text-change", "c1");

    expect(drainPageEvents(1)).toEqual({ dialogs: [], console: [] });
  });
});
