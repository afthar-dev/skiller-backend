import { randomUUID } from "node:crypto";
import request from "supertest";
import { APP_CONFIG } from "../../src/common/config/config.module";
import { loadConfig } from "../../src/common/config/config.schema";
import { PrismaService } from "../../src/common/prisma/prisma.service";
import { FakeRazorpayXClient, PayoutMaintenanceProcessor, RAZORPAYX_CLIENT, ReconciliationService } from "../../src/modules/billing";
import { istDateOf } from "../../src/modules/billing/ist";
import { RolesService } from "../../src/modules/rbac";
import { AccountsService, LedgerService } from "../../src/modules/wallet";
import { createAuthTestApp, type AuthTestApp } from "../support/auth-app";
import { payoutHelpers, randomAccountNumber, until, type Session } from "../support/payouts";

/**
 * payout_method MANUAL (the default): accounts never touch RazorpayX, approval waits for finance, and a second finance person marks the
 * transfer paid (with the UTR) or failed. The ledger ends exactly where a RazorpayX payout would.
 */
describe("manual payouts", () => {
  let t: AuthTestApp;
  let prisma: PrismaService;
  let ledger: LedgerService;
  let accts: AccountsService;
  let h: ReturnType<typeof payoutHelpers>;
  const fakeX = new FakeRazorpayXClient({ webhookSecret: "razorpayx-webhook-secret-for-tests" });
  const http = () => request(t.app.getHttpServer());
  const auth = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
  type Ready = Session & { accountId: string };

  /** A finance admin with a fresh step-up (re-made whenever the fake clock has moved on enough to expire it). */
  async function financeAdmin(): Promise<Session> {
    const s = await t.login();
    await t.app.get(RolesService).grantSystem(s.userId, "finance_admin");
    await h.stepUp(s);
    return s;
  }
  let approver: Session;
  let checker: Session;

  async function fund(userId: string, paise: bigint) {
    await prisma.$transaction(async (tx) => {
      const seller = await accts.ensureSellerAccounts(tx, "USER", userId);
      const clearing = await accts.platformAccount("GATEWAY_CLEARING", tx);
      await ledger.post(tx, { refType: "TEST_FUND", refId: randomUUID(), description: "fund", lines: [{ accountId: clearing, amountPaise: -paise }, { accountId: seller.AVAILABLE, amountPaise: paise }] });
    });
  }

  async function ready(paise = 200_000n, body: object = h.bankBody()): Promise<Ready> {
    const s = await h.creatorWithAccount(body);
    await fund(s.userId, paise);
    await h.stepUp(s);
    return s;
  }

  const requestPayout = (s: Session, amountPaise: string) => http().post("/v1/wallet/payouts").set(auth(s)).set("Idempotency-Key", randomUUID()).send({ amountPaise });
  const approve = (id: string, who: Session) => http().post(`/v1/admin/payouts/${id}/approve`).set(auth(who)).send({});
  const markPaid = (id: string, who: Session, body: object) => http().post(`/v1/admin/payouts/${id}/mark-paid`).set(auth(who)).send(body);
  const markFailed = (id: string, who: Session, body: object) => http().post(`/v1/admin/payouts/${id}/mark-failed`).set(auth(who)).send(body);
  const payoutRow = (id: string) => prisma.payout.findUniqueOrThrow({ where: { id } });

  async function entry(payoutId: string, description: string) {
    const e = await prisma.journalEntry.findUnique({ where: { refType_refId_description: { refType: "PAYOUT", refId: payoutId, description } }, include: { lines: { include: { account: true } } } });
    if (!e) return null;
    const byKind: Record<string, bigint> = {};
    for (const l of e.lines) byKind[l.account.kind] = (byKind[l.account.kind] ?? 0n) + l.amountPaise;
    return { byKind, count: e.lines.length };
  }

  /** A payout requested and approved under MANUAL: APPROVED, waiting for the transfer. */
  async function awaitingTransfer(s: Ready, amount = "100000") {
    const res = await requestPayout(s, amount);
    expect(res.status).toBe(201);
    const ok = await approve(res.body.id, approver);
    expect(ok.status).toBe(200);
    return ok.body as { id: string; status: string; method: string };
  }

  beforeAll(async () => {
    t = await createAuthTestApp({}, (b) => b.overrideProvider(RAZORPAYX_CLIENT).useValue(fakeX));
    prisma = t.app.get(PrismaService);
    ledger = t.app.get(LedgerService);
    accts = t.app.get(AccountsService);
    h = payoutHelpers(t, prisma, fakeX);
    await h.setPayoutMethod(null); // the default: MANUAL
    approver = await financeAdmin();
    checker = await financeAdmin();
  });
  afterAll(async () => {
    await h?.setPayoutMethod(null);
    await t?.close();
  });

  it("an account added under MANUAL never calls RazorpayX, is usable at once and is marked not verified by RazorpayX", async () => {
    const calls = fakeX.calls.length;
    const s = await h.creator();
    await h.stepUp(s);
    const accountNumber = randomAccountNumber();
    const res = await h.putAccount(s, h.bankBody({ accountNumber }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "VERIFIED", source: "MANUAL", accountLast4: accountNumber.slice(-4) });
    expect(fakeX.calls.length).toBe(calls);
    const row = await prisma.payoutAccount.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row).toMatchObject({ source: "MANUAL", razorpayxContactId: null, razorpayxFundAccountId: null });
    expect(JSON.stringify(row)).not.toContain(accountNumber);
    expect(JSON.stringify(res.body)).not.toContain(accountNumber);
  });

  it("approve leaves it APPROVED with method MANUAL: no RazorpayX job, the redrive ignores it, the seller is told it will be transferred", async () => {
    const s = await ready();
    const p = await awaitingTransfer(s);
    expect(p).toMatchObject({ status: "APPROVED", method: "MANUAL" });
    t.clock.advance(10 * 60_000);
    expect(await t.app.get(PayoutMaintenanceProcessor).redrive()).toBe(0);
    expect(await payoutRow(p.id)).toMatchObject({ status: "APPROVED", method: "MANUAL", razorpayxPayoutId: null });
    expect(fakeX.callsTo("createPayout")).toHaveLength(0);
    const note = await until(() => prisma.notification.findFirst({ where: { userId: s.userId, type: "payout.approved" } }));
    expect(note.body).toMatch(/transfer it/);
    approver = await financeAdmin(); // the clock moved past the step-up window
    checker = await financeAdmin();
  });

  it("finance sees the full transfer details (payout.approve only, audited); the seller's own views stay masked", async () => {
    const accountNumber = randomAccountNumber();
    const s = await ready(200_000n, h.bankBody({ accountNumber, holderName: "Asha Rao" }));
    const p = await awaitingTransfer(s);
    const res = await http().get(`/v1/admin/payouts/${p.id}/transfer-details`).set(auth(checker));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ payoutId: p.id, method: "MANUAL", type: "BANK", holderName: "Asha Rao", accountNumber, vpa: null, netPaise: "100000" });
    expect((await http().get(`/v1/admin/payouts/${p.id}/transfer-details`).set(auth(s))).status).toBe(403);
    const admin = await http().get(`/v1/admin/payouts/${p.id}`).set(auth(checker));
    expect(admin.body.destination).toMatchObject({ source: "MANUAL", transferDetailsAvailable: true });
    expect(JSON.stringify(admin.body)).not.toContain(accountNumber);
    const audit = await prisma.auditLog.findFirst({ where: { action: "payout.view_transfer_details", targetId: p.id, actorId: checker.userId } });
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain(accountNumber);
  });

  it("mark paid: someone other than the approver, step-up, UTR required; settles like a processed RazorpayX payout and tells the seller with the reference", async () => {
    const s = await ready(200_000n);
    const p = await awaitingTransfer(s);
    expect((await markPaid(p.id, approver, { utr: "UTR000111222" })).body.error.code).toBe("PAYOUT_SELF_SETTLEMENT");
    expect((await markPaid(p.id, checker, {})).status).toBe(400);
    expect((await markPaid(p.id, checker, { utr: "bad utr!" })).status).toBe(400);
    const noStepUp = await t.login();
    await t.app.get(RolesService).grantSystem(noStepUp.userId, "finance_admin");
    expect((await markPaid(p.id, noStepUp, { utr: "UTR000111222" })).body.error.code).toBe("STEP_UP_REQUIRED");

    const [a, b] = await Promise.all([markPaid(p.id, checker, { utr: "UTR000111222", note: "HDFC current a/c" }), markPaid(p.id, checker, { utr: "UTR000111222", note: "HDFC current a/c" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body).toMatchObject({ status: "PAID", method: "MANUAL", utr: "UTR000111222", settledBy: checker.userId, settlementNote: "HDFC current a/c" });
    expect(await entry(p.id, "payout_settled")).toEqual({ byKind: { PAYOUT_LOCKED: -100_000n, GATEWAY_CLEARING: 100_000n }, count: 2 });
    expect(await ledger.balancesFor("USER", s.userId)).toMatchObject({ AVAILABLE: 100_000n, PAYOUT_LOCKED: 0n });
    expect((await markPaid(p.id, checker, { utr: "UTR999" })).body.error.code).toBe("PAYOUT_NOT_AWAITING_TRANSFER");
    expect((await markFailed(p.id, checker, { note: "x" })).body.error.code).toBe("PAYOUT_NOT_AWAITING_TRANSFER");

    const note = await until(() => prisma.notification.findFirst({ where: { userId: s.userId, type: "payout.paid" } }));
    expect(note.body).toContain("UTR000111222");
    const mine = await http().get("/v1/wallet/payouts").set(auth(s));
    expect(mine.body.items[0]).toMatchObject({ id: p.id, status: "PAID", utr: "UTR000111222" });
    expect(mine.body.items[0]).not.toHaveProperty("settlementNote");
    expect(await prisma.auditLog.count({ where: { action: "payout.mark_paid", targetId: p.id } })).toBe(1);
  });

  it("mark failed: note required; the locked funds come back exactly as for a failed payout and the seller is told", async () => {
    const s = await ready(200_000n);
    const p = await awaitingTransfer(s);
    expect((await markFailed(p.id, checker, {})).status).toBe(400);
    const res = await markFailed(p.id, checker, { note: "Bank returned it: account closed" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "FAILED", failureReason: "MANUAL_TRANSFER_FAILED" });
    expect((await markFailed(p.id, checker, { note: "again" })).status).toBe(200); // idempotent
    expect(await entry(p.id, "payout_failed")).toEqual({ byKind: { PAYOUT_LOCKED: -100_000n, AVAILABLE: 100_000n }, count: 2 });
    expect(await ledger.balancesFor("USER", s.userId)).toMatchObject({ AVAILABLE: 200_000n, PAYOUT_LOCKED: 0n });
    const note = await until(() => prisma.notification.findFirst({ where: { userId: s.userId, type: "payout.failed" } }));
    expect(note.body).toMatch(/did not go through/);
  });

  it("a RazorpayX payout cannot be marked by hand", async () => {
    const s = await ready(200_000n);
    const res = await requestPayout(s, "100000");
    await prisma.payout.update({ where: { id: res.body.id }, data: { status: "APPROVED", method: "RAZORPAYX", approvedBy: approver.userId } });
    expect((await markPaid(res.body.id, checker, { utr: "UTR000111222" })).body.error.code).toBe("PAYOUT_NOT_AWAITING_TRANSFER");
    // Put it back so nothing tries to send it.
    await prisma.payout.update({ where: { id: res.body.id }, data: { status: "REJECTED" } });
  });

  it("switching to RAZORPAYX never moves a payout already approved as MANUAL, and a MANUAL account must be added again", async () => {
    const s = await ready(400_000n);
    const p = await awaitingTransfer(s);
    const queued = await requestPayout(s, "100000"); // requested under MANUAL, decided after the switch
    expect(queued.status).toBe(201);
    await h.setPayoutMethod("RAZORPAYX");
    try {
      t.clock.advance(10 * 60_000);
      expect(await t.app.get(PayoutMaintenanceProcessor).redrive()).toBe(0);
      expect(await payoutRow(p.id)).toMatchObject({ status: "APPROVED", method: "MANUAL" });
      approver = await financeAdmin();
      checker = await financeAdmin();
      expect((await markPaid(p.id, checker, { utr: "UTR555666777" })).status).toBe(200);

      const blocked = await approve(queued.body.id, approver);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe("PAYOUT_ACCOUNT_SETUP_REQUIRED");
      expect((await payoutRow(queued.body.id)).status).toBe("REQUESTED");
      await h.stepUp(s);
      const again = await requestPayout(s, "50000");
      expect(again.body.error.code).toBe("PAYOUT_ACCOUNT_SETUP_REQUIRED");
    } finally {
      await h.setPayoutMethod(null);
    }
  });

  it("the finance summary and the reconciliation include manual payouts", async () => {
    const day = istDateOf(t.clock.now());
    const summary = async () => (await http().get(`/v1/admin/finance/summary?from=${day}&to=${day}`).set(auth(checker))).body as Record<string, string | number>;
    const before = await summary();
    const s = await ready(400_000n);
    const waiting = await awaitingTransfer(s, "100000");
    const paid = await awaitingTransfer(s, "50000");
    expect((await markPaid(paid.id, checker, { utr: "UTR123123123" })).status).toBe(200);
    const after = await summary();
    expect(BigInt(after.payoutsAwaitingTransferPaise) - BigInt(before.payoutsAwaitingTransferPaise)).toBe(100_000n);
    expect(Number(after.payoutsAwaitingTransferCount) - Number(before.payoutsAwaitingTransferCount)).toBe(1);
    expect(BigInt(after.payoutsPaidPaise) - BigInt(before.payoutsPaidPaise)).toBe(50_000n);
    expect(BigInt(after.payoutsPendingPaise) - BigInt(before.payoutsPendingPaise)).toBe(100_000n);

    const run = await t.app.get(ReconciliationService).run(day);
    const manual = (run.details as { manualPayouts: { paidCount: number; awaitingTransferCount: number; paidWithoutReference: unknown[] } }).manualPayouts;
    expect(manual.paidCount).toBeGreaterThanOrEqual(1);
    expect(manual.awaitingTransferCount).toBeGreaterThanOrEqual(1);
    expect(manual.paidWithoutReference).toEqual([]);
    expect((await payoutRow(waiting.id)).status).toBe("APPROVED");
  });

  describe("without RazorpayX configured", () => {
    let bare: AuthTestApp;
    beforeAll(async () => {
      const real = loadConfig(process.env);
      bare = await createAuthTestApp({}, (b) => b.overrideProvider(RAZORPAYX_CLIENT).useValue(fakeX).overrideProvider(APP_CONFIG).useValue({ ...real, razorpayx: { accountNumber: undefined, webhookSecret: undefined } }));
    });
    afterAll(() => bare?.close());

    it("switching payout_method to RAZORPAYX is refused with 409 PAYOUT_METHOD_NOT_CONFIGURED", async () => {
      const hb = payoutHelpers(bare, prisma, fakeX);
      const admin = await bare.login();
      await bare.app.get(RolesService).grantSystem(admin.userId, "super_admin");
      await hb.stepUp(admin);
      const res = await request(bare.app.getHttpServer()).put("/v1/admin/settings").set(auth(admin)).send({ key: "payout_method", value: "RAZORPAYX" });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("PAYOUT_METHOD_NOT_CONFIGURED");
      expect(await prisma.platformSetting.findUnique({ where: { key: "payout_method" } })).toBeNull();
      expect((await request(bare.app.getHttpServer()).put("/v1/admin/settings").set(auth(admin)).send({ key: "payout_method", value: "MANUAL" })).status).toBe(200);
      await hb.setPayoutMethod(null);
    });

    it("the RazorpayX webhook endpoint refuses every request (503 WEBHOOK_NOT_CONFIGURED)", async () => {
      const hook = fakeX.payoutWebhook("payout.processed", "pout_any");
      let r = request(bare.app.getHttpServer()).post("/v1/webhooks/razorpayx");
      for (const [k, v] of Object.entries(hook.headers)) r = r.set(k, v);
      const res = await r.send(hook.body);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("WEBHOOK_NOT_CONFIGURED");
    });
  });
});
