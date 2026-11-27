import { createHmac, webcrypto } from "crypto";
import { TextEncoder } from "util";
import { getMessageSignature } from "../auth";

describe("getMessageSignature", () => {
  const subtle = webcrypto.subtle as unknown as SubtleCrypto;
  let importKey: jest.SpyInstance;

  beforeAll(() => {
    Object.defineProperty(globalThis, "crypto", {
      value: { subtle },
      configurable: true,
    });
    Object.defineProperty(globalThis, "TextEncoder", { value: TextEncoder, configurable: true });
  });

  beforeEach(() => {
    importKey = jest.spyOn(subtle, "importKey");
  });

  afterEach(() => {
    importKey.mockRestore();
  });

  const expected = (message: string, secret: string) =>
    createHmac("sha256", secret).update(message).digest("hex");

  it("signs with HMAC-SHA256 and imports the key once per secret", async () => {
    expect(await getMessageSignature("hello", "s1")).toBe(expected("hello", "s1"));
    expect(await getMessageSignature("world", "s1")).toBe(expected("world", "s1"));
    expect(importKey).toHaveBeenCalledTimes(1);

    expect(await getMessageSignature("hello", "s2")).toBe(expected("hello", "s2"));
    expect(importKey).toHaveBeenCalledTimes(2);
  });

  it("refuses an empty secret", async () => {
    await expect(getMessageSignature("hello", "")).rejects.toThrow("Secret key is empty");
  });
});
