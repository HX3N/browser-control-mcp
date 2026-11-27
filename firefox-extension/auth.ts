function buf2hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer))
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}

let cachedKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function signingKey(secretKey: string): Promise<CryptoKey> {
  if (cachedKey?.secret !== secretKey) {
    const key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secretKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const entry = { secret: secretKey, key };
    cachedKey = entry;
    key.catch(() => {
      if (cachedKey === entry) {
        cachedKey = null;
      }
    });
  }
  return cachedKey!.key;
}

export async function getMessageSignature(
  message: string,
  secretKey: string
): Promise<string> {
  if (secretKey.length === 0) {
    throw new Error("Secret key is empty");
  }

  const rawSignature = await crypto.subtle.sign(
    { name: "HMAC" },
    await signingKey(secretKey),
    new TextEncoder().encode(message)
  );

  return buf2hex(rawSignature);
}
