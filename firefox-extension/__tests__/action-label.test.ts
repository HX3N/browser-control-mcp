import { buildClickCode } from "../interaction-scripts";

function clickedTarget(selector: string): string {
  const code = buildClickCode({ cmd: "click-element", tabId: 1, selector, index: 0 });
  return (new Function(`return ${code}`)() as { target: string }).target;
}

describe("the name an action result gives its target", () => {
  beforeEach(() => {
    window.scrollTo = jest.fn();
  });

  it("names a button input by its value and never shows another field's value", () => {
    document.body.innerHTML = `
      <input id="send" type="submit" value="Send">
      <input id="secret" type="password" value="hunter22">
    `;
    expect(clickedTarget("#send")).toBe('input "Send"');
    expect(clickedTarget("#secret")).toBe("input");
  });
});
