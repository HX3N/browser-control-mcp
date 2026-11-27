import { buildWaitProbeCode, WaitProbeResult } from "../interaction-scripts";

function runProbe(watchMs: number, selector = "#late"): WaitProbeResult | Promise<WaitProbeResult> {
  return new Function(
    `return ${buildWaitProbeCode({ selector, state: "attached", watchMs })}`
  )();
}

describe("wait probe", () => {
  beforeEach(() => {
    document.body.innerHTML = "<p>page</p>";
  });

  it("watches in the page and answers as soon as the element arrives", async () => {
    const started = Date.now();
    const pending = runProbe(4000);
    setTimeout(() => {
      const late = document.createElement("button");
      late.id = "late";
      document.body.appendChild(late);
    }, 50);

    await expect(pending).resolves.toEqual({ matchCount: 1, satisfied: true });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("answers unsatisfied once the watch runs out", async () => {
    await expect(runProbe(300)).resolves.toEqual({ matchCount: 0, satisfied: false });
  });

  it("refuses an invalid selector before watching", () => {
    expect(() => runProbe(4000, "##")).toThrow(/Invalid CSS selector/);
  });
});
