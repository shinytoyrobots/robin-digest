import cron from "node-cron";
import { app } from "./app.js";
import { config, loadPipelineConfigs } from "./config.js";
import { getDb, upsertPipelines, runDataMigrations } from "./db.js";
import { checkContext, hasDueWork } from "./context/importer.js";
import { runAllPipelines } from "./pipeline/runner.js";
import { generateDailyDirection } from "./direction/generator.js";
import { generateSongRecommendation } from "./direction/spotify.js";
import { isFeaturePaused } from "./ui/shared.js";
import { disableStaleSources, purgeOldDeletedSources } from "./routes/admin.js";

// Initialize database and load pipeline configs
getDb();
const pipelineConfigs = loadPipelineConfigs();
upsertPipelines(pipelineConfigs);
runDataMigrations();
console.error(`[init] Loaded ${pipelineConfigs.length} pipeline configs`);

// --- Cron scheduling ---

if (cron.validate(config.cronSchedule)) {
  cron.schedule(config.cronSchedule, async () => {
    if (isFeaturePaused("digest_paused_until")) {
      console.error(`[cron] Digest paused, skipping run`);
      return;
    }
    console.error(`[cron] Scheduled run starting`);
    await checkContext({ force: true });
    try {
      const results = await runAllPipelines();
      console.error(`[cron] Completed: ${results.length} pipelines`);
    } catch (err) {
      console.error(`[cron] Error:`, err);
    }
  }, { timezone: config.cronTimezone });
  console.error(`[cron] Scheduled: ${config.cronSchedule} (${config.cronTimezone})`);
}

if (cron.validate(config.directionCron)) {
  cron.schedule(config.directionCron, async () => {
    if (isFeaturePaused("direction_paused_until")) {
      console.error(`[cron] Direction paused, skipping run`);
      return;
    }
    console.error(`[cron] Daily direction generation starting`);
    await checkContext({ force: true });
    try {
      const id = await generateDailyDirection();
      console.error(`[cron] Daily direction generated: #${id}`);
      const song = await generateSongRecommendation(id);
      if (song) {
        console.error(`[cron] Song of the day: "${song.title}" by ${song.artist}`);
      }
    } catch (err) {
      console.error(`[cron] Direction error:`, err);
    }
  }, { timezone: config.cronTimezone });
  console.error(`[cron] Direction scheduled: ${config.directionCron} (${config.cronTimezone})`);
}

// Daily stale source cleanup: disable stale, purge manually deleted > 7 days
cron.schedule("0 3 * * *", () => {
  console.error("[cron] Stale source cleanup starting");
  try {
    const disabled = disableStaleSources();
    const purged = purgeOldDeletedSources();
    console.error(`[cron] Stale cleanup: ${disabled} disabled as stale, ${purged} purged from recycle bin`);
  } catch (err) {
    console.error("[cron] Stale cleanup error:", err);
  }
}, { timezone: config.cronTimezone });

// Finish retries and interrupted imports even when no page is open
setInterval(() => { if (hasDueWork()) void checkContext(); }, 60 * 1000);

// --- Start ---

app.listen(config.httpPort, () => {
  console.error(`robin-digest listening on port ${config.httpPort}`);
  console.error(`MCP endpoint: http://localhost:${config.httpPort}/mcp`);
  console.error(`Admin: POST http://localhost:${config.httpPort}/admin/run-pipeline`);
  console.error(`Digests: http://localhost:${config.httpPort}/digests`);
  console.error(`Direction: http://localhost:${config.httpPort}/dailydirection`);
});
