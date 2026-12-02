import { PayoutAccountsService } from "./payout-accounts.service";
import { openTransferDetails } from "./transfer-details";

const pepper = "k".repeat(40);

describe("PayoutAccountsService with payout_method MANUAL", () => {
  function setup(method: "MANUAL" | "RAZORPAYX") {
    const created: Record<string, unknown>[] = [];
    const prisma: Record<string, unknown> = {
      $executeRaw: async () => 0,
      $transaction: (cb: (tx: unknown) => Promise<unknown>) => cb(prisma),
      payoutAccount: {
        findFirst: async () => null,
        update: jest.fn(),
        updateMany: jest.fn(),
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { panNameMatch: null, reviewFlag: null, failureReason: null, verifiedAt: null, createdAt: new Date(), ...data };
          created.push(row);
          return row;
        },
      },
    };
    const razorpayx = { createContact: jest.fn(), createFundAccount: jest.fn(), validateFundAccount: jest.fn() };
    const settings = { get: jest.fn(async () => method) };
    const svc = new PayoutAccountsService(
      prisma as never,
      razorpayx as never,
      { kycPepper: pepper } as never,
      { record: jest.fn() } as never,
      { raise: jest.fn() } as never,
      { enqueue: jest.fn() } as never,
      { now: () => new Date("2026-12-02T10:00:00Z") } as never,
      settings as never,
    );
    return { svc, razorpayx, created };
  }

  const owner = { ownerType: "USER" as const, ownerId: "U1" };

  it("stores a bank account without calling RazorpayX: usable at once, marked not verified by RazorpayX, full number sealed", async () => {
    const { svc, razorpayx, created } = setup("MANUAL");
    const view = await svc.put(owner, "U1", { type: "BANK", bank: { ifsc: "HDFC0001234", accountNumber: "123456789012", holderName: "Asha Rao" }, pan: "ABCDE1234F", contactName: "Asha Rao" });
    expect(razorpayx.createContact).not.toHaveBeenCalled();
    expect(razorpayx.createFundAccount).not.toHaveBeenCalled();
    expect(razorpayx.validateFundAccount).not.toHaveBeenCalled();
    const row = created[0];
    expect(row).toMatchObject({ source: "MANUAL", status: "VERIFIED", razorpayxContactId: null, razorpayxFundAccountId: null, accountLast4: "9012", ifsc: "HDFC0001234" });
    expect(row.verifiedAt ?? null).toBeNull();
    expect(JSON.stringify(row)).not.toContain("123456789012");
    expect(openTransferDetails(pepper, row.transferDetails as string)).toEqual({ accountNumber: "123456789012" });
    expect(view).toMatchObject({ status: "VERIFIED", source: "MANUAL", accountLast4: "9012" });
  });

  it("stores a UPI id the same way", async () => {
    const { svc, created } = setup("MANUAL");
    await svc.put(owner, "U1", { type: "UPI", upi: { vpa: "asha@okhdfc" }, pan: "ABCDE1234F", contactName: "Asha Rao" });
    expect(created[0]).toMatchObject({ source: "MANUAL", vpaMasked: "as***@okhdfc" });
    expect(openTransferDetails(pepper, created[0].transferDetails as string)).toEqual({ vpa: "asha@okhdfc" });
  });

  it("under RAZORPAYX still goes through RazorpayX and stores no full details", async () => {
    const { svc, razorpayx, created } = setup("RAZORPAYX");
    razorpayx.createContact.mockResolvedValue({ id: "cont_1" });
    razorpayx.createFundAccount.mockResolvedValue({ id: "fa_1", accountType: "bank_account" });
    razorpayx.validateFundAccount.mockResolvedValue({ id: "fav_1" });
    await svc.put(owner, "U1", { type: "BANK", bank: { ifsc: "HDFC0001234", accountNumber: "123456789012", holderName: "Asha Rao" }, pan: "ABCDE1234F", contactName: "Asha Rao" });
    expect(created[0]).toMatchObject({ source: "RAZORPAYX", razorpayxFundAccountId: "fa_1", transferDetails: null });
    expect(created[0].status).toBeUndefined(); // the column default: PENDING until the validation webhook
  });

  describe("assertReadyFor", () => {
    const { svc } = setup("MANUAL");
    it("RAZORPAYX needs a RazorpayX fund account", () => {
      expect(() => svc.assertReadyFor({ razorpayxFundAccountId: null, transferDetails: "v1.x" }, "RAZORPAYX")).toThrow(expect.objectContaining({ code: "PAYOUT_ACCOUNT_SETUP_REQUIRED", status: 409 }));
      expect(() => svc.assertReadyFor({ razorpayxFundAccountId: "fa_1", transferDetails: null }, "RAZORPAYX")).not.toThrow();
    });
    it("MANUAL needs the stored transfer details", () => {
      expect(() => svc.assertReadyFor({ razorpayxFundAccountId: "fa_1", transferDetails: null }, "MANUAL")).toThrow(expect.objectContaining({ code: "PAYOUT_ACCOUNT_SETUP_REQUIRED" }));
      expect(() => svc.assertReadyFor({ razorpayxFundAccountId: null, transferDetails: "v1.x" }, "MANUAL")).not.toThrow();
    });
  });
});
