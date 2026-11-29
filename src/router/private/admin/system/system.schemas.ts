import { z } from "zod";

export const resourceAlertLevelSchema = z.enum(["ok", "warning", "critical"]);

export const resourceAlertSchema = z.object({
    resource: z.enum(["host_ram", "container_ram", "swap", "storage"]),
    level: z.enum(["warning", "critical"]),
    title: z.string(),
    message: z.string(),
    currentPercent: z.number(),
});

export const systemMemoryTelemetrySchema = z.object({
    hostUsedMb: z.number(),
    hostTotalMb: z.number(),
    hostAvailableMb: z.number(),
    hostPercent: z.number(),
    hostLevel: resourceAlertLevelSchema,
    containerUsedMb: z.number(),
    containerLimitMb: z.number().nullable(),
    containerPercent: z.number().nullable(),
    containerLevel: resourceAlertLevelSchema,
    swapUsedMb: z.number(),
    swapTotalMb: z.number(),
    swapPercent: z.number().nullable(),
    swapLevel: resourceAlertLevelSchema,
    level: resourceAlertLevelSchema,
});

export const systemStorageTelemetrySchema = z.object({
    usedGb: z.number(),
    totalGb: z.number(),
    availableGb: z.number(),
    usedPercent: z.number(),
    archivesMb: z.number(),
    databaseMb: z.number(),
    level: resourceAlertLevelSchema,
});

export const adminSystemMetricsResponseSchema = z.object({
    message: z.string(),
    data: z.object({
        systemHealth: z.object({
            status: z.enum(["healthy", "degraded", "down"]),
            uptimeSeconds: z.number(),
            databaseConnection: z.boolean(),
            memoryUsageMb: z.number(),
            environment: z.string(),
            memory: systemMemoryTelemetrySchema,
            storage: systemStorageTelemetrySchema,
            alerts: z.array(resourceAlertSchema),
        }),
        stats: z.object({
            totalCompanies: z.number(),
            totalMothers: z.number(),
            totalBranches: z.number(),
            totalUsers: z.number(),
            totalClients: z.number(),
            totalServices: z.number(),
            totalNf: z.number(),
            estimatedDailyAccess: z.number(),
        }),
    }),
});

export const companyHierarchyItemSchema = z.object({
    id: z.string().uuid(),
    registeredCompanyName: z.string(),
    tradeName: z.string(),
    cnpj: z.string(),
    accountType: z.enum(["business", "personal"]).optional(),
    allowManualFinanceCodes: z.boolean().optional(),
    email: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    active: z.boolean(),
    createdAt: z.date(),
    branchesCount: z.number(),
    usersCount: z.number(),
    clientsCount: z.number(),
    servicesCount: z.number(),
    branches: z.array(
        z.object({
            id: z.string().uuid(),
            registeredCompanyName: z.string(),
            tradeName: z.string(),
            cnpj: z.string(),
            allowManualFinanceCodes: z.boolean().optional(),
            email: z.string().nullable().optional(),
            phone: z.string().nullable().optional(),
            active: z.boolean(),
            createdAt: z.date(),
            usersCount: z.number(),
            clientsCount: z.number(),
            servicesCount: z.number(),
        }),
    ),
});

export const adminHierarchyResponseSchema = z.object({
    message: z.string(),
    mothers: z.array(companyHierarchyItemSchema),
});

export const adminCompanyClientsQuerySchema = z.object({
    companyId: z.string().uuid(),
});

export const adminCompanyClientsResponseSchema = z.object({
    message: z.string(),
    clients: z.array(
        z.object({
            id: z.string().uuid(),
            registeredCompanyName: z.string(),
            tradeName: z.string(),
            cnpj: z.string().nullable().optional(),
            cpf: z.string().nullable().optional(),
            email: z.string().nullable().optional(),
            active: z.boolean(),
            createdAt: z.date(),
        }),
    ),
});
