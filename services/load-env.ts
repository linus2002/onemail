/** Loads .env for standalone services (Next.js loads it itself for the web app). */
import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");
