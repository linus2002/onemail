/** Next.js server start-up hook. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { applyDnsServers } = await import("./server/platform/dns");
    applyDnsServers();
  }
}
