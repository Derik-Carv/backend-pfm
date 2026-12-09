import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { app } from "@/app";
import { db } from "@/database/index";
import {
    auditLogs,
    bundled,
    clients,
    companies,
    companyRegistrationRequests,
    costCenters,
    emailVerificationCodes,
    financialAccounts,
    financialCategories,
    financialEntries,
    financialIdempotencyKeys,
    financialSettlements,
    legalAcceptances,
    roles,
    services,
    userCompanies,
    users,
} from "@/database/schema/schema";
import { EmailVerificationCodesRepository } from "@/database/tables/emailVerificationCodes/emailVerificationCodes.repository";
import { decryptSecret } from "@/lib/crypto/secrets";
import { hashPassword } from "@/lib/hash";
import { runLgpdRetentionCleanup } from "@/lib/lgpd/retention";
import { maskCpf } from "@/lib/lgpd/legal.constants";
import { JWT_EXPIRES_IN_SECONDS, jwtTokenGenerate } from "@/lib/jwt/jwt";
import {
    cnpjValidate,
    maskTenantDocument,
} from "@/utils/checkCnpj";
import { cpfValidateNormal } from "@/utils/checkCpf";
import { eq, inArray, or } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";

function makeValidCpf(seed9: string): string {
    const base = seed9.replace(/\D/g, "").slice(0, 9).padEnd(9, "1");
    let sum = 0;
    for (let i = 0; i < 9; i++) {
        sum += Number(base[i]) * (10 - i);
    }
    const d1 = ((sum * 10) % 11) % 10;
    let sum2 = 0;
    const withD1 = `${base}${d1}`;
    for (let i = 0; i < 10; i++) {
        sum2 += Number(withD1[i]) * (11 - i);
    }
    const d2 = ((sum2 * 10) % 11) % 10;
    return `${withD1}${d2}`;
}

function makeValidCnpj(seed12: string): string {
    const base = seed12.replace(/\D/g, "").slice(0, 12).padEnd(12, "1");
    const calc = (digits: string, weights: number[]) => {
        const sum = weights.reduce(
            (acc, weight, idx) => acc + Number(digits[idx]) * weight,
            0,
        );
        const rem = sum % 11;
        return rem < 2 ? 0 : 11 - rem;
    };
    const d1 = calc(base, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const withD1 = `${base}${d1}`;
    const d2 = calc(withD1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const result = `${withD1}${d2}`;
    if (!cnpjValidate(result)) {
        throw new Error(`Generated invalid CNPJ from seed ${seed12}: ${result}`);
    }
    return result;
}

describe("Personal CPF Accounts & Document Validation", () => {
    const otpRepo = new EmailVerificationCodesRepository();
    const suffix = String(Date.now()).slice(-7);
    const personalEmail = `cpf.personal.${suffix}@example.test`.toLowerCase();
    const personalPassword = `Pass!${suffix}Aa`;
    const personalCpf = makeValidCpf(`41${suffix}`);
    const otherValidCpf = makeValidCpf(`52${suffix}`);
    const businessCnpj = makeValidCnpj(`31${suffix}001`);
    const businessAdminCpf = makeValidCpf(`63${suffix}`);
    const businessPassword = `BizPass!${suffix}Aa`;

    let personalCompanyId = "";
    let personalUserId = "";
    let personalToken = "";
    let personalCategoryId = "";

    let businessCompanyId = "";
    let businessUserId = "";
    let businessToken = "";
    let businessCategoryId = "";

    const trackedEmails = [personalEmail, `biz.${suffix}@example.test`];

    beforeAll(async () => {
        await app.ready();

        const [companyAdminRole] = await db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.name, "company_admin"))
            .limit(1);

        if (!companyAdminRole) {
            throw new Error("Role company_admin must exist in test DB");
        }

        const [bizComp] = await db
            .insert(companies)
            .values({
                registeredCompanyName: `Biz Test ${suffix} LTDA`,
                tradeName: `Biz Test ${suffix}`,
                cnpj: businessCnpj,
                accountType: "business",
                active: true,
            })
            .returning();
        businessCompanyId = bizComp.id;

        const businessPasswordHash = await hashPassword(businessPassword);
        const [bizUser] = await db
            .insert(users)
            .values({
                id: uuidv7(),
                name: "Biz",
                surname: "Admin",
                username: `biz.admin.${suffix}`,
                email: `biz.${suffix}@example.test`,
                emailVerified: true,
                password: businessPasswordHash,
                roleId: companyAdminRole.id,
                primaryCompanyId: businessCompanyId,
                cpf: businessAdminCpf,
                active: true,
                passwordChangeRequired: false,
                tokenVersion: 1,
            })
            .returning();
        businessUserId = bizUser.id;

        await db.insert(userCompanies).values({
            userId: businessUserId,
            companyId: businessCompanyId,
            isDefault: true,
        });

        businessToken = app.jwt.sign({
            id: businessUserId,
            role: "company_admin",
            cpf: businessAdminCpf,
            tv: 1,
            acessNow: new Date().toISOString(),
        });
    });

    afterAll(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const companyIds = [personalCompanyId, businessCompanyId].filter(Boolean);
        const userIds = [personalUserId, businessUserId].filter(Boolean);

        if (companyIds.length > 0) {
            await db
                .delete(financialIdempotencyKeys)
                .where(inArray(financialIdempotencyKeys.companyId, companyIds));
            await db
                .delete(financialSettlements)
                .where(inArray(financialSettlements.companyId, companyIds));
            await db
                .delete(financialEntries)
                .where(inArray(financialEntries.companyId, companyIds));
            await db
                .delete(costCenters)
                .where(inArray(costCenters.companyId, companyIds));
            await db
                .delete(financialCategories)
                .where(inArray(financialCategories.companyId, companyIds));
            await db
                .delete(financialAccounts)
                .where(inArray(financialAccounts.companyId, companyIds));
            await db
                .delete(auditLogs)
                .where(inArray(auditLogs.companyId, companyIds));
        }

        if (userIds.length > 0) {
            await db
                .delete(auditLogs)
                .where(inArray(auditLogs.actorId, userIds));
            await db
                .delete(legalAcceptances)
                .where(inArray(legalAcceptances.userId, userIds));
            await db
                .delete(userCompanies)
                .where(inArray(userCompanies.userId, userIds));
        }

        const reqFilter = or(
            inArray(companyRegistrationRequests.adminEmail, trackedEmails),
            eq(companyRegistrationRequests.cnpj, personalCpf),
            ...(userIds.length > 0
                ? [inArray(companyRegistrationRequests.approvedUserId, userIds)]
                : []),
            ...(companyIds.length > 0
                ? [inArray(companyRegistrationRequests.approvedCompanyId, companyIds)]
                : []),
        );

        const matchingReqs = await db
            .select({ id: companyRegistrationRequests.id })
            .from(companyRegistrationRequests)
            .where(reqFilter);
        const reqIds = matchingReqs.map((r) => r.id);
        if (reqIds.length > 0) {
            await db
                .delete(legalAcceptances)
                .where(inArray(legalAcceptances.companyRequestId, reqIds));
        }

        await db.delete(companyRegistrationRequests).where(reqFilter);
        await db
            .delete(emailVerificationCodes)
            .where(inArray(emailVerificationCodes.email, trackedEmails));

        if (userIds.length > 0) {
            await db.delete(users).where(inArray(users.id, userIds));
        }
        if (companyIds.length > 0) {
            await db.delete(companies).where(inArray(companies.id, companyIds));
        }
    });

    it("validates CNPJ check digits and masks CPF tenant documents", async () => {
        expect(await cpfValidateNormal(personalCpf)).toBe(true);
        expect(await cpfValidateNormal("12345678900")).toBe(false);
        expect(cnpjValidate(businessCnpj)).toBe(true);
        expect(cnpjValidate("11.222.333/0001-81")).toBe(true);
        expect(cnpjValidate("00.000.000/0000-00")).toBe(false);
        expect(cnpjValidate("11.111.111/1111-11")).toBe(false);
        expect(cnpjValidate("11222333000180")).toBe(false);
        expect(cnpjValidate("123456")).toBe(false);

        expect(maskTenantDocument("12345678909", "personal")).toBe(maskCpf("12345678909"));
        expect(maskTenantDocument("12345678909")).toBe(maskCpf("12345678909"));
        expect(maskTenantDocument("11222333000181", "business")).toBe("11222333000181");
        expect(maskTenantDocument(null, "personal")).toBe("");
    });

    it("rejects mathematically invalid CPF or CNPJ during onboarding OTP request", async () => {
        const badCpfRes = await app.inject({
            method: "POST",
            url: "/public/company-requests/request-code",
            payload: {
                accountType: "personal",
                email: `invalid.cpf.${suffix}@example.test`,
                cpf: "12345678900",
                name: "Teste",
            },
        });
        expect(badCpfRes.statusCode).toBe(400);

        const badCnpjRes = await app.inject({
            method: "POST",
            url: "/public/company-requests/request-code",
            payload: {
                accountType: "business",
                email: `invalid.cnpj.${suffix}@example.test`,
                cnpj: "11222333000199",
                name: "Empresa",
            },
        });
        expect(badCnpjRes.statusCode).toBe(400);
    });

    it("auto-activates personal CPF account via OTP without SaaS admin approval and masks CPF", async () => {
        await otpRepo.createCode(personalEmail, "company_register", "654321", 15);

        const submitRes = await app.inject({
            method: "POST",
            url: "/public/company-requests",
            payload: {
                accountType: "personal",
                tradeName: `Espaço ${suffix}`,
                adminName: "Maria",
                adminSurname: "Silva",
                adminEmail: personalEmail,
                adminCpf: personalCpf,
                adminPassword: personalPassword,
                code: "654321",
                acceptedTerms: true,
                acceptedPrivacy: true,
            },
        });

        expect(submitRes.statusCode).toBe(201);
        const body = submitRes.json();
        expect(body.autoApproved).toBe(true);
        expect(body.request.accountType).toBe("personal");
        expect(body.request.status).toBe("approved");
        expect(body.request.cnpj).toBe(maskCpf(personalCpf));
        expect(body.username).toBeTruthy();

        const [createdUser] = await db
            .select()
            .from(users)
            .where(eq(users.email, personalEmail))
            .limit(1);
        expect(createdUser).toBeDefined();
        expect(createdUser.active).toBe(true);
        expect(createdUser.emailVerified).toBe(true);
        expect(createdUser.passwordChangeRequired).toBe(false);
        personalUserId = createdUser.id;
        personalCompanyId = createdUser.primaryCompanyId ?? "";

        const [createdCompany] = await db
            .select()
            .from(companies)
            .where(eq(companies.id, personalCompanyId))
            .limit(1);
        expect(createdCompany).toBeDefined();
        expect(createdCompany.accountType).toBe("personal");
        expect(createdCompany.active).toBe(true);
        expect(createdCompany.motherId).toBeNull();
        expect(createdCompany.cnpj).toBe(personalCpf);

        // Anti-enumeration: subsequent request-code with existing CPF/email returns 200
        await db
            .delete(emailVerificationCodes)
            .where(eq(emailVerificationCodes.email, personalEmail));
        const enumRes = await app.inject({
            method: "POST",
            url: "/public/company-requests/request-code",
            payload: {
                accountType: "personal",
                email: personalEmail,
                cpf: personalCpf,
                name: "Maria",
            },
        });
        expect(enumRes.statusCode).toBe(200);

        // Immediate login works without password change prompt or legal gate
        const loginRes = await app.inject({
            method: "POST",
            url: "/public/login",
            payload: {
                username: personalEmail,
                password: personalPassword,
            },
        });
        expect(loginRes.statusCode).toBe(200);
        const loginBody = loginRes.json();
        expect(loginBody.token).toBeTruthy();
        expect(loginBody.passwordChangeRequired).toBe(false);
        expect(loginBody.legalAcceptanceRequired).toBe(false);
        personalToken = loginBody.token;
    });

    it("enforces personal tenant guards across companies, NF, privacy, and finance", async () => {
        // /companies/me masks CPF and ignores x-view-scope: consolidated
        const companiesMeRes = await app.inject({
            method: "GET",
            url: "/companies/me",
            headers: {
                Authorization: `Bearer ${personalToken}`,
                "x-view-scope": "consolidated",
            },
        });
        expect(companiesMeRes.statusCode).toBe(200);
        const companiesMeBody = companiesMeRes.json();
        expect(companiesMeBody.isConsolidated).toBe(false);
        expect(companiesMeBody.companies[0].accountType).toBe("personal");
        expect(companiesMeBody.companies[0].cnpj).toBe(maskCpf(personalCpf));

        // /account/privacy/me masks tenant document and reports personal accountType
        const privacyMeRes = await app.inject({
            method: "GET",
            url: "/account/privacy/me",
            headers: { Authorization: `Bearer ${personalToken}` },
        });
        expect(privacyMeRes.statusCode).toBe(200);
        const privacyMeBody = privacyMeRes.json();
        expect(privacyMeBody.companies[0].accountType).toBe("personal");
        expect(privacyMeBody.companies[0].cnpj).toBe(maskCpf(personalCpf));

        // Branches & team management blocked with 403 on personal account
        const createBranchRes = await app.inject({
            method: "POST",
            url: "/companies/branches",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                motherId: personalCompanyId,
                registeredCompanyName: "Filial Proibida LTDA",
                tradeName: "Filial Proibida",
                cnpj: makeValidCnpj(`78${suffix}001`),
            },
        });
        expect(createBranchRes.statusCode).toBe(403);

        const listUsersRes = await app.inject({
            method: "GET",
            url: "/companies/users",
            headers: { Authorization: `Bearer ${personalToken}` },
        });
        expect(listUsersRes.statusCode).toBe(403);

        const createUserRes = await app.inject({
            method: "POST",
            url: "/companies/users",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                name: "Outro",
                surname: "Usuario",
                email: `blocked.team.${suffix}@example.test`,
                cpf: otherValidCpf,
                password: personalPassword,
                roleName: "finance",
            },
        });
        expect(createUserRes.statusCode).toBe(403);

        // Notas fiscais e movimentações bloqueadas com 403 em conta pessoal; GET /companies/branches retorna []
        const listBranchesRes = await app.inject({
            method: "GET",
            url: "/companies/branches",
            headers: { Authorization: `Bearer ${personalToken}` },
        });
        expect(listBranchesRes.statusCode).toBe(200);
        expect(listBranchesRes.json().companies).toEqual([]);

        const movRes = await app.inject({
            method: "GET",
            url: "/movimentations",
            headers: { Authorization: `Bearer ${personalToken}` },
        });
        expect(movRes.statusCode).toBe(403);

        const notesRes = await app.inject({
            method: "GET",
            url: "/notes?page=1&limit=10",
            headers: { Authorization: `Bearer ${personalToken}` },
        });
        expect(notesRes.statusCode).toBe(403);

        // Personal finance categories are seeded cleanly
        const catRes = await app.inject({
            method: "GET",
            url: "/finance/categories",
            headers: { Authorization: `Bearer ${personalToken}` },
        });
        expect(catRes.statusCode).toBe(200);
        const cats = catRes.json().categories as Array<{ id: string; code: string; name: string }>;
        const housingCat = cats.find((c) => c.code === "2.01");
        expect(housingCat).toBeDefined();
        expect(housingCat?.name).toContain("Moradia");
        personalCategoryId = housingCat!.id;

        // Personal entry WITHOUT clientId succeeds with counterpartyName
        const entryWithNameRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            headers: {
                Authorization: `Bearer ${personalToken}`,
                "Idempotency-Key": `pers-named-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Compras do mês",
                counterpartyName: "Supermercado Central",
                categoryId: personalCategoryId,
                competenceDate: "2026-11-28",
                issueDate: "2026-11-28",
                dueDate: "2026-12-05",
                originalAmountCents: 35000,
                discountCents: 0,
                interestCents: 0,
                fineCents: 0,
                totalInstallments: 1,
                isIntercompany: false,
            },
        });
        expect(entryWithNameRes.statusCode).toBe(201);
        const namedEntry = entryWithNameRes.json().entries[0];
        expect(namedEntry.clientId).toBeNull();
        expect(namedEntry.counterpartyName).toBe("Supermercado Central");

        // Personal entry WITHOUT clientId and WITHOUT counterpartyName defaults cleanly
        const entryUnnamedRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            headers: {
                Authorization: `Bearer ${personalToken}`,
                "Idempotency-Key": `pers-unnamed-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Conta de energia",
                categoryId: personalCategoryId,
                competenceDate: "2026-11-28",
                issueDate: "2026-11-28",
                dueDate: "2026-12-10",
                originalAmountCents: 18000,
                discountCents: 0,
                interestCents: 0,
                fineCents: 0,
                totalInstallments: 1,
                isIntercompany: false,
            },
        });
        expect(entryUnnamedRes.statusCode).toBe(201);
        expect(entryUnnamedRes.json().entries[0].counterpartyName).toBe("Não informado");

        // Personal account cannot link NF or mark intercompany
        const nfBlockedRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            headers: {
                Authorization: `Bearer ${personalToken}`,
                "Idempotency-Key": `pers-nf-${suffix}`,
            },
            payload: {
                entryType: "receivable",
                description: "Tentativa NF",
                categoryId: personalCategoryId,
                nfId: uuidv7(),
                competenceDate: "2026-11-28",
                issueDate: "2026-11-28",
                dueDate: "2026-12-10",
                originalAmountCents: 10000,
                discountCents: 0,
                interestCents: 0,
                fineCents: 0,
                totalInstallments: 1,
                isIntercompany: false,
            },
        });
        expect(nfBlockedRes.statusCode).toBe(403);

        // Business CNPJ account still enforces CLIENT_REQUIRED when clientId is omitted
        const bizCatRes = await app.inject({
            method: "GET",
            url: "/finance/categories",
            headers: { Authorization: `Bearer ${businessToken}` },
        });
        expect(bizCatRes.statusCode).toBe(200);
        businessCategoryId = bizCatRes.json().categories[0].id;

        const bizNoClientRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            headers: {
                Authorization: `Bearer ${businessToken}`,
                "Idempotency-Key": `biz-noclient-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Despesa PJ sem cliente",
                categoryId: businessCategoryId,
                competenceDate: "2026-11-28",
                issueDate: "2026-11-28",
                dueDate: "2026-12-10",
                originalAmountCents: 25000,
                discountCents: 0,
                interestCents: 0,
                fineCents: 0,
                totalInstallments: 1,
                isIntercompany: false,
            },
        });
        expect(bizNoClientRes.statusCode).toBe(400);
        expect(bizNoClientRes.json().error).toBe("CLIENT_REQUIRED");

        // Empty business CNPJ tenant returns 200 with empty collections instead of 404
        const [bizHomeServices, bizHomeDash, bizServicesList, bizClients, bizStatuses] =
            await Promise.all([
                app.inject({
                    method: "GET",
                    url: "/home/services?page=1&limit=10",
                    headers: { Authorization: `Bearer ${businessToken}` },
                }),
                app.inject({
                    method: "GET",
                    url: "/home/services/index",
                    headers: { Authorization: `Bearer ${businessToken}` },
                }),
                app.inject({
                    method: "GET",
                    url: "/services/list",
                    headers: { Authorization: `Bearer ${businessToken}` },
                }),
                app.inject({
                    method: "GET",
                    url: "/clients?page=1&limit=10",
                    headers: { Authorization: `Bearer ${businessToken}` },
                }),
                app.inject({
                    method: "GET",
                    url: "/manager/services/status",
                    headers: { Authorization: `Bearer ${businessToken}` },
                }),
            ]);
        expect(bizHomeServices.statusCode).toBe(200);
        expect(bizHomeServices.json().services.list).toEqual([]);
        expect(bizHomeServices.json().services.pagination.total).toBe(0);
        expect(bizHomeDash.statusCode).toBe(200);
        expect(bizHomeDash.json().data.highValueServices).toEqual([]);
        expect(bizServicesList.statusCode).toBe(200);
        expect(bizServicesList.json().myServicesList.list).toEqual([]);
        expect(bizClients.statusCode).toBe(200);
        expect(bizClients.json().clients).toEqual([]);
        expect(bizStatuses.statusCode).toBe(200);
        expect(Array.isArray(bizStatuses.json().status)).toBe(true);
    });

    it("configures company contact and PIX settings securely with CNPJ enforcement and blocks PIX on personal CPF", async () => {
        const settingsRemoteIp = "198.51.100.241";
        // Save email, phone and PIX with type='cnpj': backend must force pixKey === company CNPJ
        const saveCnpjPix = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            remoteAddress: settingsRemoteIp,
            headers: { Authorization: `Bearer ${businessToken}` },
            payload: {
                email: "Fiscal@EmpresaTest.COM",
                phone: "(11) 98765-4321",
                pixKeyType: "cnpj",
                pixKey: "99999999000199",
                pixBankName: "Banco Inter",
            },
        });
        expect(saveCnpjPix.statusCode).toBe(200);
        const updatedBiz = saveCnpjPix.json().company;
        expect(updatedBiz.email).toBe("fiscal@empresatest.com");
        expect(updatedBiz.phone).toBe("(11) 98765-4321");
        expect(updatedBiz.pixKeyType).toBe("cnpj");
        expect(updatedBiz.pixKey).toBe(businessCnpj);
        expect(updatedBiz.pixBankName).toBe("Banco Inter");

        // Rejects phishing URL in bank name and invalid EVP key
        const badBank = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            remoteAddress: settingsRemoteIp,
            headers: { Authorization: `Bearer ${businessToken}` },
            payload: {
                pixKeyType: "cnpj",
                pixBankName: "https://golpe.example.com",
            },
        });
        expect(badBank.statusCode).toBe(400);

        const badEvp = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            remoteAddress: settingsRemoteIp,
            headers: { Authorization: `Bearer ${businessToken}` },
            payload: {
                pixKeyType: "evp",
                pixKey: "nao-eh-uuid-valido",
            },
        });
        expect(badEvp.statusCode).toBe(400);

        // Clears PIX cleanly with pixKeyType: null
        const clearPix = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            remoteAddress: settingsRemoteIp,
            headers: { Authorization: `Bearer ${businessToken}` },
            payload: {
                pixKeyType: null,
            },
        });
        expect(clearPix.statusCode).toBe(200);
        expect(clearPix.json().company.pixKeyType).toBeNull();
        expect(clearPix.json().company.pixKey).toBeNull();
        expect(clearPix.json().company.pixBankName).toBeNull();

        // Rejects PIX setup on Personal (CPF) workspace
        const personalPixBlocked = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            remoteAddress: settingsRemoteIp,
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                pixKeyType: "email",
                pixKey: personalEmail,
            },
        });
        expect(personalPixBlocked.statusCode).toBe(400);
    });

    it("stores company SMTP encrypted at rest, never exposes secrets in APIs, and erases on DELETE or retention", async () => {
        const smtpRemoteIp = "198.51.100.242";
        const prevKey = process.env.SMTP_ENCRYPTION_KEY;
        const prevKeyId = process.env.SMTP_ENCRYPTION_KEY_ID;
        process.env.SMTP_ENCRYPTION_KEY =
            prevKey ||
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        process.env.SMTP_ENCRYPTION_KEY_ID = prevKeyId || "v1";

        let inactiveCompanyId = "";
        try {
            // Wrong currentPassword -> 403
            const badPwd = await app.inject({
                method: "PUT",
                url: "/companies/me/smtp",
                remoteAddress: smtpRemoteIp,
                headers: { Authorization: `Bearer ${businessToken}` },
                payload: {
                    provider: "hostinger",
                    smtpUser: "cobranca@empresatest.com",
                    smtpPassword: "AppPassword!123",
                    currentPassword: "WrongPassword!999",
                    acceptDedicatedAccountNotice: true,
                },
            });
            expect(badPwd.statusCode).toBe(403);

            // Personal CPF account cannot configure custom SMTP -> 400
            const personalSmtpBlocked = await app.inject({
                method: "PUT",
                url: "/companies/me/smtp",
                remoteAddress: smtpRemoteIp,
                headers: { Authorization: `Bearer ${personalToken}` },
                payload: {
                    provider: "hostinger",
                    smtpUser: "cobranca@pessoal.com",
                    smtpPassword: "AppPassword!123",
                    currentPassword: personalPassword,
                    acceptDedicatedAccountNotice: true,
                },
            });
            expect(personalSmtpBlocked.statusCode).toBe(400);

            // Unknown provider (anti-SSRF catalog) -> 400
            const unknownProvider = await app.inject({
                method: "PUT",
                url: "/companies/me/smtp",
                remoteAddress: smtpRemoteIp,
                headers: { Authorization: `Bearer ${businessToken}` },
                payload: {
                    provider: "127.0.0.1",
                    smtpUser: "cobranca@empresatest.com",
                    smtpPassword: "AppPassword!123",
                    currentPassword: businessPassword,
                    acceptDedicatedAccountNotice: true,
                },
            });
            expect(unknownProvider.statusCode).toBe(400);

            // Valid save encrypts password with AES-256-GCM and omits ciphertext from response
            const saveSmtp = await app.inject({
                method: "PUT",
                url: "/companies/me/smtp",
                remoteAddress: smtpRemoteIp,
                headers: { Authorization: `Bearer ${businessToken}` },
                payload: {
                    provider: "hostinger",
                    smtpUser: "Cobranca@EmpresaTest.COM",
                    smtpPassword: "AppPassword!123",
                    currentPassword: businessPassword,
                    acceptDedicatedAccountNotice: true,
                },
            });
            expect(saveSmtp.statusCode).toBe(200);
            const saveJson = saveSmtp.json();
            expect(saveJson.company.smtpConfigured).toBe(true);
            expect(saveJson.company.smtpProvider).toBe("hostinger");
            expect(saveJson.company.smtpUser).toBe("cobranca@empresatest.com");
            expect("smtpPassEncrypted" in saveJson.company).toBe(false);
            expect("smtpPassIv" in saveJson.company).toBe(false);
            expect("smtpPassTag" in saveJson.company).toBe(false);
            expect(JSON.stringify(saveJson)).not.toContain("AppPassword!123");

            // Database stores ciphertext (never plaintext) decryptable with company AAD
            const [dbComp] = await db
                .select()
                .from(companies)
                .where(eq(companies.id, businessCompanyId))
                .limit(1);
            expect(dbComp.smtpPassEncrypted).toBeTruthy();
            expect(dbComp.smtpPassEncrypted).not.toContain("AppPassword!123");
            expect(
                decryptSecret(
                    {
                        encrypted: dbComp.smtpPassEncrypted!,
                        iv: dbComp.smtpPassIv!,
                        tag: dbComp.smtpPassTag!,
                        keyId: dbComp.smtpKeyId,
                    },
                    `${businessCompanyId}:smtp_pass`,
                ),
            ).toBe("AppPassword!123");

            // GET /companies/me exposes only safe metadata
            const meRes = await app.inject({
                method: "GET",
                url: "/companies/me",
                remoteAddress: smtpRemoteIp,
                headers: { Authorization: `Bearer ${businessToken}` },
            });
            expect(meRes.statusCode).toBe(200);
            const meBiz = meRes.json().companies.find(
                (c: { id: string }) => c.id === businessCompanyId,
            );
            expect(meBiz.smtpConfigured).toBe(true);
            expect(meBiz.smtpProvider).toBe("hostinger");
            expect(meBiz.smtpUser).toBe("cobranca@empresatest.com");
            expect("smtpPassEncrypted" in meBiz).toBe(false);

            // DELETE /companies/me/smtp immediately erases credentials (LGPD Art. 18)
            const deleteRes = await app.inject({
                method: "DELETE",
                url: "/companies/me/smtp",
                remoteAddress: smtpRemoteIp,
                headers: { Authorization: `Bearer ${businessToken}` },
            });
            expect(deleteRes.statusCode).toBe(200);
            expect(deleteRes.json().company.smtpConfigured).toBe(false);
            expect(deleteRes.json().company.smtpProvider).toBeNull();
            expect(deleteRes.json().company.smtpUser).toBeNull();

            const [clearedDbComp] = await db
                .select()
                .from(companies)
                .where(eq(companies.id, businessCompanyId))
                .limit(1);
            expect(clearedDbComp.smtpProvider).toBeNull();
            expect(clearedDbComp.smtpUser).toBeNull();
            expect(clearedDbComp.smtpPassEncrypted).toBeNull();
            expect(clearedDbComp.smtpPassIv).toBeNull();
            expect(clearedDbComp.smtpPassTag).toBeNull();

            // Retention cleanup scrubs residual SMTP secrets on inactive companies
            const [inactiveComp] = await db
                .insert(companies)
                .values({
                    registeredCompanyName: `Inactive SMTP ${suffix} LTDA`,
                    tradeName: `Inactive SMTP ${suffix}`,
                    cnpj: makeValidCnpj(`39${suffix}001`),
                    accountType: "business",
                    active: false,
                    smtpProvider: "gmail",
                    smtpUser: "old@gmail.com",
                    smtpPassEncrypted: "cipher",
                    smtpPassIv: "iv",
                    smtpPassTag: "tag",
                    smtpKeyId: "v1",
                })
                .returning();
            inactiveCompanyId = inactiveComp.id;

            const retentionStats = await runLgpdRetentionCleanup();
            expect(retentionStats.scrubbedInactiveCompanySmtp).toBeGreaterThanOrEqual(1);

            const [scrubbedInactive] = await db
                .select()
                .from(companies)
                .where(eq(companies.id, inactiveCompanyId))
                .limit(1);
            expect(scrubbedInactive.smtpProvider).toBeNull();
            expect(scrubbedInactive.smtpUser).toBeNull();
            expect(scrubbedInactive.smtpPassEncrypted).toBeNull();

            // Unauthenticated invalid-body request fails with 401 before schema validation
            const unauthEmptyRes = await app.inject({
                method: "PUT",
                url: "/companies/me/smtp",
                remoteAddress: "198.51.100.243",
                payload: {},
            });
            expect(unauthEmptyRes.statusCode).toBe(401);
            expect(unauthEmptyRes.body).not.toContain("body/provider");

            // CORS preflight allows PUT and DELETE for tenant SMTP endpoints
            for (const preflightMethod of ["PUT", "DELETE"] as const) {
                const corsRes = await app.inject({
                    method: "OPTIONS",
                    url: "/companies/me/smtp",
                    remoteAddress: "198.51.100.243",
                    headers: {
                        origin: "http://localhost:5174",
                        "access-control-request-method": preflightMethod,
                    },
                });
                expect(corsRes.statusCode).toBe(204);
                expect(corsRes.headers["access-control-allow-origin"]).toBe(
                    "http://localhost:5174",
                );
                expect(
                    String(corsRes.headers["access-control-allow-methods"] ?? ""),
                ).toContain(preflightMethod);
            }
        } finally {
            if (inactiveCompanyId) {
                await db.delete(companies).where(eq(companies.id, inactiveCompanyId));
            }
            if (prevKey !== undefined) process.env.SMTP_ENCRYPTION_KEY = prevKey;
            else delete process.env.SMTP_ENCRYPTION_KEY;
            if (prevKeyId !== undefined) process.env.SMTP_ENCRYPTION_KEY_ID = prevKeyId;
            else delete process.env.SMTP_ENCRYPTION_KEY_ID;
        }
    });

    it("auto-generates cost center and category codes by default and allows manual codes only when admin enables", async () => {
        // Default: manual code blocked (403)
        const blockedCc = await app.inject({
            method: "POST",
            url: "/finance/cost-centers",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { code: "MANUAL-01", name: "Centro Manual Bloqueado" },
        });
        expect(blockedCc.statusCode).toBe(403);
        expect(blockedCc.json().error).toBe("MANUAL_CODE_NOT_ENABLED");

        const blockedCat = await app.inject({
            method: "POST",
            url: "/finance/categories",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                code: "9.99",
                name: "Categoria Manual Bloqueada",
                kind: "operating_expense",
            },
        });
        expect(blockedCat.statusCode).toBe(403);
        expect(blockedCat.json().error).toBe("MANUAL_CODE_NOT_ENABLED");

        // Auto-generated cost center codes: CC-01, CC-02
        const autoCc1 = await app.inject({
            method: "POST",
            url: "/finance/cost-centers",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { name: "Casa" },
        });
        expect(autoCc1.statusCode).toBe(201);
        expect(autoCc1.json().costCenter.code).toBe("CC-01");

        const autoCc2 = await app.inject({
            method: "POST",
            url: "/finance/cost-centers",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { name: "Lazer" },
        });
        expect(autoCc2.statusCode).toBe(201);
        expect(autoCc2.json().costCenter.code).toBe("CC-02");

        // Auto-generated personal operating_expense category (2.01..2.07 exist -> 2.08)
        const autoCat = await app.inject({
            method: "POST",
            url: "/finance/categories",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { name: "Pets", kind: "operating_expense" },
        });
        expect(autoCat.statusCode).toBe(201);
        expect(autoCat.json().category.code).toBe("2.08");

        // Admin enables manual finance codes via PATCH /companies/me/settings
        const enableRes = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { allowManualFinanceCodes: true },
        });
        expect(enableRes.statusCode).toBe(200);
        expect(enableRes.json().company.allowManualFinanceCodes).toBe(true);

        // Now manual code succeeds AND omitting code still auto-generates cleanly
        const manualCc = await app.inject({
            method: "POST",
            url: "/finance/cost-centers",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { code: "ERP-90", name: "Centro Externo" },
        });
        expect(manualCc.statusCode).toBe(201);
        expect(manualCc.json().costCenter.code).toBe("ERP-90");

        const autoCc3AfterManual = await app.inject({
            method: "POST",
            url: "/finance/cost-centers",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: { name: "Trabalho Informal" },
        });
        expect(autoCc3AfterManual.statusCode).toBe(201);
        expect(autoCc3AfterManual.json().costCenter.code).toBe("CC-03");

        const manualCat = await app.inject({
            method: "POST",
            url: "/finance/categories",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                code: "9.99",
                name: "Integração Externa",
                kind: "operating_expense",
            },
        });
        expect(manualCat.statusCode).toBe(201);
        expect(manualCat.json().category.code).toBe("9.99");
    });

    it("validates CPF before DB checks (anti-enumeration) and locks counterpartyName after settlement", async () => {
        // Anti-enumeration: existing email + invalid CPF returns 400 identically to unknown email
        const existingEmailInvalidCpf = await app.inject({
            method: "POST",
            url: "/public/company-requests/request-code",
            remoteAddress: "198.51.100.230",
            payload: {
                accountType: "personal",
                email: personalEmail,
                cpf: "00000000000",
                name: "Probe",
            },
        });
        expect(existingEmailInvalidCpf.statusCode).toBe(400);

        // Create account and personal entry, settle partially, then block counterpartyName edit
        const accRes = await app.inject({
            method: "POST",
            url: "/finance/accounts",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                name: "Carteira Pessoal Teste",
                type: "checking",
                initialBalanceCents: 10000,
                initialBalanceDate: "2026-11-01",
            },
        });
        expect(accRes.statusCode).toBe(201);
        const accId = accRes.json().account.id as string;

        const entryRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            headers: {
                Authorization: `Bearer ${personalToken}`,
                "Idempotency-Key": `pers-lock-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Compra parcelada PF",
                counterpartyName: "Loja Original",
                categoryId: personalCategoryId,
                competenceDate: "2026-11-28",
                issueDate: "2026-11-28",
                dueDate: "2026-12-10",
                originalAmountCents: 40000,
                discountCents: 0,
                interestCents: 0,
                fineCents: 0,
                totalInstallments: 1,
                isIntercompany: false,
            },
        });
        expect(entryRes.statusCode).toBe(201);
        const entryId = entryRes.json().entries[0].id as string;

        const settleRes = await app.inject({
            method: "POST",
            url: `/finance/entries/${entryId}/settle`,
            headers: {
                Authorization: `Bearer ${personalToken}`,
                "Idempotency-Key": `pers-settle-lock-${suffix}`,
            },
            payload: {
                accountId: accId,
                paymentMethod: "pix",
                principalCents: 10000,
            },
        });
        expect(settleRes.statusCode).toBe(201);

        const patchCounterpartyRes = await app.inject({
            method: "PATCH",
            url: `/finance/entries/${entryId}`,
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                counterpartyName: "Loja Adulterada",
            },
        });
        expect(patchCounterpartyRes.statusCode).toBe(409);
        expect(patchCounterpartyRes.json().error).toBe("ENTRY_HAS_SETTLEMENTS");
    });

    it("anonymizes user, personal company, token_version, and registration request on LGPD anonymization", async () => {
        const anonRes = await app.inject({
            method: "POST",
            url: "/account/privacy/anonymize",
            headers: { Authorization: `Bearer ${personalToken}` },
            payload: {
                currentPassword: personalPassword,
                confirmation: "ANONIMIZAR",
            },
        });
        expect(anonRes.statusCode).toBe(200);

        const [anonUser] = await db
            .select()
            .from(users)
            .where(eq(users.id, personalUserId))
            .limit(1);
        expect(anonUser.active).toBe(false);
        expect(anonUser.anonymizedAt).not.toBeNull();
        expect(anonUser.cpf.startsWith("ANON-")).toBe(true);
        expect(anonUser.tokenVersion).toBeGreaterThan(1);

        const [anonCompany] = await db
            .select()
            .from(companies)
            .where(eq(companies.id, personalCompanyId))
            .limit(1);
        expect(anonCompany.active).toBe(false);
        expect(anonCompany.cnpj.startsWith("ANON-")).toBe(true);

        const [anonRequest] = await db
            .select()
            .from(companyRegistrationRequests)
            .where(eq(companyRegistrationRequests.approvedUserId, personalUserId))
            .limit(1);
        expect(anonRequest).toBeDefined();
        expect(anonRequest.cnpj.startsWith("ANON-")).toBe(true);
        expect(anonRequest.adminCpf.startsWith("ANON-")).toBe(true);
        expect(anonRequest.adminEmail.startsWith("anon_")).toBe(true);
        expect(anonRequest.adminName).toBe("Usuário Anonimizado");

        const postAnonLogin = await app.inject({
            method: "POST",
            url: "/public/login",
            payload: {
                username: personalEmail,
                password: personalPassword,
            },
        });
        expect(postAnonLogin.statusCode).toBe(401);
    });
});

describe("In-App Personal Workspace for Existing CNPJ User & Workspace Switching", () => {
    const suffix = `${Date.now().toString().slice(-6)}9`;
    const colabEmail = `colab.${suffix}@example.test`;
    const colabPassword = `Colab!${suffix}Aa`;
    const colabCpf = makeValidCpf(`74${suffix}`);
    const employerCnpj = makeValidCnpj(`35${suffix}001`);
    const employerBranchCnpj = makeValidCnpj(`35${suffix}002`);
    const adminCpf = makeValidCpf(`85${suffix}`);

    let employerCompanyId = "";
    let employerBranchCompanyId = "";
    let colabUserId = "";
    let colabToken = "";
    let colabPersonalCompanyId = "";
    let platformAdminId = "";
    let platformAdminToken = "";

    beforeAll(async () => {
        await app.ready();

        const [colabRole] = await db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.name, "colaborator"))
            .limit(1);
        const [adminRole] = await db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.name, "administrator"))
            .limit(1);

        if (!colabRole || !adminRole) {
            throw new Error("Required roles must exist in test DB");
        }

        const [bizComp] = await db
            .insert(companies)
            .values({
                registeredCompanyName: `Employer ${suffix} LTDA`,
                tradeName: `Employer ${suffix}`,
                cnpj: employerCnpj,
                accountType: "business",
                active: true,
            })
            .returning();
        employerCompanyId = bizComp.id;

        const [branchComp] = await db
            .insert(companies)
            .values({
                registeredCompanyName: `Employer Branch ${suffix} LTDA`,
                tradeName: `Employer Branch ${suffix}`,
                cnpj: employerBranchCnpj,
                accountType: "business",
                motherId: employerCompanyId,
                active: true,
            })
            .returning();
        employerBranchCompanyId = branchComp.id;

        const passwordHash = await hashPassword(colabPassword);
        const [colabUser] = await db
            .insert(users)
            .values({
                id: uuidv7(),
                name: "João",
                surname: "Colaborador",
                username: `joao.colab.${suffix}`,
                email: colabEmail,
                emailVerified: true,
                password: passwordHash,
                roleId: colabRole.id,
                primaryCompanyId: employerCompanyId,
                cpf: colabCpf,
                active: true,
                passwordChangeRequired: false,
                tokenVersion: 1,
            })
            .returning();
        colabUserId = colabUser.id;

        await db.insert(userCompanies).values({
            userId: colabUserId,
            companyId: employerCompanyId,
            isDefault: true,
        });

        colabToken = app.jwt.sign({
            id: colabUserId,
            role: "colaborator",
            cpf: colabCpf,
            tv: 1,
            acessNow: new Date().toISOString(),
        });

        const [platUser] = await db
            .insert(users)
            .values({
                id: uuidv7(),
                name: "Plat",
                surname: "Admin",
                username: `plat.adm.${suffix}`,
                email: `plat.adm.${suffix}@example.test`,
                emailVerified: true,
                password: passwordHash,
                roleId: adminRole.id,
                primaryCompanyId: null,
                cpf: adminCpf,
                active: true,
                passwordChangeRequired: false,
                tokenVersion: 1,
            })
            .returning();
        platformAdminId = platUser.id;

        platformAdminToken = app.jwt.sign({
            id: platformAdminId,
            role: "administrator",
            cpf: adminCpf,
            tv: 1,
            acessNow: new Date().toISOString(),
        });
    });

    afterAll(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const companyIds = [
            colabPersonalCompanyId,
            employerBranchCompanyId,
            employerCompanyId,
        ].filter(Boolean);
        const userIds = [colabUserId, platformAdminId].filter(Boolean);

        if (userIds.length > 0) {
            await db.delete(bundled).where(inArray(bundled.userId, userIds));
        }

        if (companyIds.length > 0) {
            await db.delete(services).where(inArray(services.companyId, companyIds));
            await db.delete(clients).where(inArray(clients.companyId, companyIds));
            await db
                .delete(financialIdempotencyKeys)
                .where(inArray(financialIdempotencyKeys.companyId, companyIds));
            await db
                .delete(financialSettlements)
                .where(inArray(financialSettlements.companyId, companyIds));
            await db
                .delete(financialEntries)
                .where(inArray(financialEntries.companyId, companyIds));
            await db
                .delete(costCenters)
                .where(inArray(costCenters.companyId, companyIds));
            await db
                .delete(financialCategories)
                .where(inArray(financialCategories.companyId, companyIds));
            await db
                .delete(financialAccounts)
                .where(inArray(financialAccounts.companyId, companyIds));
            await db
                .delete(auditLogs)
                .where(inArray(auditLogs.companyId, companyIds));
        }

        if (userIds.length > 0) {
            await db
                .delete(auditLogs)
                .where(inArray(auditLogs.actorId, userIds));
            await db
                .delete(legalAcceptances)
                .where(inArray(legalAcceptances.userId, userIds));
            await db
                .delete(userCompanies)
                .where(inArray(userCompanies.userId, userIds));
            await db.delete(users).where(inArray(users.id, userIds));
        }

        if (companyIds.length > 0) {
            await db.delete(companies).where(inArray(companies.id, companyIds));
        }
    });

    it("blocks platform administrator and creates an isolated Personal (CPF) workspace for an existing CNPJ user", async () => {
        const adminBlockedRes = await app.inject({
            method: "POST",
            url: "/companies/personal",
            headers: { Authorization: `Bearer ${platformAdminToken}` },
            payload: { tradeName: "SaaS Admin Personal" },
        });
        expect(adminBlockedRes.statusCode).toBe(403);

        const createRes = await app.inject({
            method: "POST",
            url: "/companies/personal",
            headers: { Authorization: `Bearer ${colabToken}` },
            payload: { tradeName: "Espaço Colaborador" },
        });
        expect(createRes.statusCode).toBe(201);
        const body = createRes.json();
        expect(body.company.accountType).toBe("personal");
        expect(body.company.tradeName).toBe("Espaço Colaborador");
        expect(body.company.cnpj).toBe(maskCpf(colabCpf));
        colabPersonalCompanyId = body.company.id;

        const duplicateRes = await app.inject({
            method: "POST",
            url: "/companies/personal",
            headers: { Authorization: `Bearer ${colabToken}` },
            payload: { tradeName: "Duplicado" },
        });
        expect(duplicateRes.statusCode).toBe(409);
        expect(duplicateRes.json().message).toContain("Já existe uma conta pessoal");

        const myCompaniesRes = await app.inject({
            method: "GET",
            url: "/companies/me",
            headers: { Authorization: `Bearer ${colabToken}` },
        });
        expect(myCompaniesRes.statusCode).toBe(200);
        const myBody = myCompaniesRes.json();
        expect(myBody.isMother).toBe(false);
        expect(myBody.companies.length).toBe(2);

        const bizEntry = myBody.companies.find(
            (c: { id: string }) => c.id === employerCompanyId,
        );
        const persEntry = myBody.companies.find(
            (c: { id: string }) => c.id === colabPersonalCompanyId,
        );
        expect(bizEntry?.accountType).toBe("business");
        expect(persEntry?.accountType).toBe("personal");
        expect(persEntry?.cnpj).toBe(maskCpf(colabCpf));

        // Security regression: calling GET /companies/me with personal x-company-id MUST NOT leak employer branches to a colaborator
        const meWithPersonalHeader = await app.inject({
            method: "GET",
            url: "/companies/me",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
        });
        expect(meWithPersonalHeader.statusCode).toBe(200);
        const mePersBody = meWithPersonalHeader.json();
        expect(mePersBody.isMother).toBe(false);
        expect(
            mePersBody.companies.some(
                (c: { id: string }) => c.id === employerBranchCompanyId,
            ),
        ).toBe(false);
        expect(mePersBody.companies.length).toBe(2);
    });

    it("elevates permissions only inside user's own personal workspace without escalating in employer CNPJ", async () => {
        // Inside Personal (CPF) workspace: colaborator acts as company_admin for finance & settings
        const catRes = await app.inject({
            method: "GET",
            url: "/finance/categories",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
        });
        expect(catRes.statusCode).toBe(200);
        const categories = catRes.json().categories as Array<{
            id: string;
            code: string;
        }>;
        const expenseCat = categories.find((c) => c.code === "2.01") ?? categories[0];
        expect(expenseCat).toBeDefined();

        const entryRes = await app.inject({
            method: "POST",
            url: "/finance/entries",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
                "Idempotency-Key": `colab-pers-entry-${suffix}`,
            },
            payload: {
                entryType: "payable",
                description: "Compra pessoal do colaborador",
                counterpartyName: "Padaria Bairro",
                categoryId: expenseCat.id,
                competenceDate: "2026-11-28",
                issueDate: "2026-11-28",
                dueDate: "2026-12-05",
                originalAmountCents: 3500,
                discountCents: 0,
                interestCents: 0,
                fineCents: 0,
                totalInstallments: 1,
                isIntercompany: false,
            },
        });
        expect(entryRes.statusCode).toBe(201);

        const settingsRes = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
            payload: { allowManualFinanceCodes: true },
        });
        expect(settingsRes.statusCode).toBe(200);
        expect(settingsRes.json().company.allowManualFinanceCodes).toBe(true);

        // Corporate-only routes remain blocked even inside personal workspace
        const notesBlocked = await app.inject({
            method: "GET",
            url: "/notes?page=1&limit=10",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
        });
        expect(notesBlocked.statusCode).toBe(403);

        const branchesBlocked = await app.inject({
            method: "POST",
            url: "/companies/branches",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
            payload: {
                registeredCompanyName: "Filial Bloqueada",
                tradeName: "Filial Bloqueada",
                cnpj: makeValidCnpj(`91${suffix}002`),
            },
        });
        expect(branchesBlocked.statusCode).toBe(403);

        // Inside Employer CNPJ workspace: colaborator still has zero finance/admin privilege escalation
        const bizFinanceBlocked = await app.inject({
            method: "GET",
            url: "/finance/categories",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": employerCompanyId,
            },
        });
        expect(bizFinanceBlocked.statusCode).toBe(403);

        const bizSettingsBlocked = await app.inject({
            method: "PATCH",
            url: "/companies/me/settings",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": employerCompanyId,
            },
            payload: { allowManualFinanceCodes: true },
        });
        expect(bizSettingsBlocked.statusCode).toBe(403);
    });

    it("returns HTTP 200 with empty lists when a tenant has zero records", async () => {
        const personalHeaders = {
            Authorization: `Bearer ${colabToken}`,
            "x-company-id": colabPersonalCompanyId,
        };
        const [homeServicesRes, homeDashRes, servicesListRes, clientsRes, statusesRes] =
            await Promise.all([
                app.inject({
                    method: "GET",
                    url: "/home/services?page=1&limit=10",
                    headers: personalHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/home/services/index",
                    headers: personalHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/services/list",
                    headers: personalHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/clients?page=1&limit=10",
                    headers: personalHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/manager/services/status",
                    headers: personalHeaders,
                }),
            ]);

        expect(homeServicesRes.statusCode).toBe(200);
        expect(homeServicesRes.json().services.list).toEqual([]);
        expect(homeServicesRes.json().services.pagination.total).toBe(0);
        expect(homeDashRes.statusCode).toBe(200);
        expect(homeDashRes.json().data.highValueServices).toEqual([]);
        expect(servicesListRes.statusCode).toBe(200);
        expect(servicesListRes.json().myServicesList.list).toEqual([]);
        expect(clientsRes.statusCode).toBe(200);
        expect(clientsRes.json().clients).toEqual([]);
        expect(clientsRes.json().pagination.total).toBe(0);
        expect(statusesRes.statusCode).toBe(200);
        expect(Array.isArray(statusesRes.json().status)).toBe(true);

        // Colaborator in employer CNPJ receives 200 empty lists on permitted endpoints and 403 on restricted routes
        const employerHeaders = {
            Authorization: `Bearer ${colabToken}`,
            "x-company-id": employerCompanyId,
        };
        const [empHomeServices, empHomeDash, empClients, empServicesList, empStatuses] =
            await Promise.all([
                app.inject({
                    method: "GET",
                    url: "/home/services?page=1&limit=10",
                    headers: employerHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/home/services/index",
                    headers: employerHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/clients?page=1&limit=10",
                    headers: employerHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/services/list",
                    headers: employerHeaders,
                }),
                app.inject({
                    method: "GET",
                    url: "/manager/services/status",
                    headers: employerHeaders,
                }),
            ]);

        expect(empHomeServices.statusCode).toBe(200);
        expect(empHomeServices.json().services.list).toEqual([]);
        expect(empHomeDash.statusCode).toBe(200);
        expect(empHomeDash.json().data.highValueServices).toEqual([]);
        expect(empClients.statusCode).toBe(200);
        expect(empClients.json().clients).toEqual([]);
        expect(empServicesList.statusCode).toBe(403);
        expect(empStatuses.statusCode).toBe(403);
    });

    it("allows colaborator to create and list services in own personal workspace while still blocking creation in employer CNPJ", async () => {
        const [persClient] = await db
            .insert(clients)
            .values({
                companyId: colabPersonalCompanyId,
                registeredCompanyName: `cliente pessoal ${suffix}`,
                tradeName: `cliente pessoal ${suffix}`,
                active: true,
            })
            .returning();

        const createPersServiceRes = await app.inject({
            method: "POST",
            url: "/services/create",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
            payload: {
                serviceName: `Freela Pessoal ${suffix}`,
                price: "450.00",
                initialDate: "2026-11-28",
                clientId: persClient.id,
                details: "Serviço autônomo no espaço pessoal",
            },
        });
        expect(createPersServiceRes.statusCode).toBe(201);
        const createdServiceId = createPersServiceRes.json().service.id;

        const listPersServicesRes = await app.inject({
            method: "GET",
            url: "/services/list",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
        });
        expect(listPersServicesRes.statusCode).toBe(200);
        expect(
            listPersServicesRes
                .json()
                .myServicesList.list.some((s: { id: string }) => s.id === createdServiceId),
        ).toBe(true);

        const [empClient] = await db
            .insert(clients)
            .values({
                companyId: employerCompanyId,
                registeredCompanyName: `cliente empresa ${suffix}`,
                tradeName: `cliente empresa ${suffix}`,
                active: true,
            })
            .returning();

        const empBlockedServiceRes = await app.inject({
            method: "POST",
            url: "/services/create",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": employerCompanyId,
            },
            payload: {
                serviceName: "Tentativa indevida na empresa",
                price: "100.00",
                initialDate: "2026-11-28",
                clientId: empClient.id,
                details: "Deve ser bloqueado",
            },
        });
        expect(empBlockedServiceRes.statusCode).toBe(403);
    });

    it("allows colaborator to create, edit, and list clients in own personal workspace while blocking creation in employer CNPJ", async () => {
        const createPersClientRes = await app.inject({
            method: "POST",
            url: "/clients",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
            payload: {
                registeredCompanyName: `Cliente Pessoal API ${suffix}`,
                tradeName: `Cliente Pessoal API ${suffix}`,
                cnpj: "19.580.567/0001-02",
                active: true,
            },
        });
        expect(createPersClientRes.statusCode).toBe(201);
        const createdClientId = createPersClientRes.json().client.id;

        const editPersClientRes = await app.inject({
            method: "PATCH",
            url: "/clients",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
            payload: {
                id: createdClientId,
                tradeName: `Cliente Pessoal Editado ${suffix}`,
            },
        });
        expect(editPersClientRes.statusCode).toBe(200);
        expect(editPersClientRes.json().client.tradeName).toBe(
            `Cliente Pessoal Editado ${suffix}`,
        );

        const listPersClientsRes = await app.inject({
            method: "GET",
            url: "/clients?page=1&limit=10",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": colabPersonalCompanyId,
            },
        });
        expect(listPersClientsRes.statusCode).toBe(200);
        expect(
            listPersClientsRes
                .json()
                .clients.some((c: { id: string }) => c.id === createdClientId),
        ).toBe(true);

        const empBlockedClientRes = await app.inject({
            method: "POST",
            url: "/clients",
            headers: {
                Authorization: `Bearer ${colabToken}`,
                "x-company-id": employerCompanyId,
            },
            payload: {
                registeredCompanyName: `Cliente Bloqueado ${suffix}`,
                tradeName: `Cliente Bloqueado ${suffix}`,
                active: true,
            },
        });
        expect(empBlockedClientRes.statusCode).toBe(403);
    });

    it("issues 1h HS256 JWT tokens and rejects expired tokens with 401", async () => {
        const issuedToken = jwtTokenGenerate(app, {
            id: colabUserId,
            role: "colaborator",
            tokenVersion: 1,
        });
        const [headerB64, payloadB64] = issuedToken.split(".");
        const header = JSON.parse(
            Buffer.from(headerB64, "base64url").toString("utf8"),
        ) as { alg?: string };
        const payload = JSON.parse(
            Buffer.from(payloadB64, "base64url").toString("utf8"),
        ) as { iat?: number; exp?: number; sub?: string };

        expect(header.alg).toBe("HS256");
        expect(payload.sub).toBe(colabUserId);
        expect(typeof payload.iat).toBe("number");
        expect(typeof payload.exp).toBe("number");
        expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(
            JWT_EXPIRES_IN_SECONDS,
        );

        const expiredToken = app.jwt.sign(
            {
                id: colabUserId,
                role: "colaborator",
                tv: 1,
                acessNow: new Date().toISOString(),
            },
            {
                sub: colabUserId,
                expiresIn: -10,
                algorithm: "HS256",
            },
        );

        const expiredRes = await app.inject({
            method: "GET",
            url: "/companies/me",
            headers: {
                Authorization: `Bearer ${expiredToken}`,
            },
        });
        expect(expiredRes.statusCode).toBe(401);
        expect(expiredRes.json().message).toBe(
            "Unauthorized: Invalid or expired token",
        );
    });

    it("preserves personal CPF workspace link when updating a business user's company", async () => {
        const [companyAdminRole] = await db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.name, "company_admin"))
            .limit(1);
        expect(companyAdminRole).toBeTruthy();

        const compAdminCpf = makeValidCpf(`95${suffix}`);
        const compAdminPasswordHash = await hashPassword(colabPassword);
        const [tempCompanyAdmin] = await db
            .insert(users)
            .values({
                id: uuidv7(),
                name: "Comp",
                surname: "Admin",
                username: `comp.adm.${suffix}`,
                email: `comp.adm.${suffix}@example.test`,
                emailVerified: true,
                password: compAdminPasswordHash,
                roleId: companyAdminRole.id,
                primaryCompanyId: employerCompanyId,
                cpf: compAdminCpf,
                active: true,
                passwordChangeRequired: false,
                tokenVersion: 1,
            })
            .returning();

        const companyAdminToken = app.jwt.sign({
            id: tempCompanyAdmin.id,
            role: "company_admin",
            cpf: compAdminCpf,
            tv: 1,
            acessNow: new Date().toISOString(),
        });

        try {
            await db.insert(userCompanies).values({
                userId: tempCompanyAdmin.id,
                companyId: employerCompanyId,
                isDefault: true,
            });

            const updateRes = await app.inject({
                method: "PATCH",
                url: `/companies/users/${colabUserId}`,
                remoteAddress: "198.51.100.244",
                headers: {
                    Authorization: `Bearer ${companyAdminToken}`,
                    "x-company-id": employerCompanyId,
                },
                payload: {
                    companyId: employerBranchCompanyId,
                },
            });
            expect(updateRes.statusCode).toBe(200);
            expect(updateRes.json().user.primaryCompanyId).toBe(
                employerBranchCompanyId,
            );

            const meRes = await app.inject({
                method: "GET",
                url: "/companies/me",
                remoteAddress: "198.51.100.244",
                headers: { Authorization: `Bearer ${colabToken}` },
            });
            expect(meRes.statusCode).toBe(200);
            const companyIds = meRes
                .json()
                .companies.map((c: { id: string }) => c.id);
            expect(companyIds).toContain(employerBranchCompanyId);
            expect(companyIds).toContain(colabPersonalCompanyId);
            expect(companyIds).not.toContain(employerCompanyId);

            const linksAfterSwitch = await db
                .select({ companyId: userCompanies.companyId })
                .from(userCompanies)
                .where(eq(userCompanies.userId, colabUserId));
            expect(linksAfterSwitch).toHaveLength(2);
            expect(linksAfterSwitch.map((l) => l.companyId)).toContain(
                colabPersonalCompanyId,
            );

            // Restaura vínculo para matriz para manter estado inicial do teste de anonimização
            const restoreRes = await app.inject({
                method: "PATCH",
                url: `/companies/users/${colabUserId}`,
                remoteAddress: "198.51.100.244",
                headers: {
                    Authorization: `Bearer ${companyAdminToken}`,
                    "x-company-id": employerCompanyId,
                },
                payload: {
                    companyId: employerCompanyId,
                },
            });
            expect(restoreRes.statusCode).toBe(200);

            const linksAfterRestore = await db
                .select({ companyId: userCompanies.companyId })
                .from(userCompanies)
                .where(eq(userCompanies.userId, colabUserId));
            expect(linksAfterRestore).toHaveLength(2);
            expect(linksAfterRestore.map((l) => l.companyId)).toContain(
                colabPersonalCompanyId,
            );
        } finally {
            await new Promise((resolve) => setTimeout(resolve, 50));
            await db
                .delete(auditLogs)
                .where(eq(auditLogs.actorId, tempCompanyAdmin.id));
            await db
                .delete(userCompanies)
                .where(eq(userCompanies.userId, tempCompanyAdmin.id));
            await db.delete(users).where(eq(users.id, tempCompanyAdmin.id));
        }
    });

    it("anonymizes user and personal CPF company without touching the employer CNPJ company", async () => {
        const anonRes = await app.inject({
            method: "POST",
            url: "/account/privacy/anonymize",
            headers: { Authorization: `Bearer ${colabToken}` },
            payload: {
                currentPassword: colabPassword,
                confirmation: "ANONIMIZAR",
            },
        });
        expect(anonRes.statusCode).toBe(200);

        const [anonUser] = await db
            .select()
            .from(users)
            .where(eq(users.id, colabUserId))
            .limit(1);
        expect(anonUser.active).toBe(false);
        expect(anonUser.cpf.startsWith("ANON-")).toBe(true);

        const [anonPersonalComp] = await db
            .select()
            .from(companies)
            .where(eq(companies.id, colabPersonalCompanyId))
            .limit(1);
        expect(anonPersonalComp.active).toBe(false);
        expect(anonPersonalComp.cnpj.startsWith("ANON-")).toBe(true);

        const [untouchedEmployerComp] = await db
            .select()
            .from(companies)
            .where(eq(companies.id, employerCompanyId))
            .limit(1);
        expect(untouchedEmployerComp.active).toBe(true);
        expect(untouchedEmployerComp.cnpj).toBe(employerCnpj);
    });
});
