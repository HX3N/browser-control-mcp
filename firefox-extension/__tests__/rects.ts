// Gives every element the same box, since jsdom lays nothing out.
export function stubRects(box: Partial<DOMRect>): void {
  const original = Element.prototype.getBoundingClientRect;

  beforeAll(() => {
    Element.prototype.getBoundingClientRect = () => ({ ...box }) as DOMRect;
  });

  afterAll(() => {
    Element.prototype.getBoundingClientRect = original;
  });
}
