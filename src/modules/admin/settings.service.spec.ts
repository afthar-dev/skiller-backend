import { SettingsService } from "./settings.service";

describe("SettingsService.set payout_method", () => {
  function setup(razorpayx: { accountNumber?: string; webhookSecret?: string }) {
    const prisma: Record<string, unknown> = {
      $transaction: (cb: (tx: unknown) => Promise<unknown>) => cb(prisma),
      platformSetting: { findUnique: jest.fn(async () => null), upsert: jest.fn(async () => ({})) },
    };
    const audit = { record: jest.fn() };
    const redis = { del: jest.fn(async () => 1) };
    const config = { razorpay: { keyId: "rzp_key", keySecret: "rzp_secret", webhookSecret: "w1" }, razorpayx: razorpayx };
    const svc = new SettingsService(prisma as never, audit as never, redis as never, config as never);
    return { svc, prisma: prisma as { platformSetting: { upsert: jest.Mock } }, audit };
  }

  it("refuses RAZORPAYX with 409 PAYOUT_METHOD_NOT_CONFIGURED when RazorpayX is not configured, writing nothing", async () => {
    for (const rx of [{}, { accountNumber: "232323" }, { webhookSecret: "w2" }]) {
      const { svc, prisma, audit } = setup(rx);
      await expect(svc.set("admin", "payout_method", "RAZORPAYX")).rejects.toMatchObject({ code: "PAYOUT_METHOD_NOT_CONFIGURED", status: 409 });
      expect(prisma.platformSetting.upsert).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    }
  });

  it("allows RAZORPAYX when configured, and MANUAL always (audited)", async () => {
    const ok = setup({ accountNumber: "232323", webhookSecret: "w2" });
    await expect(ok.svc.set("admin", "payout_method", "RAZORPAYX")).resolves.toEqual({ key: "payout_method", value: "RAZORPAYX" });
    const manual = setup({});
    await expect(manual.svc.set("admin", "payout_method", "MANUAL")).resolves.toEqual({ key: "payout_method", value: "MANUAL" });
    expect(manual.audit.record).toHaveBeenCalledWith(manual.prisma, expect.objectContaining({ action: "setting.update", targetId: "payout_method" }));
  });
});
