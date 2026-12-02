import { sealTransferDetails } from "./transfer-details";
import { PayoutAccountsService } from "./payout-accounts.service";
import { PAYOUT_FAILED_DESCRIPTION, PAYOUT_SETTLED_DESCRIPTION, PayoutsService } from "./payouts.service";

/**
 * MANUAL payouts: approval waits for finance (no RazorpayX job), finance marks the transfer paid (with the UTR) or failed. Transactions run
 * one at a time here, standing in for the payout row lock (SELECT .. FOR UPDATE) every state change takes.
 */
const PEPPER = "k".repeat(40);

describe("PayoutsService MANUAL payouts", () => {
  type Row = Record<string, unknown>;
  function setup(opts: { method?: "MANUAL" | "RAZORPAYX"; payout?: Row; account?: Row; configured?: boolean } = {}) {
    const payout: Row = {
      id: "P1",
      status: "REQUESTED",
      method: "RAZORPAYX",
      requestedBy: "seller",
      approvedBy: null,
      payoutAccountId: "A1",
      amountPaise: 100_000n,
      tdsPaise: 1_000n,
      tdsBps: 100,
      ownerType: "USER",
      ownerId: "U1",
      mode: "IMPS",
      razorpayxPayoutId: null,
      utr: null,
      failureReason: null,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      approvedAt: null,
      paidAt: null,
      ...opts.payout,
    };
    const account: Row = {
      id: "A1",
      type: "BANK",
      status: "VERIFIED",
      reviewFlag: null,
      cooldownUntil: new Date(0),
      source: "MANUAL",
      transferDetails: "v1.sealed",
      razorpayxFundAccountId: null,
      ...opts.account,
    };
    let chain: Promise<unknown> = Promise.resolve();
    const prisma: Record<string, unknown> = {
      $queryRaw: async () => [],
      $transaction: (cb: (tx: unknown) => Promise<unknown>) => {
        const run = chain.then(() => cb(prisma));
        chain = run.catch(() => undefined);
        return run;
      },
      payout: {
        findUnique: async () => ({ ...payout }),
        findUniqueOrThrow: async () => ({ ...payout }),
        findMany: jest.fn(async () => []),
        update: async ({ data }: { data: Row }) => {
          // A real update is visible to the next transaction only after a tick, like a database round trip.
          await new Promise((r) => setTimeout(r, 5));
          return { ...Object.assign(payout, data) };
        },
      },
      payoutAccount: { findUnique: async () => ({ ...account }), findUniqueOrThrow: async () => ({ ...account }) },
    };
    const ledger = { post: jest.fn(), balancesFor: async () => ({ AVAILABLE: 0n, PENDING: 0n, PAYOUT_LOCKED: 100_000n }) };
    const accounts = { ensureSellerAccounts: async () => ({ AVAILABLE: "av", PAYOUT_LOCKED: "pl" }), platformAccount: async (k: string) => (k === "GATEWAY_CLEARING" ? "gc" : "tax") };
    const payoutAccounts = { blockReason: () => null, assertReadyFor: PayoutAccountsService.prototype.assertReadyFor };
    const outbox = { enqueue: jest.fn() };
    const settings = { get: jest.fn(async () => opts.method ?? "MANUAL") };
    const audit = { record: jest.fn() };
    const alerts = { raise: jest.fn() };
    const razorpayx = { createPayout: jest.fn(), findPayoutByReference: jest.fn() };
    const queue = { add: jest.fn() };
    const config = { kycPepper: PEPPER, razorpay: { keyId: "k", keySecret: "s" }, razorpayx: opts.configured === false ? {} : { accountNumber: "232323", webhookSecret: "wx" } };
    const svc = new PayoutsService(
      prisma as never,
      ledger as never,
      accounts as never,
      payoutAccounts as never,
      outbox as never,
      settings as never,
      audit as never,
      alerts as never,
      razorpayx as never,
      { now: () => new Date("2026-12-02T10:00:00Z") } as never,
      queue as never,
      config as never,
    );
    return { svc, payout, account, prisma: prisma as { payout: { findMany: jest.Mock } }, ledger, outbox, audit, queue, razorpayx, settings };
  }

  describe("approve", () => {
    it("under MANUAL records the method, leaves the payout APPROVED (waiting for the transfer) and queues no RazorpayX job", async () => {
      const { svc, payout, queue, audit, outbox } = setup({ method: "MANUAL" });
      const view = await svc.approve("finance", "P1");
      expect(payout).toMatchObject({ status: "APPROVED", method: "MANUAL", approvedBy: "finance" });
      expect(view).toMatchObject({ status: "APPROVED", method: "MANUAL" });
      expect(queue.add).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "payout.approve" }));
      expect(outbox.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "payout.approved", method: "MANUAL" }));
    });

    it("approving an APPROVED MANUAL payout again queues nothing", async () => {
      const { svc, queue } = setup({ payout: { status: "APPROVED", method: "MANUAL", approvedBy: "finance" } });
      await svc.approve("finance", "P1");
      expect(queue.add).not.toHaveBeenCalled();
    });

    it("under RAZORPAYX records the method and queues the send job (the existing flow)", async () => {
      const { svc, payout, queue } = setup({ method: "RAZORPAYX", account: { source: "RAZORPAYX", razorpayxFundAccountId: "fa_1", transferDetails: null } });
      await svc.approve("finance", "P1");
      expect(payout).toMatchObject({ status: "APPROVED", method: "RAZORPAYX" });
      expect(queue.add).toHaveBeenCalledTimes(1);
    });

    it("under RAZORPAYX refuses an account that was never set up at RazorpayX (409 PAYOUT_ACCOUNT_SETUP_REQUIRED), nothing changes", async () => {
      const { svc, payout, queue } = setup({ method: "RAZORPAYX" });
      await expect(svc.approve("finance", "P1")).rejects.toMatchObject({ code: "PAYOUT_ACCOUNT_SETUP_REQUIRED", status: 409 });
      expect(payout.status).toBe("REQUESTED");
      expect(queue.add).not.toHaveBeenCalled();
    });

    it("under MANUAL refuses an account whose full details were never stored (a RazorpayX account)", async () => {
      const { svc, payout } = setup({ method: "MANUAL", account: { source: "RAZORPAYX", razorpayxFundAccountId: "fa_1", transferDetails: null } });
      await expect(svc.approve("finance", "P1")).rejects.toMatchObject({ code: "PAYOUT_ACCOUNT_SETUP_REQUIRED", status: 409 });
      expect(payout.status).toBe("REQUESTED");
    });
  });

  describe("send / redrive", () => {
    it("send never calls RazorpayX for a MANUAL payout", async () => {
      const { svc, payout, razorpayx } = setup({ payout: { status: "APPROVED", method: "MANUAL" } });
      await svc.send("P1");
      await svc.send("P1", { recover: true });
      expect(razorpayx.createPayout).not.toHaveBeenCalled();
      expect(razorpayx.findPayoutByReference).not.toHaveBeenCalled();
      expect(payout.status).toBe("APPROVED");
    });

    it("the redrive only looks at RAZORPAYX payouts", async () => {
      const { svc, prisma } = setup();
      await svc.redriveStuck();
      expect(prisma.payout.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "APPROVED", method: "RAZORPAYX" }) }));
    });

    it("a RAZORPAYX payout is not sent while RazorpayX is not configured: it stays APPROVED for a retry, nothing is refunded", async () => {
      const { svc, payout, razorpayx, ledger } = setup({ configured: false, payout: { status: "APPROVED", method: "RAZORPAYX" }, account: { source: "RAZORPAYX", razorpayxFundAccountId: "fa_1" } });
      await expect(svc.send("P1")).rejects.toMatchObject({ code: "PAYOUT_GATEWAY_ERROR" });
      expect(razorpayx.createPayout).not.toHaveBeenCalled();
      expect(payout.status).toBe("APPROVED");
      expect(ledger.post).not.toHaveBeenCalled();
    });
  });

  describe("markPaid", () => {
    const awaiting = { status: "APPROVED", method: "MANUAL", approvedBy: "approver", approvedAt: new Date("2026-12-02T09:00:00Z") };

    it("settles the ledger exactly as a processed RazorpayX payout, stores the UTR and tells the seller (with the reference)", async () => {
      const { svc, payout, ledger, outbox, audit } = setup({ payout: awaiting });
      const view = await svc.markPaid("checker", "P1", "UTR123456789", "paid from HDFC current");
      expect(payout).toMatchObject({ status: "PAID", utr: "UTR123456789", settledBy: "checker", settlementNote: "paid from HDFC current" });
      expect(view).toMatchObject({ status: "PAID", utr: "UTR123456789", method: "MANUAL" });
      expect(ledger.post).toHaveBeenCalledTimes(1);
      expect(ledger.post).toHaveBeenCalledWith(expect.anything(), {
        refType: "PAYOUT",
        refId: "P1",
        description: PAYOUT_SETTLED_DESCRIPTION,
        lines: [
          { accountId: "pl", amountPaise: -100_000n },
          { accountId: "gc", amountPaise: 99_000n },
          { accountId: "tax", amountPaise: 1_000n },
        ],
      });
      expect(outbox.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "payout.settled", payoutId: "P1", utr: "UTR123456789" }));
      expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "payout.mark_paid", actorId: "checker", targetId: "P1" }));
    });

    it("the approver or the requester cannot mark it paid (403 PAYOUT_SELF_SETTLEMENT)", async () => {
      for (const who of ["approver", "seller"]) {
        const { svc, payout, ledger } = setup({ payout: awaiting });
        await expect(svc.markPaid(who, "P1", "UTR1", undefined)).rejects.toMatchObject({ code: "PAYOUT_SELF_SETTLEMENT", status: 403 });
        expect(payout.status).toBe("APPROVED");
        expect(ledger.post).not.toHaveBeenCalled();
      }
    });

    it("only an APPROVED MANUAL payout can be marked (409 PAYOUT_NOT_AWAITING_TRANSFER)", async () => {
      for (const p of [{ status: "APPROVED", method: "RAZORPAYX" }, { status: "REQUESTED", method: "MANUAL" }, { status: "PROCESSING", method: "RAZORPAYX" }, { status: "REJECTED", method: "MANUAL" }]) {
        const { svc, ledger } = setup({ payout: { ...awaiting, ...p } });
        await expect(svc.markPaid("checker", "P1", "UTR1", undefined)).rejects.toMatchObject({ code: "PAYOUT_NOT_AWAITING_TRANSFER", status: 409 });
        expect(ledger.post).not.toHaveBeenCalled();
      }
    });

    it("a double click (two concurrent calls with the same UTR) settles once and both get the PAID payout", async () => {
      const { svc, payout, ledger, outbox } = setup({ payout: awaiting });
      const [a, b] = await Promise.all([svc.markPaid("checker", "P1", "UTR1", undefined), svc.markPaid("checker", "P1", "UTR1", undefined)]);
      expect(a.status).toBe("PAID");
      expect(b.status).toBe("PAID");
      expect(payout.status).toBe("PAID");
      expect(ledger.post).toHaveBeenCalledTimes(1);
      expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    });

    it("a second call with a different UTR, or after it was marked failed, is refused", async () => {
      const paid = setup({ payout: { ...awaiting, status: "PAID", utr: "UTR1" } });
      await expect(paid.svc.markPaid("checker", "P1", "UTR2", undefined)).rejects.toMatchObject({ code: "PAYOUT_NOT_AWAITING_TRANSFER" });
      const failed = setup({ payout: { ...awaiting, status: "FAILED" } });
      await expect(failed.svc.markPaid("checker", "P1", "UTR1", undefined)).rejects.toMatchObject({ code: "PAYOUT_NOT_AWAITING_TRANSFER" });
      expect(paid.ledger.post).not.toHaveBeenCalled();
      expect(failed.ledger.post).not.toHaveBeenCalled();
    });
  });

  describe("markFailed", () => {
    const awaiting = { status: "APPROVED", method: "MANUAL", approvedBy: "approver" };

    it("returns the locked funds like a failed payout and tells the seller", async () => {
      const { svc, payout, ledger, outbox, audit } = setup({ payout: awaiting });
      const view = await svc.markFailed("checker", "P1", "bank returned: account closed");
      expect(payout).toMatchObject({ status: "FAILED", failureReason: "MANUAL_TRANSFER_FAILED", settledBy: "checker", settlementNote: "bank returned: account closed" });
      expect(view.status).toBe("FAILED");
      expect(ledger.post).toHaveBeenCalledWith(expect.anything(), {
        refType: "PAYOUT",
        refId: "P1",
        description: PAYOUT_FAILED_DESCRIPTION,
        lines: [
          { accountId: "pl", amountPaise: -100_000n },
          { accountId: "av", amountPaise: 100_000n },
        ],
      });
      expect(outbox.enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "payout.failed", outcome: "FAILED", reason: "MANUAL_TRANSFER_FAILED" }));
      expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "payout.mark_failed", actorId: "checker" }));
    });

    it("is idempotent under concurrent calls and refused once the payout is PAID", async () => {
      const { svc, ledger } = setup({ payout: awaiting });
      await Promise.all([svc.markFailed("checker", "P1", "x"), svc.markFailed("checker", "P1", "x")]);
      expect(ledger.post).toHaveBeenCalledTimes(1);
      const paid = setup({ payout: { ...awaiting, status: "PAID", utr: "U" } });
      await expect(paid.svc.markFailed("checker", "P1", "x")).rejects.toMatchObject({ code: "PAYOUT_NOT_AWAITING_TRANSFER" });
    });

    it("the approver cannot mark it failed either", async () => {
      const { svc } = setup({ payout: awaiting });
      await expect(svc.markFailed("approver", "P1", "x")).rejects.toMatchObject({ code: "PAYOUT_SELF_SETTLEMENT" });
    });
  });
  describe("transferDetails", () => {
    it("opens the sealed account number for finance and audits the read (without the number)", async () => {
      const { svc, audit } = setup({ payout: { status: "APPROVED", method: "MANUAL" }, account: { holderName: "Asha Rao", ifsc: "HDFC0001234", transferDetails: sealTransferDetails(PEPPER, { accountNumber: "123456789012" }) } });
      const d = await svc.transferDetails("finance", "P1");
      expect(d).toMatchObject({ payoutId: "P1", type: "BANK", holderName: "Asha Rao", ifsc: "HDFC0001234", accountNumber: "123456789012", vpa: null, netPaise: "99000", mode: "IMPS" });
      expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "payout.view_transfer_details", actorId: "finance", targetId: "P1" }));
      expect(JSON.stringify(audit.record.mock.calls)).not.toContain("123456789012");
    });

    it("is 409 PAYOUT_TRANSFER_DETAILS_UNAVAILABLE when nothing (readable) is stored", async () => {
      for (const transferDetails of [null, "v1.garbage"]) {
        const { svc } = setup({ account: { transferDetails } });
        await expect(svc.transferDetails("finance", "P1")).rejects.toMatchObject({ code: "PAYOUT_TRANSFER_DETAILS_UNAVAILABLE", status: 409 });
      }
    });
  });
});
