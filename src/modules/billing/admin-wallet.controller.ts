import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import type { AuthUser } from "../../common/auth/auth-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { parsePage } from "../../common/http/pagination";
import { ApiErrorResponse } from "../../common/openapi/error-response";
import { ApiPageResult, ApiResult } from "../../common/openapi/money";
import { ApiPagination, ApiZodBody, ApiZodQuery } from "../../common/openapi/zod-schema";
import { RequireStepUp } from "../identity";
import { RequirePermission } from "../rbac";
import { DATE_PATTERN, istWindow } from "./ist";
import { PayoutAccountsService } from "./payout-accounts.service";
import { PayoutsService } from "./payouts.service";
import { metaOf } from "./wallet.controller";

const payoutStatusSchema = z.enum(["REQUESTED", "APPROVED", "PROCESSING", "PAID", "REJECTED", "REVERSED", "FAILED", "MANUAL_REVIEW"]);
const rejectSchema = z.object({ note: z.string().trim().min(1).max(500).optional() }).strict();
const resolveSchema = z.object({ outcome: z.enum(["PAID", "RETURNED"]), note: z.string().trim().min(1).max(500) }).strict();
/** A bank / UPI transaction reference: UTRs are 12 to 22 characters; letters, digits and dashes are allowed for other bank formats. */
const markPaidSchema = z.object({ utr: z.string().trim().min(6).max(40).regex(/^[A-Za-z0-9-]+$/, "letters, digits and dashes only"), note: z.string().trim().min(1).max(500).optional() }).strict();
const markFailedSchema = z.object({ note: z.string().trim().min(1).max(500) }).strict();
const day = z.string().regex(DATE_PATTERN, "a calendar day, YYYY-MM-DD (India time)");
const listSchema = z.object({ status: payoutStatusSchema.optional(), ownerType: z.enum(["USER", "ORG"]).optional(), ownerId: z.string().min(1).max(100).optional(), from: day.optional(), to: day.optional() });
const clearFlagSchema = z.object({ flag: z.enum(["DUPLICATE_PAN", "NAME_MISMATCH"]), note: z.string().trim().min(1).max(500).optional() }).strict();

@ApiTags("Admin")
@Controller("admin")
export class AdminWalletController {
  constructor(
    private readonly accounts: PayoutAccountsService,
    private readonly payouts: PayoutsService,
  ) {}

  @Get("payout-accounts")
  @RequirePermission("wallet.view_any")
  @ApiOperation({ summary: "Payout accounts (masked), newest first. `flagged=true` lists those held for review, e.g. one PAN on two owners" })
  @ApiPagination()
  @ApiPageResult("AdminPayoutAccount")
  listAccounts(@Query() query: Record<string, unknown>) {
    const status = ["PENDING", "VERIFIED", "FAILED", "INACTIVE"].includes(query.status as string) ? (query.status as "PENDING" | "VERIFIED" | "FAILED" | "INACTIVE") : undefined;
    return this.accounts.listForReview({ flagged: query.flagged === "true", status }, parsePage(query));
  }

  @Post("payout-accounts/:id/clear-flag")
  @HttpCode(200)
  @RequirePermission("payout.approve")
  @RequireStepUp()
  @ApiOperation({ summary: "Clear a review flag (DUPLICATE_PAN or NAME_MISMATCH) after finance checked the account, so payouts to it go through again (step-up required, audited)" })
  @ApiZodBody(clearFlagSchema)
  @ApiErrorResponse(404, "PAYOUT_ACCOUNT_NOT_FOUND")
  @ApiErrorResponse(409, "PAYOUT_ACCOUNT_FLAG_NOT_SET: the account does not carry that flag.")
  @ApiResult(200, "AdminPayoutAccount")
  clearFlag(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() body: unknown, @Req() req: Request) {
    const { flag, note } = clearFlagSchema.parse(body);
    return this.accounts.clearFlag(user.id, id, flag, note, metaOf(req));
  }

  @Get("payouts")
  @RequirePermission("wallet.view_any")
  @ApiPageResult("Payout")
  @ApiOperation({ summary: "Payouts, newest first, optionally by status, owner and IST day range" })
  @ApiZodQuery(listSchema)
  @ApiPagination()
  list(@Query() query: Record<string, unknown>) {
    const { status, ownerType, ownerId, from, to } = listSchema.parse({ status: query.status, ownerType: query.ownerType, ownerId: query.ownerId, from: query.from, to: query.to });
    return this.payouts.list({ status, ownerType, ownerId, createdAt: istWindow(from, to) }, parsePage(query), true);
  }

  @Get("payouts/:id")
  @RequirePermission("wallet.view_any")
  @ApiResult(200, "Payout")
  @ApiOperation({ summary: "One payout" })
  get(@Param("id") id: string) {
    return this.payouts.get(id);
  }

  @Post("payouts/:id/approve")
  @HttpCode(200)
  @RequirePermission("payout.approve")
  @RequireStepUp()
  @ApiResult(200, "Payout")
  @ApiOperation({
    summary:
      "Approve a payout under the current payout_method (step-up required, audited). RAZORPAYX: it is sent to RazorpayX by a background job; repeating it never sends twice. MANUAL: it stays APPROVED until finance marks the transfer paid or failed.",
  })
  @ApiErrorResponse(409, "PAYOUT_NOT_PENDING: the payout was already decided. PAYOUT_ACCOUNT_SETUP_REQUIRED: the seller's account cannot be paid by the current method and must be added again.")
  approve(@CurrentUser() user: AuthUser, @Param("id") id: string, @Req() req: Request) {
    return this.payouts.approve(user.id, id, metaOf(req));
  }

  @Post("payouts/:id/resolve")
  @HttpCode(200)
  @RequirePermission("payout.approve")
  @RequireStepUp()
  @ApiResult(200, "Payout")
  @ApiOperation({ summary: "Resolve a MANUAL_REVIEW payout: PAID posts the settlement as a processed event would, RETURNED gives the locked funds back to the seller. Someone other than the approver (step-up required, audited, note required)" })
  @ApiZodBody(resolveSchema)
  @ApiErrorResponse(403, "PAYOUT_SELF_RESOLUTION: the approver or requester cannot resolve it.")
  @ApiErrorResponse(409, "PAYOUT_NOT_IN_REVIEW: the payout is not in MANUAL_REVIEW.")
  resolve(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() body: unknown, @Req() req: Request) {
    const { outcome, note } = resolveSchema.parse(body);
    return this.payouts.resolve(user.id, id, outcome, note, metaOf(req));
  }

  @Get("payouts/:id/transfer-details")
  @RequirePermission("payout.approve")
  @ApiResult(200, "PayoutTransferDetails")
  @ApiOperation({ summary: "Full bank account number / UPI id of a manual payout's account, for finance to transfer by hand (payout.approve; every read is audited)" })
  @ApiErrorResponse(404, "PAYOUT_NOT_FOUND")
  @ApiErrorResponse(409, "PAYOUT_TRANSFER_DETAILS_UNAVAILABLE: the account was set up at RazorpayX (only masked details are stored); the seller must add it again.")
  transferDetails(@CurrentUser() user: AuthUser, @Param("id") id: string, @Req() req: Request) {
    return this.payouts.transferDetails(user.id, id, metaOf(req));
  }

  @Post("payouts/:id/mark-paid")
  @HttpCode(200)
  @RequirePermission("payout.approve")
  @RequireStepUp()
  @ApiResult(200, "Payout")
  @ApiOperation({
    summary:
      "Mark an approved MANUAL payout paid after transferring it by hand: needs the bank / UPI reference (UTR). Posts the same settlement as a processed RazorpayX payout and tells the seller. Someone other than the approver or requester (step-up required, audited). Repeating it with the same UTR returns the paid payout.",
  })
  @ApiZodBody(markPaidSchema)
  @ApiErrorResponse(403, "PAYOUT_SELF_SETTLEMENT: the approver or requester cannot mark it.")
  @ApiErrorResponse(409, "PAYOUT_NOT_AWAITING_TRANSFER: not an approved manual payout waiting for its transfer.")
  markPaid(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() body: unknown, @Req() req: Request) {
    const { utr, note } = markPaidSchema.parse(body);
    return this.payouts.markPaid(user.id, id, utr, note, metaOf(req));
  }

  @Post("payouts/:id/mark-failed")
  @HttpCode(200)
  @RequirePermission("payout.approve")
  @RequireStepUp()
  @ApiResult(200, "Payout")
  @ApiOperation({ summary: "Mark an approved MANUAL payout failed (the transfer did not go through): the locked funds return to the seller's available balance and the seller is told. Note required; someone other than the approver or requester (step-up required, audited)" })
  @ApiZodBody(markFailedSchema)
  @ApiErrorResponse(403, "PAYOUT_SELF_SETTLEMENT: the approver or requester cannot mark it.")
  @ApiErrorResponse(409, "PAYOUT_NOT_AWAITING_TRANSFER: not an approved manual payout waiting for its transfer.")
  markFailed(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() body: unknown, @Req() req: Request) {
    return this.payouts.markFailed(user.id, id, markFailedSchema.parse(body).note, metaOf(req));
  }

  @Post("payouts/:id/reject")
  @HttpCode(200)
  @RequirePermission("payout.approve")
  @RequireStepUp()
  @ApiResult(200, "Payout")
  @ApiOperation({ summary: "Reject a payout request: the locked funds return to the seller's available balance (step-up required, audited)" })
  @ApiZodBody(rejectSchema)
  @ApiErrorResponse(409, "PAYOUT_NOT_PENDING: the payout was already decided.")
  reject(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() body: unknown, @Req() req: Request) {
    return this.payouts.reject(user.id, id, rejectSchema.parse(body ?? {}).note, metaOf(req));
  }
}
