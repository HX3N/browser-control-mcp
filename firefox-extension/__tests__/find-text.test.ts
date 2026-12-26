import { buildFindCode, FindMatchResult } from "../interaction-scripts";
import { buildSnapshotCode } from "../page-snapshot";
import { ELEMENT_RESOLVER_SOURCE, REF_ATTRIBUTE } from "../injected-common";

function find(
  phrase: string,
  max = 10,
  includeHidden = false,
  caseSensitive = false,
  byName = false
): FindMatchResult[] {
  const code = buildFindCode(phrase, max, includeHidden, caseSensitive, byName);
  return (new Function(`return ${code}`)() as { matches: FindMatchResult[] })
    .matches;
}

function findNamed(maxMatches: number): { matches: FindMatchResult[]; more?: boolean } {
  return new Function(`return ${buildFindCode("Search", maxMatches, false, false, true)}`)();
}

function resolve(ref: string): string {
  const code = `(function () {
${ELEMENT_RESOLVER_SOURCE}
  return __bcmResolve({ ref: ${JSON.stringify(ref)} }).id;
})();`;
  return new Function(`return ${code}`)() as string;
}

const originalRect = Element.prototype.getBoundingClientRect;

beforeAll(() => {
  Element.prototype.getBoundingClientRect = function () {
    return { width: 10, height: 10, top: 0, left: 0, toJSON: () => ({}) } as DOMRect;
  };
});

afterAll(() => {
  Element.prototype.getBoundingClientRect = originalRect;
});

describe("find script", () => {
  beforeEach(() => {
    delete (window as unknown as { __bcmRefs?: unknown }).__bcmRefs;
    document.body.innerHTML = `
      <div id="c1" class="comment"><p>Looks good to me.</p><button>Edit</button></div>
      <div id="c2" class="comment"><p>Confirmed on <b>KR</b>: level was missing.</p><button>Edit</button></div>
      <div id="c3" class="comment"><p>Thanks!</p></div>
    `;
  });

  it("stamps a ref on the block that holds the phrase and returns the text around it", () => {
    const matches = find("level was missing");

    expect(matches).toHaveLength(1);
    expect(matches[0].tag).toBe("p");
    expect(matches[0].context).toContain("Confirmed on KR: level was missing.");
    expect(document.querySelector(`[${REF_ATTRIBUTE}="${matches[0].ref}"]`)?.closest(".comment")?.id).toBe("c2");
  });

  it("returns the controls inside the block, stamped with refs of their own", () => {
    document.body.innerHTML = `
      <div class="row">Row for KR <button>Edit</button><a href="/x">Reply</a><button style="display:none">Hidden</button></div>
    `;

    const match = find("Row for KR")[0];

    expect(match.tag).toBe("div");
    expect(match.controls?.map((control) => control.label.split(" ")[0])).toEqual(["button", "a"]);
    expect(match.moreControls).toBeUndefined();
    expect(document.querySelector("button")?.getAttribute(REF_ATTRIBUTE)).toBe(match.controls![0].ref);
    expect(match.controls![0].ref).not.toBe(match.ref);
  });

  it("leaves out a control the page hides from the user", () => {
    document.body.innerHTML = `
      <div class="row">Row for KR <button aria-hidden="true">Ghost</button><button>Edit</button></div>
    `;

    expect(find("Row for KR")[0].controls?.map((control) => control.label)).toHaveLength(1);
  });

  it("does not match text the page hides from the user", () => {
    document.body.innerHTML = `
      <p>Ghosted KR phrase</p>
      <p aria-hidden="true">Ghosted KR phrase</p>
      <p style="display:none">Ghosted KR phrase</p>
      <p style="visibility:hidden">Ghosted KR phrase</p>
      <p style="opacity:0">Ghosted KR phrase</p>
    `;

    expect(find("Ghosted KR phrase")).toHaveLength(1);
  });

  it("lists hidden matches after the visible ones, marked hidden, when asked to", () => {
    document.body.innerHTML = `
      <p style="display:none">Ghosted KR phrase <button style="display:none">Ghost</button></p>
      <p>Ghosted KR phrase <button>Edit</button><button aria-hidden="true">Spectre</button></p>
    `;

    const matches = find("Ghosted KR phrase", 10, true);

    expect(matches.map((match) => match.hidden)).toEqual([undefined, true]);
    expect(matches[0].controls?.map((control) => [control.label.split(" ")[0], control.hidden])).toEqual([
      ["button", undefined],
      ["button", true],
    ]);
    expect(matches[1].controls?.[0].hidden).toBe(true);
  });

  it("truncates hidden matches before visible ones", () => {
    document.body.innerHTML = `
      <p style="display:none">Ghosted KR phrase</p>
      <p>Ghosted KR phrase</p>
    `;

    const matches = find("Ghosted KR phrase", 1, true);

    expect(matches).toHaveLength(1);
    expect(matches[0].hidden).toBeUndefined();
  });

  it("matches across inline elements", () => {
    expect(find("on KR: level")).toHaveLength(1);
  });

  it("numbers new refs above the ones a read already stamped, and keeps those", () => {
    new Function(`return ${buildSnapshotCode({ maxElements: 200, includeHidden: false })}`)();
    const stampedBefore = document.querySelectorAll(`[${REF_ATTRIBUTE}]`).length;

    const matches = find("Thanks");

    expect(matches[0].ref).toBe(`e${stampedBefore + 1}`);
    expect(document.querySelectorAll(`[${REF_ATTRIBUTE}]`)).toHaveLength(stampedBefore + 1);
    expect(resolve(matches[0].ref)).toBe("");
  });

  it("ignores case unless the caller asks for it", () => {
    expect(find("LOOKS GOOD")).toHaveLength(1);
    expect(find("LOOKS GOOD", 10, false, true)).toHaveLength(0);
    expect(find("Looks good", 10, false, true)).toHaveLength(1);
  });

  it("matches control names in the name pass", () => {
    document.body.innerHTML = `
      <input id="q" placeholder="Search the archive">
      <button id="go" aria-label="Start the search">Go</button>
    `;

    const matches = find("search", 10, false, false, true);

    expect(matches).toHaveLength(2);
    expect(matches[0].context).toBe('placeholder="Search the archive"');
    expect(matches[1].context).toBe('aria-label="Start the search"');
    expect(resolve(matches[0].ref)).toBe("q");
  });

  it("keeps the fallback case-sensitive when the caller asked for that", () => {
    document.body.innerHTML = `
      <input id="q" placeholder="Search the archive">
    `;

    expect(find("search", 10, false, true, true)).toHaveLength(0);
    expect(find("Search", 10, false, true, true)).toHaveLength(1);
  });

  it("matches rendered text alone in the text pass", () => {
    document.body.innerHTML = `
      <p>Thanks for the report</p>
      <input id="q" placeholder="Thanks">
    `;

    const matches = find("Thanks");

    expect(matches).toHaveLength(1);
    expect(matches[0].tag).toBe("p");
  });
});

describe("the element a find match points at", () => {
  it("is the control holding the phrase, not the big block around it", () => {
    const links = Array.from({ length: 30 }, (_, i) => `<a href="/l/${i}">Link ${i}</a>`).join(" ");
    document.body.innerHTML = `<main><button id="city">City: none</button> ${links}</main>`;
    const [match] = find("City");

    expect(match.tag).toBe("button");
    expect(match.controls).toBeUndefined();
    expect(match.moreControls).toBeUndefined();
  });

  it("is a label, carrying only the field it names", () => {
    document.body.innerHTML = `
      <form>
        <label>Email <input id="email" placeholder="you@example.com"></label>
        <label>Password <input type="password"></label>
        <button>Save</button>
      </form>`;
    const [match] = find("Email");

    expect(match.tag).toBe("label");
    expect(match.controls?.map((control) => control.label)).toEqual(['input "Email"']);
  });
});

describe("matches that share a block", () => {
  it("lists the block's controls once and merges the excerpts that overlap", () => {
    const filler = "x".repeat(400);
    document.body.innerHTML = `<div>KR one, KR two ${filler} KR three <button>Edit</button></div>`;

    const matches = find("KR");

    expect(matches).toHaveLength(3);
    expect(new Set(matches.map((match) => match.ref)).size).toBe(1);
    expect(matches.map((match) => !!match.controls)).toEqual([true, false, false]);
    expect(matches[0].context).toContain("KR one, KR two");
    expect(matches[1].context).toBe("");
    expect(matches[2].context).toContain("KR three");
  });
});

describe("matches found by control name", () => {
  it("reports one more past the budget, even a budget of none", () => {
    document.body.innerHTML = `<input placeholder="Search"><input placeholder="Search"><input placeholder="Search">`;

    expect(findNamed(0)).toEqual({ matches: [], more: true });
  });
});

describe("matches left past maxMatches", () => {
  it.each([
    [
      "name pass",
      `<input placeholder="Search"><input placeholder="Search"><input placeholder="Search">`,
      findNamed,
    ],
    [
      "text pass",
      `<p>one Search</p><p>two Search</p><p>three Search</p>`,
      (max: number) => new Function(`return ${buildFindCode("Search", max)}`)(),
    ],
  ])("says more are left only when one was left past maxMatches in the %s", (_name, html, run) => {
    document.body.innerHTML = html;

    expect(run(2)).toMatchObject({ more: true });
    expect(run(2).matches).toHaveLength(2);
    expect(run(3).more).toBe(false);
  });
});
