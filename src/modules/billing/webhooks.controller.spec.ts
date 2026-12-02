import { createHmac } from "node:crypto";
import { WebhooksController } from "./webhooks.controller";

/** With RazorpayX not configured the endpoint must refuse everything: an empty HMAC key would let anyone sign a payout event. */
describe("WebhooksController RazorpayX endpoint without a secret", () => {
  const body = Buffer.from(JSON.stringify({ event: "payout.processed", payload: {} }));
  const req = (signature: string) => ({ rawBody: body, headers: { "x-razorpay-signature": signature, "x-razorpay-event-id": "evt_1" } }) as never;
  const prisma = { webhookEvent: { create: jest.fn() } };
  const queue = { add: jest.fn(), getJob: jest.fn() };

  it.each([undefined, ""])("rejects a request signed with an empty key when the secret is %p", async (webhookSecret) => {
    const config = { razorpay: { webhookSecret: "rzp" }, razorpayx: { accountNumber: undefined, webhookSecret } };
    const ctrl = new WebhooksController(prisma as never, config as never, queue as never);
    const forged = createHmac("sha256", "").update(body).digest("hex");
    await expect(ctrl.razorpayx(req(forged))).rejects.toMatchObject({ code: "WEBHOOK_NOT_CONFIGURED", status: 503 });
    expect(prisma.webhookEvent.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });
});
