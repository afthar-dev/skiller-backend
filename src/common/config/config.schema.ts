import { z } from "zod";

/** An optional string where an empty value (a blank line in a .env or a dashboard) means unset. */
const optionalText = z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional());
const secret = (name: string) => z.string({ required_error: `${name} is required` }).min(32, `${name} must be at least 32 characters`);

/** Why a CORS origin is not acceptable in production, or null. */
function corsOriginProblem(origin: string, cookieHost: string): string | null {
  if (origin.includes("*")) return "must not contain a wildcard";
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "is not a valid origin (expected https://host)";
  }
  if (url.protocol !== "https:") return "must use https";
  if (origin.replace(/\/+$/, "") !== url.origin) return "must be a bare origin (scheme and host only, no path)";
  const host = url.hostname.toLowerCase();
  if (host !== cookieHost && !host.endsWith(`.${cookieHost}`)) return `must be ${cookieHost} or a subdomain of it (COOKIE_DOMAIN)`;
  return null;
}

const envSchema = z
  .object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: secret("JWT_SECRET"),
  OTP_PEPPER: secret("OTP_PEPPER"),
  PLAYBACK_SECRET: secret("PLAYBACK_SECRET"),
  CORS_ORIGINS: z.string().min(1),
  // Public URL of the web app, used for links in emails.
  WEB_BASE_URL: z.string().url(),
  // Public URL of this API, used for the unsubscribe link in promotional email. Required in production; elsewhere defaults to WEB_BASE_URL.
  API_BASE_URL: z.string().url().optional(),
  COOKIE_DOMAIN: z.string().min(1),
  R2_ACCOUNT_ID: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_PUBLIC_BUCKET: z.string().min(1),
  R2_PRIVATE_BUCKET: z.string().min(1),
  R2_PUBLIC_BASE_URL: z.string().url(),
  R2_PLAYBACK_BASE_URL: z.string().url(),
  R2_ENDPOINT: z.string().url().optional(),
  RESEND_API_KEY: z.string().min(1),
  RESEND_FROM_ADDRESS: z.string().min(1),
  RESEND_WEBHOOK_SECRET: z.string().min(1),
  // Test and local development only: points the Resend client at a fake server. Rejected in production.
  RESEND_BASE_URL: z.string().url().optional(),
  RAZORPAY_KEY_ID: z.string().min(1),
  // Test and local development only: points the Razorpay client at a fake server. Rejected in production.
  RAZORPAY_BASE_URL: z.string().url().optional(),
  RAZORPAY_KEY_SECRET: z.string().min(1),
  // Verifies X-Razorpay-Signature on POST /v1/webhooks/razorpay (set on the Razorpay dashboard webhook, not the API key secret).
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1),
  // RazorpayX (payouts): the current account number the payouts debit, and its own webhook secret. Optional: payouts are MANUAL
  // (finance transfers by hand) until both are set and an admin switches the `payout_method` setting to RAZORPAYX. Empty counts as unset.
  RAZORPAYX_ACCOUNT_NUMBER: optionalText,
  RAZORPAYX_WEBHOOK_SECRET: optionalText,
  // Keys the HMAC of PAN numbers (duplicate-PAN detection). Falls back to OTP_PEPPER; set it to rotate independently.
  KYC_PEPPER: secret("KYC_PEPPER").optional(),
  SENTRY_DSN: z.string().url().optional(),
  // Number of reverse-proxy hops in front of the API whose X-Forwarded-For is trusted (0 = none).
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  // Shared with the web app's server (never its browser code). A request that carries it may name the real client in X-Skiller-Client-Ip.
  SSR_SHARED_SECRET: secret("SSR_SHARED_SECRET").optional(),
  // Set when the Cloudflare proxy fronts the API: only requests carrying it in X-Skiller-Origin are served (health checks excepted).
  ORIGIN_SHARED_SECRET: secret("ORIGIN_SHARED_SECRET").optional(),
  SUPER_ADMIN_EMAIL: z.string().email(),
  })
  .superRefine((e, ctx) => {
    // Every promotional mail links to <API_BASE_URL>/v1/unsubscribe; guessing it from the web app's URL would ship dead links.
    if (e.NODE_ENV === "production" && !e.API_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["API_BASE_URL"], message: "is required in production (the public URL of this API, for the unsubscribe link)" });
    }
    // Mail redirected to another host in production would silently stop real delivery.
    if (e.NODE_ENV === "production" && e.RESEND_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["RESEND_BASE_URL"], message: "must not be set in production (it is for tests and local development)" });
    }
    // Payments sent to another host in production would silently stop real charges.
    if (e.NODE_ENV === "production" && e.RAZORPAY_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["RAZORPAY_BASE_URL"], message: "must not be set in production (it is for tests and local development)" });
    }
    // Production CORS answers credentialed calls: every origin must be an exact https origin under the cookie domain, never a wildcard.
    if (e.NODE_ENV === "production") {
      const cookieHost = e.COOKIE_DOMAIN.replace(/^\./, "").toLowerCase();
      for (const raw of e.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)) {
        const problem = corsOriginProblem(raw, cookieHost);
        if (problem) ctx.addIssue({ code: "custom", path: ["CORS_ORIGINS"], message: `${JSON.stringify(raw)} ${problem}` });
      }
    }
    // With two or more trusted hops, a client that reaches the origin directly can choose the address the limits see.
    if (e.NODE_ENV === "production" && e.TRUST_PROXY > 1 && !e.ORIGIN_SHARED_SECRET) {
      ctx.addIssue({ code: "custom", path: ["ORIGIN_SHARED_SECRET"], message: "is required in production when TRUST_PROXY is above 1 (it blocks direct access that bypasses the proxy; see docs/HOSTING.md)" });
    }
    // A shared secret would let a body signed for the Razorpay endpoint pass for a RazorpayX one.
    if (e.RAZORPAY_WEBHOOK_SECRET && e.RAZORPAY_WEBHOOK_SECRET === e.RAZORPAYX_WEBHOOK_SECRET) {
      ctx.addIssue({ code: "custom", path: ["RAZORPAYX_WEBHOOK_SECRET"], message: "must differ from RAZORPAY_WEBHOOK_SECRET" });
    }
  });

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  const e = parsed.data;
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    jwtSecret: e.JWT_SECRET,
    otpPepper: e.OTP_PEPPER,
    kycPepper: e.KYC_PEPPER ?? e.OTP_PEPPER,
    playbackSecret: e.PLAYBACK_SECRET,
    corsOrigins: e.CORS_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
    webBaseUrl: e.WEB_BASE_URL.replace(/\/+$/, ""),
    apiBaseUrl: (e.API_BASE_URL ?? e.WEB_BASE_URL).replace(/\/+$/, ""),
    cookieDomain: e.COOKIE_DOMAIN,
    r2: {
      accountId: e.R2_ACCOUNT_ID,
      accessKeyId: e.R2_ACCESS_KEY_ID,
      secretAccessKey: e.R2_SECRET_ACCESS_KEY,
      publicBucket: e.R2_PUBLIC_BUCKET,
      privateBucket: e.R2_PRIVATE_BUCKET,
      publicBaseUrl: e.R2_PUBLIC_BASE_URL,
      playbackBaseUrl: e.R2_PLAYBACK_BASE_URL,
      // Overridable so tests and local dev can point at MinIO.
      endpoint: e.R2_ENDPOINT ?? `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    },
    resend: { apiKey: e.RESEND_API_KEY, fromAddress: e.RESEND_FROM_ADDRESS, webhookSecret: e.RESEND_WEBHOOK_SECRET, baseUrl: e.RESEND_BASE_URL?.replace(/\/+$/, "") },
    razorpay: { keyId: e.RAZORPAY_KEY_ID, keySecret: e.RAZORPAY_KEY_SECRET, webhookSecret: e.RAZORPAY_WEBHOOK_SECRET, baseUrl: e.RAZORPAY_BASE_URL?.replace(/\/+$/, "") },
    razorpayx: { accountNumber: e.RAZORPAYX_ACCOUNT_NUMBER, webhookSecret: e.RAZORPAYX_WEBHOOK_SECRET },
    trustProxy: e.TRUST_PROXY,
    ssrSharedSecret: e.SSR_SHARED_SECRET,
    originSharedSecret: e.ORIGIN_SHARED_SECRET,
    sentryDsn: e.SENTRY_DSN,
    superAdminEmail: e.SUPER_ADMIN_EMAIL.toLowerCase(),
  };
}

export type AppConfig = ReturnType<typeof loadConfig>;

/** Whether RazorpayX payouts can run: the account number, the RazorpayX webhook secret and the Razorpay key pair (used to call RazorpayX) are all set. */
export function razorpayxConfigured(config: Pick<AppConfig, "razorpay" | "razorpayx">): boolean {
  return !!(config.razorpayx.accountNumber && config.razorpayx.webhookSecret && config.razorpay.keyId && config.razorpay.keySecret);
}
