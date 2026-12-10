const TOKEN_TTL_SECONDS = 24 * 60 * 60;

type TrackingPayload = {
  v: 1;
  orderId: string;
  exp: number;
};

function getSecret(): string {
  const secret = Deno.env.get("TRACKING_TOKEN_SECRET");

  if (!secret || secret.length < 32) {
    throw new Error("Tracking token secret is not configured.");
  }

  return secret;
}

function toBase64Url(value: string): string {
  return btoa(value)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(value: string): string {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  return atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sign(value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(getSecret()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(value),
  );

  return bytesToHex(new Uint8Array(signature));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}

export async function createTrackingToken(
  orderId: string,
): Promise<string> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) {
    throw new Error("Invalid order ID.");
  }

  const payload: TrackingPayload = {
    v: 1,
    orderId,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  };

  const encoded = toBase64Url(JSON.stringify(payload));
  const signature = await sign(encoded);

  return `${encoded}.${signature}`;
}

export async function verifyTrackingToken(
  token: string | null,
): Promise<string | null> {
  if (!token || token.length > 2048) return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [encoded, receivedSignature] = parts;

  if (!/^[a-f0-9]{64}$/i.test(receivedSignature)) {
    return null;
  }

  const expectedSignature = await sign(encoded);

  if (!constantTimeEqual(expectedSignature, receivedSignature)) {
    return null;
  }

  try {
    const payload = JSON.parse(
      fromBase64Url(encoded),
    ) as TrackingPayload;

    if (
      payload.v !== 1 ||
      typeof payload.orderId !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(payload.orderId) ||
      !Number.isInteger(payload.exp) ||
      payload.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }

    return payload.orderId;
  } catch {
    return null;
  }
}
