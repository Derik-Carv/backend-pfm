import { db } from "@/database/index";
import { companies, roles, userCompanies, users } from "@/database/schema/schema";
import { CompaniesRepository } from "@/database/tables/companies/companies.repository";
import { UserCompaniesRepository } from "@/database/tables/userCompanies/userCompanies.repository";
import { ensureDefaultFinancialCategories } from "@/lib/finance/defaultCategories";
import { hashPassword, verifyPassword } from "@/lib/hash";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import { maskCpf } from "@/lib/lgpd/legal.constants";
import {
    createCompanySmtpTransport,
    isValidSmtpProvider,
    type SmtpProviderId,
} from "@/lib/nodemailer/smtpProviders";
import { cnpjClean, cnpjValidate, maskTenantDocument } from "@/utils/checkCnpj";
import { cpfClean, cpfValidateNormal } from "@/utils/checkCpf";
import { generateNick, slugifyCompanyName } from "@/utils/createNick";
import { and, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import type {
    CreateMotherCompanyInput,
    CreateBranchCompanyInput,
    CreatePersonalCompanyInput,
    UpdateCompanyInput,
    UpdateMyCompanySettingsInput,
    UpdateCompanySmtpInput,
    CreateCompanyUserInput,
    UpdateCompanyUserInput,
} from "./companies.schemas";
import type { UpdateCompanyDatabaseInput } from "@/database/tables/companies/companies.interface";

export async function resolveUniqueUsername(
    baseUsername: string,
    isExplicit: boolean,
): Promise<string> {
    const [existing] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, baseUsername))
        .limit(1);

    if (!existing) {
        return baseUsername;
    }

    if (isExplicit) {
        throw new Error("USERNAME_ALREADY_EXISTS");
    }

    for (let suffix = 2; suffix < 1000; suffix++) {
        const candidate = `${baseUsername}.${suffix}`;
        const [taken] = await db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.username, candidate))
            .limit(1);
        if (!taken) {
            return candidate;
        }
    }

    throw new Error("USERNAME_ALREADY_EXISTS");
}

const validPixKeyTypes = new Set(["cnpj", "email", "phone", "evp"]);

export function serializeCompanySafe<
    T extends {
        cnpj: string;
        accountType?: string | null;
        pixKeyType?: string | null;
        smtpProvider?: string | null;
        smtpUser?: string | null;
        smtpPassEncrypted?: string | null;
        smtpPassIv?: string | null;
        smtpPassTag?: string | null;
        smtpKeyId?: string | null;
        smtpUpdatedAt?: Date | null;
        billingSmtpProvider?: string | null;
        billingSmtpUser?: string | null;
        billingSmtpPassEncrypted?: string | null;
        billingSmtpPassIv?: string | null;
        billingSmtpPassTag?: string | null;
        billingSmtpKeyId?: string | null;
        billingSmtpUpdatedAt?: Date | null;
    },
>(company: T) {
    const {
        smtpPassEncrypted,
        smtpPassIv,
        smtpPassTag,
        smtpKeyId: _smtpKeyId,
        billingSmtpPassEncrypted,
        billingSmtpPassIv,
        billingSmtpPassTag,
        billingSmtpKeyId: _billingSmtpKeyId,
        ...rest
    } = company;
    const normalizedPixKeyType =
        company.pixKeyType && validPixKeyTypes.has(company.pixKeyType)
            ? (company.pixKeyType as "cnpj" | "email" | "phone" | "evp")
            : null;
    const normalizedSmtpProvider =
        company.smtpProvider && isValidSmtpProvider(company.smtpProvider)
            ? company.smtpProvider
            : null;
    const smtpConfigured = Boolean(
        normalizedSmtpProvider &&
            company.smtpUser &&
            smtpPassEncrypted &&
            smtpPassIv &&
            smtpPassTag,
    );
    const normalizedBillingSmtpProvider =
        company.billingSmtpProvider && isValidSmtpProvider(company.billingSmtpProvider)
            ? company.billingSmtpProvider
            : null;
    const billingSmtpConfigured = Boolean(
        normalizedBillingSmtpProvider &&
            company.billingSmtpUser &&
            billingSmtpPassEncrypted &&
            billingSmtpPassIv &&
            billingSmtpPassTag,
    );
    return {
        ...rest,
        accountType:
            company.accountType === "personal"
                ? ("personal" as const)
                : ("business" as const),
        pixKeyType: normalizedPixKeyType,
        smtpProvider: normalizedSmtpProvider,
        smtpUser: company.smtpUser ?? null,
        smtpConfigured,
        smtpUpdatedAt: company.smtpUpdatedAt ?? null,
        billingSmtpProvider: normalizedBillingSmtpProvider,
        billingSmtpUser: company.billingSmtpUser ?? null,
        billingSmtpConfigured,
        billingSmtpUpdatedAt: company.billingSmtpUpdatedAt ?? null,
        cnpj: maskTenantDocument(company.cnpj, company.accountType),
    };
}

export async function usecaseCreateMotherCompany(
    data: CreateMotherCompanyInput,
    creatorUserId: string,
) {
    const companiesRepo = new CompaniesRepository();
    const userCompaniesRepo = new UserCompaniesRepository();

    const cleanedCnpj = cnpjClean(data.cnpj);
    if (!cnpjValidate(cleanedCnpj)) {
        throw new Error("INVALID_CNPJ");
    }

    const existing = await companiesRepo.findByCnpj(cleanedCnpj);
    if (existing) {
        throw new Error("COMPANY_CNPJ_ALREADY_EXISTS");
    }

    let adminUsername: string | undefined;
    let cleanedAdminCpf: string | undefined;
    let companyAdminRoleId: string | undefined;

    if (data.admin) {
        cleanedAdminCpf = cpfClean(data.admin.cpf);
        if (!(await cpfValidateNormal(cleanedAdminCpf))) {
            throw new Error("INVALID_CPF");
        }

        const [cpfTaken] = await db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.cpf, cleanedAdminCpf))
            .limit(1);
        if (cpfTaken) {
            throw new Error("CPF_ALREADY_EXISTS");
        }

        const [emailTaken] = await db
            .select({ id: users.id })
            .from(users)
            .where(sql`lower(${users.email}) = ${data.admin.email}`)
            .limit(1);
        if (emailTaken) {
            throw new Error("EMAIL_ALREADY_EXISTS");
        }

        const [companyAdminRole] = await db
            .select({ id: roles.id })
            .from(roles)
            .where(and(eq(roles.name, "company_admin"), eq(roles.active, true)))
            .limit(1);
        if (!companyAdminRole) {
            throw new Error("ROLE_NOT_FOUND");
        }
        companyAdminRoleId = companyAdminRole.id;

        const desiredUsername = data.admin.username
            ? data.admin.username.trim().toLowerCase()
            : `administrator.${slugifyCompanyName(data.tradeName)}`;
        adminUsername = await resolveUniqueUsername(
            desiredUsername,
            Boolean(data.admin.username),
        );
    }

    const newCompany = await companiesRepo.create({
        registeredCompanyName: data.registeredCompanyName,
        tradeName: data.tradeName,
        cnpj: cleanedCnpj,
        accountType: "business",
        email: data.email,
        phone: data.phone,
        motherId: null,
        active: true,
    });

    await userCompaniesRepo.create({
        userId: creatorUserId,
        companyId: newCompany.id,
        isDefault: false,
    });

    let adminUser: { id: string; username: string; role: string } | undefined;

    if (data.admin && adminUsername && cleanedAdminCpf && companyAdminRoleId) {
        const hashedPassword = await hashPassword(data.admin.password);
        const [createdAdmin] = await db
            .insert(users)
            .values({
                name: data.admin.name.trim(),
                surname: data.admin.surname.trim(),
                username: adminUsername,
                email: data.admin.email,
                emailVerified: true,
                password: hashedPassword,
                roleId: companyAdminRoleId,
                primaryCompanyId: newCompany.id,
                cpf: cleanedAdminCpf,
                active: true,
                passwordChangeRequired: true,
            })
            .returning({
                id: users.id,
                username: users.username,
            });

        await userCompaniesRepo.create({
            userId: createdAdmin.id,
            companyId: newCompany.id,
            isDefault: true,
        });

        adminUser = {
            id: createdAdmin.id,
            username: createdAdmin.username,
            role: "company_admin",
        };
    }

    return { company: newCompany, adminUser };
}

export async function usecaseUpdateMotherCompany(
    id: string,
    data: UpdateCompanyInput,
) {
    const companiesRepo = new CompaniesRepository();
    const target = await companiesRepo.findById(id);

    if (!target || target.motherId !== null) {
        throw new Error("MOTHER_COMPANY_NOT_FOUND");
    }

    const updated = await companiesRepo.update(id, {
        ...data,
        ...(data.active === false
            ? {
                  smtpProvider: null,
                  smtpUser: null,
                  smtpPassEncrypted: null,
                  smtpPassIv: null,
                  smtpPassTag: null,
                  smtpKeyId: null,
                  smtpUpdatedAt: null,
                  billingSmtpProvider: null,
                  billingSmtpUser: null,
                  billingSmtpPassEncrypted: null,
                  billingSmtpPassIv: null,
                  billingSmtpPassTag: null,
                  billingSmtpKeyId: null,
                  billingSmtpUpdatedAt: null,
              }
            : {}),
    });
    if (!updated) {
        throw new Error("MOTHER_COMPANY_NOT_FOUND");
    }

    return updated;
}

export async function usecaseUpdateMyCompanySettings(
    companyId: string,
    data: UpdateMyCompanySettingsInput,
) {
    const companiesRepo = new CompaniesRepository();
    const target = await companiesRepo.findById(companyId);

    if (!target || !target.active) {
        throw new Error("COMPANY_NOT_FOUND");
    }

    const updates: UpdateCompanyDatabaseInput = {};

    if (data.allowManualFinanceCodes !== undefined) {
        updates.allowManualFinanceCodes = data.allowManualFinanceCodes;
    }

    if (data.email !== undefined) {
        if (data.email === null || data.email === "") {
            updates.email = null;
        } else {
            if (/[\r\n\0]/.test(data.email)) {
                throw new Error("INVALID_EMAIL");
            }
            updates.email = data.email.trim().toLowerCase();
        }
    }

    if (data.phone !== undefined) {
        if (data.phone === null || data.phone === "") {
            updates.phone = null;
        } else {
            const trimmedPhone = data.phone.trim();
            const phoneDigits = trimmedPhone.replace(/\D/g, "");
            if (
                !/^[0-9+\-()\s]{8,25}$/.test(trimmedPhone) ||
                phoneDigits.length < 8 ||
                phoneDigits.length > 15
            ) {
                throw new Error("INVALID_PHONE");
            }
            updates.phone = trimmedPhone;
        }
    }

    const hasPixInput =
        data.pixKeyType !== undefined ||
        data.pixKey !== undefined ||
        data.pixBankName !== undefined;

    if (hasPixInput) {
        const hasNonEmptyPixInput =
            (data.pixKeyType !== undefined && data.pixKeyType !== null) ||
            (data.pixKey !== undefined &&
                data.pixKey !== null &&
                data.pixKey.trim() !== "") ||
            (data.pixBankName !== undefined &&
                data.pixBankName !== null &&
                data.pixBankName.trim() !== "");

        if (target.accountType === "personal" && hasNonEmptyPixInput) {
            throw new Error("PERSONAL_PIX_NOT_SUPPORTED");
        }

        if (data.pixKeyType === null) {
            updates.pixKeyType = null;
            updates.pixKey = null;
            updates.pixBankName = null;
        } else {
            const effectiveType =
                data.pixKeyType !== undefined ? data.pixKeyType : target.pixKeyType;

            if (!effectiveType) {
                if (hasNonEmptyPixInput) {
                    throw new Error("PIX_KEY_TYPE_REQUIRED");
                }
                updates.pixKeyType = null;
                updates.pixKey = null;
                updates.pixBankName = null;
            } else {
                updates.pixKeyType = effectiveType;

                if (effectiveType === "cnpj") {
                    updates.pixKey = target.cnpj;
                } else {
                    const candidateKey = (
                        data.pixKey !== undefined ? data.pixKey : target.pixKey
                    )?.trim();
                    if (!candidateKey || /[\r\n\0]/.test(candidateKey)) {
                        throw new Error("INVALID_PIX_KEY");
                    }

                    if (effectiveType === "email") {
                        const parsedEmail = z
                            .string()
                            .trim()
                            .email()
                            .max(120)
                            .toLowerCase()
                            .safeParse(candidateKey);
                        if (!parsedEmail.success) {
                            throw new Error("INVALID_PIX_KEY");
                        }
                        updates.pixKey = parsedEmail.data;
                    } else if (effectiveType === "phone") {
                        const phoneDigits = candidateKey.replace(/\D/g, "");
                        if (
                            phoneDigits.length < 10 ||
                            phoneDigits.length > 13 ||
                            (phoneDigits.length >= 12 &&
                                !phoneDigits.startsWith("55"))
                        ) {
                            throw new Error("INVALID_PIX_KEY");
                        }
                        updates.pixKey = phoneDigits;
                    } else if (effectiveType === "evp") {
                        if (
                            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                                candidateKey,
                            )
                        ) {
                            throw new Error("INVALID_PIX_KEY");
                        }
                        updates.pixKey = candidateKey.toLowerCase();
                    }
                }

                if (data.pixBankName !== undefined) {
                    const rawBank = data.pixBankName?.trim() || "";
                    if (!rawBank) {
                        updates.pixBankName = null;
                    } else if (
                        /(https?:\/\/|www\.|[\r\n\0])/i.test(rawBank) ||
                        !/^[A-Za-zÀ-ÿ0-9 .\-/&]{2,60}$/.test(rawBank)
                    ) {
                        throw new Error("INVALID_PIX_BANK_NAME");
                    } else {
                        updates.pixBankName = rawBank;
                    }
                }
            }
        }
    }

    const updated = await companiesRepo.update(companyId, updates);
    if (!updated) {
        throw new Error("COMPANY_NOT_FOUND");
    }

    return updated;
}

export async function usecaseCreateBranchCompany(
    data: CreateBranchCompanyInput,
    motherId: string,
    userId: string,
) {
    const companiesRepo = new CompaniesRepository();
    const userCompaniesRepo = new UserCompaniesRepository();

    const mother = await companiesRepo.findById(motherId);
    if (!mother || !mother.active || mother.motherId !== null) {
        throw new Error("MOTHER_COMPANY_NOT_FOUND");
    }
    if (mother.accountType === "personal") {
        throw new Error("PERSONAL_ACCOUNT_NOT_ALLOWED");
    }

    const cleanedCnpj = cnpjClean(data.cnpj);
    if (!cnpjValidate(cleanedCnpj)) {
        throw new Error("INVALID_CNPJ");
    }

    const existing = await companiesRepo.findByCnpj(cleanedCnpj);
    if (existing) {
        throw new Error("COMPANY_CNPJ_ALREADY_EXISTS");
    }

    const newBranch = await companiesRepo.create({
        registeredCompanyName: data.registeredCompanyName,
        tradeName: data.tradeName,
        cnpj: cleanedCnpj,
        accountType: "business",
        email: data.email,
        phone: data.phone,
        motherId: mother.id,
        active: true,
    });

    await userCompaniesRepo.create({
        userId,
        companyId: newBranch.id,
        isDefault: false,
    });

    return newBranch;
}

export async function usecaseUpdateBranchCompany(
    id: string,
    data: UpdateCompanyInput,
    actorRole: string,
    actorMotherId?: string,
) {
    const companiesRepo = new CompaniesRepository();
    const target = await companiesRepo.findById(id);

    if (!target || target.motherId === null) {
        throw new Error("BRANCH_COMPANY_NOT_FOUND");
    }

    if (actorRole !== "administrator" && target.motherId !== actorMotherId) {
        throw new Error("COMPANY_ACCESS_DENIED");
    }

    const updated = await companiesRepo.update(id, {
        ...data,
        ...(data.active === false
            ? {
                  smtpProvider: null,
                  smtpUser: null,
                  smtpPassEncrypted: null,
                  smtpPassIv: null,
                  smtpPassTag: null,
                  smtpKeyId: null,
                  smtpUpdatedAt: null,
                  billingSmtpProvider: null,
                  billingSmtpUser: null,
                  billingSmtpPassEncrypted: null,
                  billingSmtpPassIv: null,
                  billingSmtpPassTag: null,
                  billingSmtpKeyId: null,
                  billingSmtpUpdatedAt: null,
              }
            : {}),
    });
    if (!updated) {
        throw new Error("BRANCH_COMPANY_NOT_FOUND");
    }

    return updated;
}

export async function usecaseListMothers() {
    const companiesRepo = new CompaniesRepository();
    return await companiesRepo.findAllMothers();
}

export async function usecaseListBranches(
    motherId: string,
    includeInactive = true,
) {
    const companiesRepo = new CompaniesRepository();
    return await companiesRepo.findBranchesByMotherId(motherId, includeInactive);
}

export async function usecaseGetMyCompanies(
    userId: string,
    roleName: string,
    primaryCompanyId?: string | null,
) {
    const companiesRepo = new CompaniesRepository();
    const userCompaniesRepo = new UserCompaniesRepository();

    if (roleName === "administrator") {
        const list = await companiesRepo.findAllActive();
        return { companies: list, isMother: true };
    }

    const linkedCompanies = await userCompaniesRepo.findCompaniesByUserId(userId);
    const byId = new Map(linkedCompanies.map((c) => [c.id, c]));

    if (primaryCompanyId && !byId.has(primaryCompanyId)) {
        const primary = await companiesRepo.findById(primaryCompanyId);
        if (primary && primary.active) {
            byId.set(primary.id, primary);
        }
    }

    const directCompanies = [...byId.values()];
    const motherCompanies = directCompanies.filter(
        (c) => c.motherId === null && c.accountType !== "personal",
    );

    if (roleName !== "colaborator" && motherCompanies.length > 0) {
        const branchGroups = await Promise.all(
            motherCompanies.map((m) => companiesRepo.findBranchesByMotherId(m.id, false)),
        );
        for (const branches of branchGroups) {
            for (const branch of branches) {
                byId.set(branch.id, branch);
            }
        }
        return { companies: [...byId.values()], isMother: true };
    }

    return { companies: directCompanies, isMother: false };
}

export async function usecaseCreatePersonalWorkspace(
    userId: string,
    data: CreatePersonalCompanyInput,
) {
    const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    if (!user || !user.active || user.anonymizedAt) {
        throw new Error("USER_NOT_FOUND");
    }

    const cleanedCpf = cpfClean(user.cpf);
    if (!(await cpfValidateNormal(cleanedCpf))) {
        throw new Error("INVALID_CPF");
    }

    const companiesRepo = new CompaniesRepository();
    const existingPersonal = await companiesRepo.findByCnpj(cleanedCpf);
    if (existingPersonal) {
        throw new Error("PERSONAL_ACCOUNT_ALREADY_EXISTS");
    }

    const fullName = `${user.name} ${user.surname}`.trim() || user.username;
    const resolvedTradeName = data.tradeName?.trim() || fullName;

    try {
        return await db.transaction(async (tx) => {
            const [newCompany] = await tx
                .insert(companies)
                .values({
                    registeredCompanyName: fullName,
                    tradeName: resolvedTradeName,
                    cnpj: cleanedCpf,
                    accountType: "personal",
                    email: user.email,
                    phone: null,
                    motherId: null,
                    active: true,
                })
                .returning();

            await tx.insert(userCompanies).values({
                userId: user.id,
                companyId: newCompany.id,
                isDefault: false,
            });

            await ensureDefaultFinancialCategories(newCompany.id, tx, "personal");

            return newCompany;
        });
    } catch (err) {
        const pgErr = err as { code?: string; cause?: { code?: string } };
        const pgCode = pgErr?.code ?? pgErr?.cause?.code;
        if (pgCode === "23505") {
            throw new Error("PERSONAL_ACCOUNT_ALREADY_EXISTS");
        }
        throw err;
    }
}

export type CompanyActorScope = {
    motherId: string;
    isMother: boolean;
    accessibleCompanyIds: string[];
    isPlatformAdmin: boolean;
};

async function resolveAllowedCompanyIdsForActor(
    scope: CompanyActorScope,
): Promise<string[]> {
    if (!scope.isPlatformAdmin && !scope.isMother) {
        return [...scope.accessibleCompanyIds];
    }

    const companiesRepo = new CompaniesRepository();
    const branches = await companiesRepo.findBranchesByMotherId(scope.motherId, true);
    return [scope.motherId, ...branches.map((b) => b.id)];
}

export async function usecaseListCompanyUsers(scope: CompanyActorScope) {
    const allowedCompanyIds = await resolveAllowedCompanyIdsForActor(scope);
    if (allowedCompanyIds.length === 0) {
        return [];
    }

    const rows = await db
        .select({
            id: users.id,
            name: users.name,
            surname: users.surname,
            username: users.username,
            email: users.email,
            cpf: users.cpf,
            roleId: users.roleId,
            roleName: roles.name,
            primaryCompanyId: users.primaryCompanyId,
            companyName: companies.tradeName,
            active: users.active,
            passwordChangeRequired: users.passwordChangeRequired,
            createdAt: users.createdAt,
        })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .leftJoin(companies, eq(users.primaryCompanyId, companies.id))
        .where(
            and(
                inArray(users.primaryCompanyId, allowedCompanyIds),
                ne(roles.name, "administrator"),
            ),
        )
        .orderBy(desc(users.createdAt));

    return rows.map((row) => ({
        ...row,
        cpf: maskCpf(row.cpf),
    }));
}

export async function usecaseCreateCompanyUser(
    data: CreateCompanyUserInput,
    scope: CompanyActorScope,
    defaultCompanyId: string,
) {
    if ((data.roleName as string) === "administrator") {
        throw new Error("FORBIDDEN_ROLE");
    }

    const allowedCompanyIds = await resolveAllowedCompanyIdsForActor(scope);
    const targetCompanyId = data.companyId || defaultCompanyId;

    if (!allowedCompanyIds.includes(targetCompanyId)) {
        throw new Error("COMPANY_ACCESS_DENIED");
    }

    const cleanedCpf = cpfClean(data.cpf);
    if (!/^\d{11}$/.test(cleanedCpf)) {
        throw new Error("INVALID_CPF");
    }

    const [cpfTaken] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.cpf, cleanedCpf))
        .limit(1);
    if (cpfTaken) {
        throw new Error("CPF_ALREADY_EXISTS");
    }

    const [emailTaken] = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${data.email}`)
        .limit(1);
    if (emailTaken) {
        throw new Error("EMAIL_ALREADY_EXISTS");
    }

    const [targetRole] = await db
        .select()
        .from(roles)
        .where(and(eq(roles.name, data.roleName), eq(roles.active, true)))
        .limit(1);
    if (!targetRole) {
        throw new Error("ROLE_NOT_FOUND");
    }

    const companiesRepo = new CompaniesRepository();
    const targetCompany = await companiesRepo.findById(targetCompanyId);
    if (!targetCompany) {
        throw new Error("COMPANY_NOT_FOUND");
    }
    if (targetCompany.accountType === "personal") {
        throw new Error("PERSONAL_ACCOUNT_NOT_ALLOWED");
    }

    let desiredUsername: string;
    if (data.username?.trim()) {
        desiredUsername = data.username.trim().toLowerCase();
    } else if (data.roleName === "company_admin") {
        desiredUsername = `administrator.${slugifyCompanyName(targetCompany.tradeName)}`;
    } else {
        desiredUsername = generateNick(data.name, data.surname);
    }

    const finalUsername = await resolveUniqueUsername(
        desiredUsername,
        Boolean(data.username?.trim()),
    );

    const hashedPassword = await hashPassword(data.password);

    const [created] = await db
        .insert(users)
        .values({
            name: data.name.trim(),
            surname: data.surname.trim(),
            username: finalUsername,
            email: data.email,
            emailVerified: true,
            password: hashedPassword,
            roleId: targetRole.id,
            primaryCompanyId: targetCompanyId,
            cpf: cleanedCpf,
            active: true,
            passwordChangeRequired: true,
        })
        .returning();

    const userCompaniesRepo = new UserCompaniesRepository();
    await userCompaniesRepo.create({
        userId: created.id,
        companyId: targetCompanyId,
        isDefault: true,
    });

    return {
        id: created.id,
        name: created.name,
        surname: created.surname,
        username: created.username,
        email: created.email,
        cpf: maskCpf(created.cpf),
        roleId: created.roleId,
        roleName: targetRole.name,
        primaryCompanyId: created.primaryCompanyId,
        companyName: targetCompany.tradeName,
        active: created.active,
        passwordChangeRequired: created.passwordChangeRequired,
        createdAt: created.createdAt,
    };
}

export async function usecaseUpdateCompanyUser(
    targetUserId: string,
    data: UpdateCompanyUserInput,
    scope: CompanyActorScope,
) {
    if (data.roleName && (data.roleName as string) === "administrator") {
        throw new Error("FORBIDDEN_ROLE");
    }

    const allowedCompanyIds = await resolveAllowedCompanyIdsForActor(scope);

    const [existing] = await db
        .select({
            user: users,
            roleName: roles.name,
        })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(eq(users.id, targetUserId))
        .limit(1);

    if (!existing) {
        throw new Error("USER_NOT_FOUND");
    }

    if (
        existing.roleName === "administrator" ||
        !existing.user.primaryCompanyId ||
        !allowedCompanyIds.includes(existing.user.primaryCompanyId)
    ) {
        throw new Error("COMPANY_ACCESS_DENIED");
    }

    const updates: Partial<typeof users.$inferInsert> = {};

    if (data.name !== undefined) updates.name = data.name.trim();
    if (data.surname !== undefined) updates.surname = data.surname.trim();
    if (data.active !== undefined) updates.active = data.active;
    if (data.email !== undefined) {
        const [emailTaken] = await db
            .select({ id: users.id })
            .from(users)
            .where(
                and(
                    sql`lower(${users.email}) = ${data.email}`,
                    ne(users.id, targetUserId),
                ),
            )
            .limit(1);
        if (emailTaken) {
            throw new Error("EMAIL_ALREADY_EXISTS");
        }
        updates.email = data.email;
    }

    if (data.roleName !== undefined) {
        const [targetRole] = await db
            .select()
            .from(roles)
            .where(and(eq(roles.name, data.roleName), eq(roles.active, true)))
            .limit(1);
        if (!targetRole) {
            throw new Error("ROLE_NOT_FOUND");
        }
        updates.roleId = targetRole.id;
    }

    if (data.companyId !== undefined) {
        if (!allowedCompanyIds.includes(data.companyId)) {
            throw new Error("COMPANY_ACCESS_DENIED");
        }
        updates.primaryCompanyId = data.companyId;
    }

    if (data.password !== undefined) {
        updates.password = await hashPassword(data.password);
        updates.passwordChangeRequired = true;
    }

    await db.transaction(async (tx) => {
        if (data.companyId !== undefined) {
            // Preserva vínculos de espaços pessoais (account_type = 'personal') ao trocar a empresa PJ.
            const personalCompanyIds = tx
                .select({ id: companies.id })
                .from(companies)
                .where(eq(companies.accountType, "personal"));
            await tx
                .delete(userCompanies)
                .where(
                    and(
                        eq(userCompanies.userId, targetUserId),
                        notInArray(userCompanies.companyId, personalCompanyIds),
                    ),
                );
            const [existingTargetLink] = await tx
                .select({ id: userCompanies.id })
                .from(userCompanies)
                .where(
                    and(
                        eq(userCompanies.userId, targetUserId),
                        eq(userCompanies.companyId, data.companyId),
                    ),
                )
                .limit(1);
            if (existingTargetLink) {
                await tx
                    .update(userCompanies)
                    .set({ isDefault: true })
                    .where(eq(userCompanies.id, existingTargetLink.id));
            } else {
                await tx.insert(userCompanies).values({
                    userId: targetUserId,
                    companyId: data.companyId,
                    isDefault: true,
                });
            }
        }

        if (Object.keys(updates).length > 0 || data.password !== undefined) {
            await tx
                .update(users)
                .set({
                    ...updates,
                    ...(data.password !== undefined
                        ? { tokenVersion: sql`${users.tokenVersion} + 1` }
                        : {}),
                })
                .where(eq(users.id, targetUserId));
        }
    });

    const [updated] = await db
        .select({
            id: users.id,
            name: users.name,
            surname: users.surname,
            username: users.username,
            email: users.email,
            cpf: users.cpf,
            roleId: users.roleId,
            roleName: roles.name,
            primaryCompanyId: users.primaryCompanyId,
            companyName: companies.tradeName,
            active: users.active,
            passwordChangeRequired: users.passwordChangeRequired,
            createdAt: users.createdAt,
        })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .leftJoin(companies, eq(users.primaryCompanyId, companies.id))
        .where(eq(users.id, targetUserId))
        .limit(1);

    return updated
        ? {
              ...updated,
              cpf: maskCpf(updated.cpf),
          }
        : undefined;
}

export async function usecaseUpdateCompanySmtp(
    companyId: string,
    actorUserId: string,
    data: UpdateCompanySmtpInput,
) {
    const [user] = await db
        .select({
            id: users.id,
            password: users.password,
            active: users.active,
        })
        .from(users)
        .where(eq(users.id, actorUserId))
        .limit(1);

    if (!user || !user.active) {
        throw new Error("USER_NOT_FOUND");
    }

    const validPassword = await verifyPassword(
        data.currentPassword,
        user.password,
    );
    if (!validPassword) {
        throw new Error("INVALID_CURRENT_PASSWORD");
    }

    const companiesRepo = new CompaniesRepository();
    const target = await companiesRepo.findById(companyId);
    if (!target || !target.active) {
        throw new Error("COMPANY_NOT_FOUND");
    }
    if (target.accountType === "personal") {
        throw new Error("PERSONAL_SMTP_NOT_SUPPORTED");
    }

    if (
        /[\r\n\0]/.test(data.smtpUser) ||
        /[\r\n\0]/.test(data.smtpPassword)
    ) {
        throw new Error("INVALID_SMTP_CREDENTIALS");
    }

    const purpose = data.purpose ?? "default";
    const aadContext =
        purpose === "billing"
            ? `${companyId}:billing_smtp_pass`
            : `${companyId}:smtp_pass`;
    const encrypted = encryptSecret(data.smtpPassword, aadContext);
    const normalizedUser = data.smtpUser.trim().toLowerCase();
    const now = new Date();

    const updatePayload =
        purpose === "billing"
            ? {
                  billingSmtpProvider: data.provider,
                  billingSmtpUser: normalizedUser,
                  billingSmtpPassEncrypted: encrypted.encrypted,
                  billingSmtpPassIv: encrypted.iv,
                  billingSmtpPassTag: encrypted.tag,
                  billingSmtpKeyId: encrypted.keyId,
                  billingSmtpUpdatedAt: now,
              }
            : {
                  smtpProvider: data.provider,
                  smtpUser: normalizedUser,
                  smtpPassEncrypted: encrypted.encrypted,
                  smtpPassIv: encrypted.iv,
                  smtpPassTag: encrypted.tag,
                  smtpKeyId: encrypted.keyId,
                  smtpUpdatedAt: now,
              };

    const updated = await companiesRepo.update(companyId, updatePayload);

    if (!updated) {
        throw new Error("COMPANY_NOT_FOUND");
    }

    return updated;
}

export async function usecaseTestCompanySmtp(
    companyId: string,
    purpose: "default" | "billing" = "default",
): Promise<{
    purpose: "default" | "billing";
    provider: SmtpProviderId;
    smtpUser: string;
}> {
    const companiesRepo = new CompaniesRepository();
    const target = await companiesRepo.findById(companyId);
    if (!target || !target.active) {
        throw new Error("COMPANY_NOT_FOUND");
    }
    if (target.accountType === "personal") {
        throw new Error("PERSONAL_SMTP_NOT_SUPPORTED");
    }

    const provider =
        purpose === "billing" ? target.billingSmtpProvider : target.smtpProvider;
    const smtpUser =
        purpose === "billing" ? target.billingSmtpUser : target.smtpUser;
    const encrypted =
        purpose === "billing"
            ? target.billingSmtpPassEncrypted
            : target.smtpPassEncrypted;
    const iv =
        purpose === "billing" ? target.billingSmtpPassIv : target.smtpPassIv;
    const tag =
        purpose === "billing" ? target.billingSmtpPassTag : target.smtpPassTag;
    const keyId =
        purpose === "billing" ? target.billingSmtpKeyId : target.smtpKeyId;

    if (
        !provider ||
        !isValidSmtpProvider(provider) ||
        !smtpUser ||
        !encrypted ||
        !iv ||
        !tag
    ) {
        throw new Error("COMPANY_SMTP_NOT_CONFIGURED");
    }

    const aadContext =
        purpose === "billing"
            ? `${companyId}:billing_smtp_pass`
            : `${companyId}:smtp_pass`;

    const decryptedPassword = decryptSecret(
        { encrypted, iv, tag, keyId },
        aadContext,
    );

    const smtpTransport = createCompanySmtpTransport(
        provider,
        smtpUser,
        decryptedPassword,
    );

    try {
        await smtpTransport.verify();
        return {
            purpose,
            provider,
            smtpUser,
        };
    } catch {
        throw new Error("SMTP_CONNECTION_FAILED");
    } finally {
        smtpTransport.close();
    }
}

export async function usecaseRemoveCompanySmtp(
    companyId: string,
    purpose: "default" | "billing" = "default",
) {
    const companiesRepo = new CompaniesRepository();
    const target = await companiesRepo.findById(companyId);
    if (!target || !target.active) {
        throw new Error("COMPANY_NOT_FOUND");
    }

    const clearPayload =
        purpose === "billing"
            ? {
                  billingSmtpProvider: null,
                  billingSmtpUser: null,
                  billingSmtpPassEncrypted: null,
                  billingSmtpPassIv: null,
                  billingSmtpPassTag: null,
                  billingSmtpKeyId: null,
                  billingSmtpUpdatedAt: null,
              }
            : {
                  smtpProvider: null,
                  smtpUser: null,
                  smtpPassEncrypted: null,
                  smtpPassIv: null,
                  smtpPassTag: null,
                  smtpKeyId: null,
                  smtpUpdatedAt: null,
              };

    const updated = await companiesRepo.update(companyId, clearPayload);

    if (!updated) {
        throw new Error("COMPANY_NOT_FOUND");
    }

    return updated;
}
