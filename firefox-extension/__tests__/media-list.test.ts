import { buildMediaListCode, MediaListResult } from "../interaction-scripts";
import { stubRects } from "./rects";

function listMedia(includeHidden = false): MediaListResult {
  const code = buildMediaListCode(undefined, includeHidden);
  return new Function(`return ${code}`)() as MediaListResult;
}

describe("media list script", () => {
  stubRects({ left: 0, top: 0, width: 10, height: 10 });

  beforeEach(() => {
    document.body.innerHTML = `
      <img src="https://example.com/ghost.png" style="display:none" alt="ghost">
      <img src="https://example.com/shown.png" alt="shown">
    `;
  });

  it("counts hidden media without listing it", () => {
    const media = listMedia();

    expect(media.items.map((item) => item.alt)).toEqual(["shown"]);
    expect(media.hiddenItems).toBe(1);
    expect(media.totalItems).toBe(1);
  });

  it("lists hidden media after the visible items, marked hidden, when asked to", () => {
    const media = listMedia(true);

    expect(media.items.map((item) => [item.alt, item.hidden])).toEqual([
      ["shown", undefined],
      ["ghost", true],
    ]);
    expect(media.hiddenItems).toBe(1);
    expect(media.totalItems).toBe(2);
  });
});
