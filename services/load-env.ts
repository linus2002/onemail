/** Loads .env for standalone services (Next.js loads it itself for the web app). */
import { existsSync } from "node:fs";
import { applyDnsServers } from "../src/server/platform/dns";

if (existsSync(".env")) process.loadEnvFile(".env");
applyDnsServers();
