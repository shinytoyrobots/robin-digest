import fs from "fs";
import os from "os";
import path from "path";

/** Import first: points config at a throwaway database before any src module loads. */
export const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "robin-digest-test-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");
process.env.AUTH_TOKEN = "test-token";
process.env.ANTHROPIC_API_KEY = "";
process.env.GITHUB_TOKEN = "";
process.env.CF_ACCESS_TEAM_DOMAIN = "team.example";
process.env.CF_ACCESS_AUD = "test-aud";
process.env.CRON_TIMEZONE = "America/Chicago";
process.env.LOCAL_OWNER = "";
process.on("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));
