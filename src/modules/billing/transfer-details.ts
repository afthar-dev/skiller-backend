import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

/** What finance needs to pay a MANUAL payout account by hand: exactly one of the two. */
export type TransferDetails = { accountNumber: string; vpa?: never } | { vpa: string; accountNumber?: never };

const PREFIX = "v1.";

/** A 32-byte key derived from the KYC pepper for this one purpose (rotating KYC_PEPPER makes stored details unreadable: sellers re-add their account). */
const keyOf = (pepper: string) => createHmac("sha256", pepper).update("payout-transfer-details:v1").digest();

/** AES-256-GCM, random 12-byte IV: `v1.<base64url(iv | tag | ciphertext)>`. */
export function sealTransferDetails(pepper: string, details: TransferDetails): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(pepper), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(details), "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** The details, or null when the value cannot be opened (another key, tampered, not ours). */
export function openTransferDetails(pepper: string, sealed: string): TransferDetails | null {
  if (!sealed.startsWith(PREFIX)) return null;
  try {
    const raw = Buffer.from(sealed.slice(PREFIX.length), "base64url");
    if (raw.length < 29) return null;
    const decipher = createDecipheriv("aes-256-gcm", keyOf(pepper), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.accountNumber === "string") return { accountNumber: parsed.accountNumber };
    if (typeof parsed.vpa === "string") return { vpa: parsed.vpa };
    return null;
  } catch {
    return null;
  }
}
