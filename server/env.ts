import { resolve } from "node:path";

try {
  process.loadEnvFile(resolve(process.cwd(), ".env"));
} catch {
  // .env is optional; when provider keys are absent the app runs in demo mode.
}
