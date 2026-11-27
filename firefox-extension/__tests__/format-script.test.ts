import { formatScript } from "../format-script";

describe("formatScript", () => {
  it("does not break on braces or semicolons inside a string", () => {
    expect(formatScript('var s="{a;b}";')).toBe('var s="{a;b}";');
  });

  it("leaves an unterminated string alone instead of throwing", () => {
    expect(formatScript('var s="oops;')).toBe('var s="oops;');
  });
});
