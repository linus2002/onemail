/** Next.js server start-up hook. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Check the environment once at start-up (DATABASE_URL, APP_ORIGIN in production, ...) so a
    // misconfigured server fails now instead of on its first request. Skipped while building.
    if (process.env.NEXT_PHASE !== "phase-production-build") {
      const { env } = await import("./server/env");
      env();
    }
    const { applyDnsServers } = await import("./server/platform/dns");
    applyDnsServers();
  }
}
