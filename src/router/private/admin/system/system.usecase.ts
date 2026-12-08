import { db } from "@/database/index";
import {
    companies,
    users,
    clients,
    services,
    nf,
    userCompanies,
} from "@/database/schema/schema";
import { count, eq, isNull, sql } from "drizzle-orm";
import { collectInfraTelemetry } from "@/lib/infraMetrics";
import { maskCpf } from "@/lib/lgpd/legal.constants";
import { maskTenantDocument } from "@/utils/checkCnpj";

function extractDatabaseSizeBytes(result: unknown): number {
    const rows = Array.isArray(result)
        ? result
        : result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)
          ? result.rows
          : [];
    const firstRow = rows[0] as Record<string, unknown> | undefined;
    const rawSize = firstRow?.size_bytes;
    const numericSize = Number(rawSize);
    return Number.isFinite(numericSize) && numericSize > 0 ? numericSize : 0;
}

export async function usecaseGetSystemMetrics() {
    // 1. Estatísticas de Entidades + Tamanho do Banco
    const [
        [companiesCount],
        [mothersCount],
        [branchesCount],
        [usersCount],
        [clientsCount],
        [servicesCount],
        [nfCount],
        dbSizeResult,
    ] = await Promise.all([
        db.select({ count: count() }).from(companies),
        db.select({ count: count() }).from(companies).where(isNull(companies.motherId)),
        db.select({ count: count() }).from(companies).where(sql`${companies.motherId} IS NOT NULL`),
        db.select({ count: count() }).from(users),
        db.select({ count: count() }).from(clients),
        db.select({ count: count() }).from(services),
        db.select({ count: count() }).from(nf),
        db.execute(sql`SELECT pg_database_size(current_database())::bigint AS size_bytes`),
    ]);

    // 2. Health do Sistema e Telemetria Real (Host + Container + Disco)
    const memory = process.memoryUsage();
    const memoryMb = Math.round(memory.rss / (1024 * 1024));
    const databaseBytes = extractDatabaseSizeBytes(dbSizeResult);
    const telemetry = await collectInfraTelemetry(databaseBytes);
    const hasCriticalAlert = telemetry.alerts.some((a) => a.level === "critical");

    // Média estimada de acessos diários (baseada em usuários ativos com margem operacional)
    const activeUsers = usersCount.count;
    const estimatedDailyAccess = Math.max(activeUsers * 8, 15);

    return {
        systemHealth: {
            status: hasCriticalAlert ? ("degraded" as const) : ("healthy" as const),
            uptimeSeconds: Math.floor(process.uptime()),
            databaseConnection: true,
            memoryUsageMb: memoryMb,
            environment: Bun.env.NODE_ENV || process.env.NODE_ENV || "development",
            memory: telemetry.memory,
            storage: telemetry.storage,
            alerts: telemetry.alerts,
        },
        stats: {
            totalCompanies: companiesCount.count,
            totalMothers: mothersCount.count,
            totalBranches: branchesCount.count,
            totalUsers: usersCount.count,
            totalClients: clientsCount.count,
            totalServices: servicesCount.count,
            totalNf: nfCount.count,
            estimatedDailyAccess,
        },
    };
}

const companyHierarchyColumns = {
    id: companies.id,
    motherId: companies.motherId,
    registeredCompanyName: companies.registeredCompanyName,
    tradeName: companies.tradeName,
    cnpj: companies.cnpj,
    accountType: companies.accountType,
    allowManualFinanceCodes: companies.allowManualFinanceCodes,
    email: companies.email,
    phone: companies.phone,
    active: companies.active,
    createdAt: companies.createdAt,
};

export async function usecaseGetCascadeHierarchy() {
    // Busca todas as Mothers
    const allMothers = await db
        .select(companyHierarchyColumns)
        .from(companies)
        .where(isNull(companies.motherId));

    // Busca todas as Branches
    const allBranches = await db
        .select(companyHierarchyColumns)
        .from(companies)
        .where(sql`${companies.motherId} IS NOT NULL`);

    // Busca contadores de clientes e serviços agrupados por empresa
    const [clientsByCompany, servicesByCompany, usersByCompany] = await Promise.all([
        db
            .select({ companyId: clients.companyId, total: count() })
            .from(clients)
            .groupBy(clients.companyId),
        db
            .select({ companyId: services.companyId, total: count() })
            .from(services)
            .groupBy(services.companyId),
        db
            .select({ companyId: userCompanies.companyId, total: count() })
            .from(userCompanies)
            .groupBy(userCompanies.companyId),
    ]);

    const clientCountMap = new Map<string, number>();
    for (const c of clientsByCompany) {
        if (c.companyId) clientCountMap.set(c.companyId, c.total);
    }

    const serviceCountMap = new Map<string, number>();
    for (const s of servicesByCompany) {
        if (s.companyId) serviceCountMap.set(s.companyId, s.total);
    }

    const userCountMap = new Map<string, number>();
    for (const u of usersByCompany) {
        if (u.companyId) userCountMap.set(u.companyId, u.total);
    }

    const result = allMothers.map((mother) => {
        const branches = allBranches.filter((b) => b.motherId === mother.id);

        const branchesFormatted = branches.map((branch) => ({
            id: branch.id,
            registeredCompanyName: branch.registeredCompanyName,
            tradeName: branch.tradeName,
            cnpj: maskTenantDocument(branch.cnpj, branch.accountType),
            allowManualFinanceCodes: Boolean(branch.allowManualFinanceCodes),
            email: branch.email,
            phone: branch.phone,
            active: branch.active,
            createdAt: branch.createdAt,
            usersCount: userCountMap.get(branch.id) || 0,
            clientsCount: clientCountMap.get(branch.id) || 0,
            servicesCount: serviceCountMap.get(branch.id) || 0,
        }));

        return {
            id: mother.id,
            registeredCompanyName: mother.registeredCompanyName,
            tradeName: mother.tradeName,
            cnpj: maskTenantDocument(mother.cnpj, mother.accountType),
            accountType:
                mother.accountType === "personal"
                    ? ("personal" as const)
                    : ("business" as const),
            allowManualFinanceCodes: Boolean(mother.allowManualFinanceCodes),
            email: mother.email,
            phone: mother.phone,
            active: mother.active,
            createdAt: mother.createdAt,
            branchesCount: branches.length,
            usersCount: userCountMap.get(mother.id) || 0,
            clientsCount: clientCountMap.get(mother.id) || 0,
            servicesCount: serviceCountMap.get(mother.id) || 0,
            branches: branchesFormatted,
        };
    });

    return result;
}

export async function usecaseGetClientsByCompany(companyId: string) {
    const rows = await db
        .select({
            id: clients.id,
            registeredCompanyName: clients.registeredCompanyName,
            tradeName: clients.tradeName,
            cnpj: clients.cnpj,
            cpf: clients.cpf,
            email: clients.email,
            active: clients.active,
            createdAt: clients.createdAt,
        })
        .from(clients)
        .where(eq(clients.companyId, companyId));

    return rows.map((row) => ({
        ...row,
        cpf: row.cpf ? maskCpf(row.cpf) : null,
    }));
}
