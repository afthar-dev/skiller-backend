import { openTransferDetails, sealTransferDetails } from "./transfer-details";

describe("transfer details sealing", () => {
  const pepper = "p".repeat(40);

  it("round-trips bank and UPI details and never stores them in clear", () => {
    const bank = sealTransferDetails(pepper, { accountNumber: "123456789012" });
    expect(bank).not.toContain("123456789012");
    expect(openTransferDetails(pepper, bank)).toEqual({ accountNumber: "123456789012" });
    const upi = sealTransferDetails(pepper, { vpa: "asha@okhdfc" });
    expect(upi).not.toContain("asha");
    expect(openTransferDetails(pepper, upi)).toEqual({ vpa: "asha@okhdfc" });
  });

  it("uses a fresh IV each time", () => {
    expect(sealTransferDetails(pepper, { accountNumber: "1" })).not.toBe(sealTransferDetails(pepper, { accountNumber: "1" }));
  });

  it("returns null for a different key or a tampered value", () => {
    const sealed = sealTransferDetails(pepper, { accountNumber: "123456789012" });
    expect(openTransferDetails("q".repeat(40), sealed)).toBeNull();
    const raw = Buffer.from(sealed.slice(3), "base64url");
    raw[raw.length - 1] ^= 1;
    expect(openTransferDetails(pepper, `v1.${raw.toString("base64url")}`)).toBeNull();
    expect(openTransferDetails(pepper, "garbage")).toBeNull();
  });
});
