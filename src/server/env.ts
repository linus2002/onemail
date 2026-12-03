import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_ORIGIN: z.string().url().default("http://localhost:3000"),
  APP_ENCRYPTION_KEY: z.string().optional(),
  STORAGE_DRIVER: z.enum(["local"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./storage"),
  SMTP_INBOUND_PORT: z.coerce.number().default(2525),
  SMTP_INBOUND_HOST: z.string().default("0.0.0.0"),
  SMTP_HOSTNAME: z.string().default("mx.localhost"),
  SMTP_TLS_KEY: z.string().optional(),
  SMTP_TLS_CERT: z.string().optional(),
  SMTP_MAX_MESSAGE_BYTES: z.coerce.number().default(40 * 1024 * 1024),
  OUTBOUND_MODE: z.enum(["relay", "direct"]).default("relay"),
  SMTP_RELAY_HOST: z.string().optional(),
  SMTP_RELAY_PORT: z.coerce.number().default(587),
  SMTP_RELAY_USER: z.string().optional(),
  SMTP_RELAY_PASS: z.string().optional(),
  SMTP_RELAY_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** ClamAV clamd (TCP). Unset = attachment scanning off. See security/virus-scan.ts. */
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: z.coerce.number().default(3310),
  CLAMAV_TIMEOUT_MS: z.coerce.number().default(30_000),
  /** Keep equal to clamd's StreamMaxLength; bigger files are stored as "too_large" (not scanned). */
  CLAMAV_MAX_BYTES: z.coerce.number().default(25 * 1024 * 1024),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});

export type Env = z.infer<typeof schema>;
let cached: Env | undefined;

/** Validated server-only environment. Never import from client components. */
export function env(): Env {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.message}`);
    if (parsed.data.NODE_ENV === "production" && !parsed.data.APP_ENCRYPTION_KEY) {
      throw new Error("APP_ENCRYPTION_KEY is required in production");
    }
    cached = parsed.data;
  }
  return cached;
}
