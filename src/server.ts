import { appLogger, flushLogger } from "@/config/logger";
import { closeDatabase } from "@/database/index";
import { startSeed } from "@/database/seed";
import { runDailyBillingRemindersJob } from "@/lib/finance/billingReminders";
import { runLgpdRetentionCleanup } from "@/lib/lgpd/retention";

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const RETENTION_INTERVAL_MS = 12 * 60 * 60 * 1000;
const REMINDER_JOB_INTERVAL_MS = 60 * 60 * 1000;

(async () => {
    try {
        await startSeed();

        void runLgpdRetentionCleanup().catch((cleanupError) => {
            appLogger.error({ err: cleanupError }, "Failed initial LGPD retention cleanup");
        });
        const cleanupTimer = setInterval(() => {
            void runLgpdRetentionCleanup().catch((cleanupError) => {
                appLogger.error({ err: cleanupError }, "Failed periodic LGPD retention cleanup");
            });
        }, RETENTION_INTERVAL_MS);
        cleanupTimer.unref();

        void runDailyBillingRemindersJob().catch((reminderError) => {
            appLogger.error({ err: reminderError }, "Failed initial billing reminders job");
        });
        const reminderTimer = setInterval(() => {
            void runDailyBillingRemindersJob().catch((reminderError) => {
                appLogger.error({ err: reminderError }, "Failed periodic billing reminders job");
            });
        }, REMINDER_JOB_INTERVAL_MS);
        reminderTimer.unref();

        const { app } = await import("@/app");
        const address = await app.listen({ port: PORT, host: HOST });
        appLogger.info({ address }, "Server is running");

        let isShuttingDown = false;
        const shutdown = async (signal: string) => {
            if (isShuttingDown) {
                return;
            }
            isShuttingDown = true;

            const forceExit = setTimeout(() => {
                appLogger.error({ signal }, "Forced exit after shutdown timeout");
                process.exit(1);
            }, 10_000);
            forceExit.unref();

            appLogger.info({ signal }, "Received shutdown signal, shutting down gracefully");
            clearInterval(cleanupTimer);
            clearInterval(reminderTimer);

            try {
                await app.close();
                await closeDatabase();
                await flushLogger();
                clearTimeout(forceExit);
                process.exit(0);
            } catch (shutdownErr) {
                appLogger.error({ err: shutdownErr }, "Error during graceful shutdown");
                process.exit(1);
            }
        };

        process.on("SIGTERM", () => {
            void shutdown("SIGTERM");
        });
        process.on("SIGINT", () => {
            void shutdown("SIGINT");
        });
    } catch (err) {
        appLogger.error({ err }, "Failed to initialize the server");
        process.exit(1);
    }
})();
