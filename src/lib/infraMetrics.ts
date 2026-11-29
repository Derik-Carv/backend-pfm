import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ARCHIVE_ROOT } from "@/lib/archivePath";

export type ResourceAlertLevel = "ok" | "warning" | "critical";

export type ResourceAlert = {
    resource: "host_ram" | "container_ram" | "swap" | "storage";
    level: Exclude<ResourceAlertLevel, "ok">;
    title: string;
    message: string;
    currentPercent: number;
};

export type MemoryTelemetry = {
    hostUsedMb: number;
    hostTotalMb: number;
    hostAvailableMb: number;
    hostPercent: number;
    hostLevel: ResourceAlertLevel;
    containerUsedMb: number;
    containerLimitMb: number | null;
    containerPercent: number | null;
    containerLevel: ResourceAlertLevel;
    swapUsedMb: number;
    swapTotalMb: number;
    swapPercent: number | null;
    swapLevel: ResourceAlertLevel;
    level: ResourceAlertLevel;
};

export type StorageTelemetry = {
    usedGb: number;
    totalGb: number;
    availableGb: number;
    usedPercent: number;
    archivesMb: number;
    databaseMb: number;
    level: ResourceAlertLevel;
};

export type InfraTelemetry = {
    memory: MemoryTelemetry;
    storage: StorageTelemetry;
    alerts: ResourceAlert[];
};

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const ARCHIVES_CACHE_TTL_MS = 60_000;

let cachedArchivesSize: { bytes: number; expiresAt: number } | null = null;

function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

export function evaluateThreshold(
    percent: number | null,
    warningAt: number,
    criticalAt: number,
): ResourceAlertLevel {
    if (percent === null || !Number.isFinite(percent)) {
        return "ok";
    }
    if (percent >= criticalAt) {
        return "critical";
    }
    if (percent >= warningAt) {
        return "warning";
    }
    return "ok";
}

function maxAlertLevel(...levels: ResourceAlertLevel[]): ResourceAlertLevel {
    if (levels.includes("critical")) return "critical";
    if (levels.includes("warning")) return "warning";
    return "ok";
}

export function parseProcMeminfo(content: string): {
    memTotalKb: number;
    memAvailableKb: number;
    swapTotalKb: number;
    swapFreeKb: number;
} | null {
    const map = new Map<string, number>();

    for (const line of content.split("\n")) {
        const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/);
        if (match) {
            map.set(match[1], Number(match[2]));
        }
    }

    const memTotalKb = map.get("MemTotal");
    if (!memTotalKb || !Number.isFinite(memTotalKb) || memTotalKb <= 0) {
        return null;
    }

    const memFreeKb = map.get("MemFree") ?? 0;
    const buffersKb = map.get("Buffers") ?? 0;
    const cachedKb = map.get("Cached") ?? 0;
    const memAvailableKb =
        map.get("MemAvailable") ?? Math.min(memTotalKb, memFreeKb + buffersKb + cachedKb);

    const swapTotalKb = map.get("SwapTotal") ?? 0;
    const swapFreeKb = map.get("SwapFree") ?? swapTotalKb;

    return {
        memTotalKb,
        memAvailableKb,
        swapTotalKb,
        swapFreeKb,
    };
}

export function parseCgroupMemoryLimit(
    raw: string,
    hostTotalBytes: number,
): number | null {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "max") {
        return null;
    }

    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return null;
    }

    // Ignore cgroup v1 sentinel values (e.g. PAGE_COUNTER_MAX ~ 2^63)
    if (hostTotalBytes > 0 && parsed > hostTotalBytes * 2) {
        return null;
    }

    return parsed;
}

async function readTextIfExists(filePath: string): Promise<string | null> {
    try {
        return await fs.readFile(filePath, "utf8");
    } catch {
        return null;
    }
}

async function readCgroupMemory(): Promise<{
    currentBytes: number | null;
    limitRaw: string | null;
}> {
    const v2Current = await readTextIfExists("/sys/fs/cgroup/memory.current");
    const v2Max = await readTextIfExists("/sys/fs/cgroup/memory.max");
    if (v2Current !== null || v2Max !== null) {
        const parsedCurrent = v2Current ? Number(v2Current.trim()) : NaN;
        return {
            currentBytes:
                Number.isFinite(parsedCurrent) && parsedCurrent >= 0
                    ? parsedCurrent
                    : null,
            limitRaw: v2Max,
        };
    }

    const v1Current = await readTextIfExists(
        "/sys/fs/cgroup/memory/memory.usage_in_bytes",
    );
    const v1Max = await readTextIfExists(
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
    );
    const parsedV1 = v1Current ? Number(v1Current.trim()) : NaN;
    return {
        currentBytes:
            Number.isFinite(parsedV1) && parsedV1 >= 0 ? parsedV1 : null,
        limitRaw: v1Max,
    };
}

async function getDirectorySizeBytes(dirPath: string): Promise<number> {
    let total = 0;
    let entries;
    try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
        return 0;
    }

    for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        try {
            const stat = await fs.lstat(fullPath);
            if (stat.isSymbolicLink()) continue;
            if (stat.isDirectory()) {
                total += await getDirectorySizeBytes(fullPath);
            } else if (stat.isFile()) {
                total += stat.size;
            }
        } catch {
            // Skip unreadable or transiently removed files
        }
    }
    return total;
}

async function getArchivesSizeBytesCached(): Promise<number> {
    const now = Date.now();
    if (cachedArchivesSize && cachedArchivesSize.expiresAt > now) {
        return cachedArchivesSize.bytes;
    }

    const bytes = await getDirectorySizeBytes(ARCHIVE_ROOT);
    cachedArchivesSize = {
        bytes,
        expiresAt: now + ARCHIVES_CACHE_TTL_MS,
    };
    return bytes;
}

async function readStorageStats(): Promise<{
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
}> {
    let stat;
    try {
        stat = await fs.statfs(ARCHIVE_ROOT);
    } catch {
        stat = await fs.statfs(process.cwd());
    }

    const bsize = Number(stat.bsize) || Number(stat.frsize) || 4096;
    const totalBytes = Number(stat.blocks) * bsize;
    const freeBytes = Number(stat.bfree) * bsize;
    const availableBytes = Number(stat.bavail) * bsize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);

    return {
        totalBytes,
        usedBytes,
        availableBytes,
    };
}

export function buildInfraAlerts(
    memory: MemoryTelemetry,
    storage: StorageTelemetry,
): ResourceAlert[] {
    const alerts: ResourceAlert[] = [];

    if (memory.hostLevel !== "ok") {
        alerts.push({
            resource: "host_ram",
            level: memory.hostLevel,
            title:
                memory.hostLevel === "critical"
                    ? "RAM da VPS em nível crítico"
                    : "RAM da VPS elevada",
            message:
                memory.hostLevel === "critical"
                    ? `Host usando ${memory.hostUsedMb} MB de ${memory.hostTotalMb} MB (${memory.hostPercent}%). Risco iminente de travamento ou OOM Killer encerrar serviços.`
                    : `Host usando ${memory.hostUsedMb} MB de ${memory.hostTotalMb} MB (${memory.hostPercent}%). Monitore picos de requisição e swap.`,
            currentPercent: memory.hostPercent,
        });
    }

    if (
        memory.containerLevel !== "ok" &&
        memory.containerLimitMb !== null &&
        memory.containerPercent !== null
    ) {
        alerts.push({
            resource: "container_ram",
            level: memory.containerLevel,
            title:
                memory.containerLevel === "critical"
                    ? "Container próximo do limite OOM"
                    : "Uso elevado de RAM no container",
            message:
                memory.containerLevel === "critical"
                    ? `Container da API em ${memory.containerUsedMb} MB de ${memory.containerLimitMb} MB (${memory.containerPercent}%). Risco de reinício forçado (OOM Kill).`
                    : `Container da API em ${memory.containerUsedMb} MB de ${memory.containerLimitMb} MB (${memory.containerPercent}%).`,
            currentPercent: memory.containerPercent,
        });
    }

    if (memory.swapLevel !== "ok" && memory.swapPercent !== null) {
        alerts.push({
            resource: "swap",
            level: memory.swapLevel,
            title:
                memory.swapLevel === "critical"
                    ? "Swap da VPS saturado"
                    : "Uso elevado de Swap",
            message:
                memory.swapLevel === "critical"
                    ? `Swap em ${memory.swapUsedMb} MB de ${memory.swapTotalMb} MB (${memory.swapPercent}%). Degradação severa de latência e risco de queda da VPS.`
                    : `Swap em ${memory.swapUsedMb} MB de ${memory.swapTotalMb} MB (${memory.swapPercent}%). Memória física sob pressão.`,
            currentPercent: memory.swapPercent,
        });
    }

    if (storage.level !== "ok") {
        alerts.push({
            resource: "storage",
            level: storage.level,
            title:
                storage.level === "critical"
                    ? "Disco da VPS quase lotado"
                    : "Armazenamento da VPS elevado",
            message:
                storage.level === "critical"
                    ? `Disco em ${storage.usedGb} GB de ${storage.totalGb} GB (${storage.usedPercent}%). Risco de falha de escrita no PostgreSQL, uploads e logs.`
                    : `Disco em ${storage.usedGb} GB de ${storage.totalGb} GB (${storage.usedPercent}%). Avalie limpeza de logs/imagens ou expansão de volume.`,
            currentPercent: storage.usedPercent,
        });
    }

    return alerts;
}

export async function collectInfraTelemetry(
    databaseBytes: number,
): Promise<InfraTelemetry> {
    const [meminfoRaw, cgroup, storageRaw, archivesBytes] = await Promise.all([
        readTextIfExists("/proc/meminfo"),
        readCgroupMemory(),
        readStorageStats(),
        getArchivesSizeBytesCached(),
    ]);

    const parsedMeminfo = meminfoRaw ? parseProcMeminfo(meminfoRaw) : null;

    const hostTotalBytes = parsedMeminfo
        ? parsedMeminfo.memTotalKb * 1024
        : os.totalmem();
    const hostAvailableBytes = parsedMeminfo
        ? parsedMeminfo.memAvailableKb * 1024
        : os.freemem();
    const hostUsedBytes = Math.max(0, hostTotalBytes - hostAvailableBytes);

    const hostTotalMb = Math.round(hostTotalBytes / BYTES_PER_MB);
    const hostAvailableMb = Math.round(hostAvailableBytes / BYTES_PER_MB);
    const hostUsedMb = Math.round(hostUsedBytes / BYTES_PER_MB);
    const hostPercent =
        hostTotalBytes > 0 ? round1((hostUsedBytes / hostTotalBytes) * 100) : 0;
    const hostLevel = evaluateThreshold(hostPercent, 70, 85);

    const swapTotalBytes = parsedMeminfo ? parsedMeminfo.swapTotalKb * 1024 : 0;
    const swapFreeBytes = parsedMeminfo ? parsedMeminfo.swapFreeKb * 1024 : 0;
    const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
    const swapTotalMb = Math.round(swapTotalBytes / BYTES_PER_MB);
    const swapUsedMb = Math.round(swapUsedBytes / BYTES_PER_MB);
    const swapPercent =
        swapTotalBytes > 0 ? round1((swapUsedBytes / swapTotalBytes) * 100) : null;
    const swapLevel = evaluateThreshold(swapPercent, 55, 80);

    const fallbackRssBytes = process.memoryUsage().rss;
    const containerUsedBytes = cgroup.currentBytes ?? fallbackRssBytes;
    const containerLimitBytes = cgroup.limitRaw
        ? parseCgroupMemoryLimit(cgroup.limitRaw, hostTotalBytes)
        : null;

    const containerUsedMb = Math.round(containerUsedBytes / BYTES_PER_MB);
    const containerLimitMb =
        containerLimitBytes !== null
            ? Math.round(containerLimitBytes / BYTES_PER_MB)
            : null;
    const containerPercent =
        containerLimitBytes !== null && containerLimitBytes > 0
            ? round1((containerUsedBytes / containerLimitBytes) * 100)
            : null;
    const containerLevel = evaluateThreshold(containerPercent, 70, 85);

    const memory: MemoryTelemetry = {
        hostUsedMb,
        hostTotalMb,
        hostAvailableMb,
        hostPercent,
        hostLevel,
        containerUsedMb,
        containerLimitMb,
        containerPercent,
        containerLevel,
        swapUsedMb,
        swapTotalMb,
        swapPercent,
        swapLevel,
        level: maxAlertLevel(hostLevel, containerLevel, swapLevel),
    };

    const totalGb = round2(storageRaw.totalBytes / BYTES_PER_GB);
    const usedGb = round2(storageRaw.usedBytes / BYTES_PER_GB);
    const availableGb = round2(storageRaw.availableBytes / BYTES_PER_GB);
    const usedPercent =
        storageRaw.totalBytes > 0
            ? round1((storageRaw.usedBytes / storageRaw.totalBytes) * 100)
            : 0;
    const storageLevel = evaluateThreshold(usedPercent, 70, 85);

    const storage: StorageTelemetry = {
        usedGb,
        totalGb,
        availableGb,
        usedPercent,
        archivesMb: round2(archivesBytes / BYTES_PER_MB),
        databaseMb: round2(Math.max(0, databaseBytes) / BYTES_PER_MB),
        level: storageLevel,
    };

    const alerts = buildInfraAlerts(memory, storage);

    return {
        memory,
        storage,
        alerts,
    };
}
