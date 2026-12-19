import { getErrorMessage } from "@/lib/errors";
import type { FastifyRequest, FastifyReply } from "fastify";
import type {
    CreateMotherCompanyInput,
    CreateBranchCompanyInput,
    CreatePersonalCompanyInput,
    UpdateCompanyInput,
    UpdateMyCompanySettingsInput,
    UpdateCompanySmtpInput,
    SmtpPurposeQueryInput,
    CreateCompanyUserInput,
    UpdateCompanyUserInput,
} from "./companies.schemas";
import {
    usecaseCreateMotherCompany,
    usecaseUpdateMotherCompany,
    usecaseUpdateMyCompanySettings,
    usecaseUpdateCompanySmtp,
    usecaseTestCompanySmtp,
    usecaseRemoveCompanySmtp,
    usecaseCreateBranchCompany,
    usecaseCreatePersonalWorkspace,
    usecaseUpdateBranchCompany,
    usecaseListMothers,
    usecaseListBranches,
    usecaseGetMyCompanies,
    usecaseListCompanyUsers,
    usecaseCreateCompanyUser,
    usecaseUpdateCompanyUser,
    serializeCompanySafe,
} from "./companies.usecase";
import { RoleRepository } from "@/database/tables/roles/roles.repository";
import { UsersRepository } from "@/database/tables/users/users.repository";
import { extractRequestMeta, recordAuditLog } from "@/lib/lgpd/audit";

export async function createMotherCompanyController(
    request: FastifyRequest<{ Body: CreateMotherCompanyInput }>,
    reply: FastifyReply,
) {
    try {
        if (request.user.role !== "administrator") {
            return reply.status(403).send({ message: "Access denied" });
        }

        const { company, adminUser } = await usecaseCreateMotherCompany(
            request.body,
            request.user.id,
        );

        return reply.status(201).send({
            message: "Mother company created successfully",
            company: serializeCompanySafe(company),
            ...(adminUser ? { adminUser } : {}),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "INVALID_CNPJ") {
            return reply.status(400).send({ message: "Invalid CNPJ (14 valid digits required)" });
        }
        if (getErrorMessage(error) === "INVALID_CPF") {
            return reply.status(400).send({ message: "Invalid CPF (11 digits required)" });
        }
        if (getErrorMessage(error) === "COMPANY_CNPJ_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CNPJ already registered" });
        }
        if (getErrorMessage(error) === "CPF_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Admin CPF already registered" });
        }
        if (getErrorMessage(error) === "EMAIL_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Admin email already registered" });
        }
        if (getErrorMessage(error) === "USERNAME_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Admin username already registered" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function updateMotherCompanyController(
    request: FastifyRequest<{
        Params: { id: string };
        Body: UpdateCompanyInput;
    }>,
    reply: FastifyReply,
) {
    try {
        if (request.user.role !== "administrator") {
            return reply.status(403).send({ message: "Access denied" });
        }

        const updated = await usecaseUpdateMotherCompany(
            request.params.id,
            request.body,
        );

        return reply.status(200).send({
            message: "Mother company updated successfully",
            company: serializeCompanySafe(updated),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "MOTHER_COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: "Mother company not found" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function createBranchCompanyController(
    request: FastifyRequest<{ Body: CreateBranchCompanyInput }>,
    reply: FastifyReply,
) {
    try {
        if (!request.tenant?.motherId) {
            return reply.status(400).send({ message: "No active mother company context" });
        }

        if (request.user.role !== "administrator" && request.tenant.accountType === "personal") {
            return reply.status(403).send({
                message: "Contas pessoais (CPF) não suportam criação de filiais.",
            });
        }

        if (request.user.role !== "administrator" && !request.tenant.isMother) {
            return reply.status(403).send({
                message: "Only Mother company admins can create branches",
            });
        }

        const newBranch = await usecaseCreateBranchCompany(
            request.body,
            request.tenant.motherId,
            request.user.id,
        );

        return reply.status(201).send({
            message: "Branch company created successfully",
            company: serializeCompanySafe(newBranch),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "PERSONAL_ACCOUNT_NOT_ALLOWED") {
            return reply.status(403).send({
                message: "Contas pessoais (CPF) não suportam criação de filiais.",
            });
        }
        if (getErrorMessage(error) === "INVALID_CNPJ") {
            return reply.status(400).send({ message: "Invalid CNPJ (14 valid digits required)" });
        }
        if (getErrorMessage(error) === "COMPANY_CNPJ_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CNPJ already registered" });
        }
        if (getErrorMessage(error) === "MOTHER_COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: "Mother company not found" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function updateBranchCompanyController(
    request: FastifyRequest<{
        Params: { id: string };
        Body: UpdateCompanyInput;
    }>,
    reply: FastifyReply,
) {
    try {
        if (request.user.role !== "administrator" && request.tenant?.accountType === "personal") {
            return reply.status(403).send({
                message: "Contas pessoais (CPF) não suportam filiais.",
            });
        }

        if (request.user.role !== "administrator" && !request.tenant?.isMother) {
            return reply.status(403).send({
                message: "Only Mother company admins can update branches",
            });
        }

        const updated = await usecaseUpdateBranchCompany(
            request.params.id,
            request.body,
            request.user.role,
            request.tenant?.motherId,
        );

        return reply.status(200).send({
            message: "Branch company updated successfully",
            company: serializeCompanySafe(updated),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "BRANCH_COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: "Branch company not found" });
        }
        if (getErrorMessage(error) === "COMPANY_ACCESS_DENIED") {
            return reply.status(403).send({ message: "Access denied to this branch" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function listMothersController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        if (request.user.role !== "administrator") {
            return reply.status(403).send({ message: "Access denied" });
        }

        const list = await usecaseListMothers();
        return reply.status(200).send({
            message: "Mothers listed successfully",
            companies: list.map(serializeCompanySafe),
        });
    } catch {
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function listBranchesController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const motherId = request.tenant?.motherId;
        if (!motherId) {
            return reply.status(400).send({ message: "No active mother company context" });
        }

        if (request.user.role !== "administrator" && request.tenant?.accountType === "personal") {
            return reply.status(200).send({
                message: "Branches listed successfully",
                companies: [],
            });
        }

        if (request.user.role !== "administrator" && !request.tenant?.isMother) {
            const activeCompany = request.tenant?.activeCompany;
            return reply.status(200).send({
                message: "Branches listed successfully",
                companies: activeCompany && activeCompany.motherId ? [serializeCompanySafe(activeCompany)] : [],
            });
        }

        const branches = await usecaseListBranches(motherId, true);
        return reply.status(200).send({
            message: "Branches listed successfully",
            companies: branches.map(serializeCompanySafe),
        });
    } catch {
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function getMyCompaniesController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const userId = request.user.id;
        const usersRepo = new UsersRepository();
        const roleRepo = new RoleRepository();
        const user = await usersRepo.findId(userId);
        const baseRole = user?.roleId
            ? (await roleRepo.findById(user.roleId))?.name
            : undefined;

        const { companies, isMother } = await usecaseGetMyCompanies(
            userId,
            baseRole ?? request.user.role,
            user?.primaryCompanyId,
        );

        return reply.status(200).send({
            message: "Companies retrieved successfully",
            activeCompanyId: request.tenant?.activeCompanyId ?? companies[0]?.id,
            isMother: request.tenant ? request.tenant.isMother && isMother : isMother,
            isConsolidated: request.tenant?.isConsolidated ?? false,
            companies: companies.map(serializeCompanySafe),
        });
    } catch {
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function listCompanyUsersController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const motherId = request.tenant?.motherId;
        if (!motherId) {
            return reply.status(400).send({ message: "No active mother company context" });
        }

        if (request.user.role !== "administrator" && request.tenant?.accountType === "personal") {
            return reply.status(403).send({
                message: "Contas pessoais (CPF) não suportam gestão de equipe adicional.",
            });
        }

        const usersList = await usecaseListCompanyUsers({
            motherId,
            isMother: Boolean(request.tenant?.isMother),
            accessibleCompanyIds: request.tenant?.accessibleCompanyIds ?? [],
            isPlatformAdmin: request.user.role === "administrator",
        });
        return reply.status(200).send({
            message: "Company users listed successfully",
            users: usersList,
        });
    } catch {
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function createCompanyUserController(
    request: FastifyRequest<{ Body: CreateCompanyUserInput }>,
    reply: FastifyReply,
) {
    try {
        const motherId = request.tenant?.motherId;
        const activeCompanyId = request.tenant?.activeCompanyId;

        if (!motherId || !activeCompanyId) {
            return reply.status(400).send({ message: "No active company context" });
        }

        if (request.user.role !== "administrator" && request.tenant?.accountType === "personal") {
            return reply.status(403).send({
                message: "Contas pessoais (CPF) não permitem adicionar outros usuários.",
            });
        }

        const created = await usecaseCreateCompanyUser(
            request.body,
            {
                motherId,
                isMother: Boolean(request.tenant?.isMother),
                accessibleCompanyIds: request.tenant?.accessibleCompanyIds ?? [],
                isPlatformAdmin: request.user.role === "administrator",
            },
            activeCompanyId,
        );

        return reply.status(201).send({
            message: "Company user created successfully",
            user: created,
        });
    } catch (error: unknown) {
        if (
            getErrorMessage(error) === "FORBIDDEN_ROLE" ||
            getErrorMessage(error) === "COMPANY_ACCESS_DENIED" ||
            getErrorMessage(error) === "PERSONAL_ACCOUNT_NOT_ALLOWED"
        ) {
            return reply.status(403).send({ message: "Access denied" });
        }
        if (getErrorMessage(error) === "INVALID_CPF") {
            return reply.status(400).send({ message: "Invalid CPF (11 digits required)" });
        }
        if (getErrorMessage(error) === "ROLE_NOT_FOUND" || getErrorMessage(error) === "COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: getErrorMessage(error) });
        }
        if (getErrorMessage(error) === "CPF_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CPF already registered" });
        }
        if (getErrorMessage(error) === "EMAIL_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Email already registered" });
        }
        if (getErrorMessage(error) === "USERNAME_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Username already registered" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function updateCompanyUserController(
    request: FastifyRequest<{
        Params: { id: string };
        Body: UpdateCompanyUserInput;
    }>,
    reply: FastifyReply,
) {
    try {
        const motherId = request.tenant?.motherId;
        if (!motherId) {
            return reply.status(400).send({ message: "No active company context" });
        }

        if (request.user.role !== "administrator" && request.tenant?.accountType === "personal") {
            return reply.status(403).send({
                message: "Contas pessoais (CPF) não suportam gestão de equipe adicional.",
            });
        }

        const updated = await usecaseUpdateCompanyUser(
            request.params.id,
            request.body,
            {
                motherId,
                isMother: Boolean(request.tenant?.isMother),
                accessibleCompanyIds: request.tenant?.accessibleCompanyIds ?? [],
                isPlatformAdmin: request.user.role === "administrator",
            },
        );

        return reply.status(200).send({
            message: "Company user updated successfully",
            user: updated,
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "FORBIDDEN_ROLE" || getErrorMessage(error) === "COMPANY_ACCESS_DENIED") {
            return reply.status(403).send({ message: "Access denied" });
        }
        if (getErrorMessage(error) === "USER_NOT_FOUND" || getErrorMessage(error) === "ROLE_NOT_FOUND") {
            return reply.status(404).send({ message: getErrorMessage(error) });
        }
        if (getErrorMessage(error) === "EMAIL_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Email already registered" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function updateMyCompanySettingsController(
    request: FastifyRequest<{ Body: UpdateMyCompanySettingsInput }>,
    reply: FastifyReply,
) {
    try {
        const companyId = request.tenant?.activeCompanyId;
        if (!companyId) {
            return reply.status(400).send({ message: "No active company context" });
        }

        const updated = await usecaseUpdateMyCompanySettings(companyId, request.body);
        void recordAuditLog({
            companyId: updated.id,
            actorId: request.user.id,
            actorRole: request.user.role,
            action: "company.settings.updated",
            targetTable: "companies",
            targetId: updated.id,
            metadata: { updatedFields: Object.keys(request.body ?? {}) },
            ...extractRequestMeta(request),
        });

        return reply.status(200).send({
            message: "Preferências da conta atualizadas com sucesso",
            company: serializeCompanySafe(updated),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: "Company not found" });
        }
        if (getErrorMessage(error) === "INVALID_EMAIL") {
            return reply.status(400).send({ message: "E-mail de contato inválido." });
        }
        if (getErrorMessage(error) === "INVALID_PHONE") {
            return reply.status(400).send({
                message: "Telefone inválido. Informe entre 8 e 15 dígitos numéricos.",
            });
        }
        if (getErrorMessage(error) === "PERSONAL_PIX_NOT_SUPPORTED") {
            return reply.status(400).send({
                message: "Contas pessoais (CPF) não emitem Notas Fiscais nem configuram PIX empresarial.",
            });
        }
        if (getErrorMessage(error) === "PIX_KEY_TYPE_REQUIRED") {
            return reply.status(400).send({
                message: "Selecione o tipo da chave PIX antes de salvar os dados de pagamento.",
            });
        }
        if (getErrorMessage(error) === "INVALID_PIX_KEY") {
            return reply.status(400).send({
                message: "Chave PIX inválida para o tipo selecionado.",
            });
        }
        if (getErrorMessage(error) === "INVALID_PIX_BANK_NAME") {
            return reply.status(400).send({
                message: "Nome do banco inválido (use apenas letras, números e pontuação simples, sem links).",
            });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function updateCompanySmtpController(
    request: FastifyRequest<{ Body: UpdateCompanySmtpInput }>,
    reply: FastifyReply,
) {
    try {
        const companyId = request.tenant?.activeCompanyId;
        if (!companyId) {
            return reply.status(400).send({ message: "No active company context" });
        }

        const updated = await usecaseUpdateCompanySmtp(
            companyId,
            request.user.id,
            request.body,
        );

        void recordAuditLog({
            companyId: updated.id,
            actorId: request.user.id,
            actorRole: request.user.role,
            action: "company.smtp.configured",
            targetTable: "companies",
            targetId: updated.id,
            metadata: {
                provider: request.body.provider,
                purpose: request.body.purpose ?? "default",
            },
            ...extractRequestMeta(request),
        });

        return reply.status(200).send({
            message: "Credenciais SMTP configuradas e cifradas com sucesso.",
            company: serializeCompanySafe(updated),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "INVALID_CURRENT_PASSWORD") {
            return reply.status(403).send({
                message: "Senha atual do usuário inválida.",
            });
        }
        if (getErrorMessage(error) === "COMPANY_NOT_FOUND" || getErrorMessage(error) === "USER_NOT_FOUND") {
            return reply.status(404).send({ message: "Empresa ou usuário não encontrado." });
        }
        if (getErrorMessage(error) === "PERSONAL_SMTP_NOT_SUPPORTED") {
            return reply.status(400).send({
                message: "Contas pessoais (CPF) não configuram servidor SMTP próprio.",
            });
        }
        if (getErrorMessage(error) === "INVALID_SMTP_CREDENTIALS") {
            return reply.status(400).send({
                message: "Credenciais SMTP contêm caracteres inválidos.",
            });
        }
        if (getErrorMessage(error) === "SMTP_ENCRYPTION_NOT_CONFIGURED") {
            return reply.status(500).send({
                message: "Criptografia de credenciais SMTP não configurada no servidor.",
            });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function testCompanySmtpController(
    request: FastifyRequest<{ Querystring: SmtpPurposeQueryInput }>,
    reply: FastifyReply,
) {
    const purpose = request.query?.purpose ?? "default";
    try {
        const companyId = request.tenant?.activeCompanyId;
        if (!companyId) {
            return reply.status(400).send({ message: "No active company context" });
        }

        const result = await usecaseTestCompanySmtp(companyId, purpose);

        void recordAuditLog({
            companyId,
            actorId: request.user.id,
            actorRole: request.user.role,
            action: "company.smtp.tested",
            targetTable: "companies",
            targetId: companyId,
            metadata: { purpose, provider: result.provider, ok: true },
            ...extractRequestMeta(request),
        });

        return reply.status(200).send({
            message: "Conexão SMTP autenticada com sucesso!",
            purpose: result.purpose,
            provider: result.provider,
            smtpUser: result.smtpUser,
        });
    } catch (error: unknown) {
        const companyId = request.tenant?.activeCompanyId;
        if (companyId) {
            void recordAuditLog({
                companyId,
                actorId: request.user.id,
                actorRole: request.user.role,
                action: "company.smtp.tested",
                targetTable: "companies",
                targetId: companyId,
                metadata: { purpose, ok: false, reason: String(getErrorMessage(error) || "FAILED") },
                ...extractRequestMeta(request),
            });
        }
        if (getErrorMessage(error) === "COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: "Company not found" });
        }
        if (getErrorMessage(error) === "PERSONAL_SMTP_NOT_SUPPORTED") {
            return reply.status(400).send({
                message: "Contas pessoais (CPF) não possuem SMTP próprio.",
            });
        }
        if (getErrorMessage(error) === "COMPANY_SMTP_NOT_CONFIGURED") {
            return reply.status(400).send({
                message: "Nenhuma credencial SMTP configurada para esta unidade.",
            });
        }
        if (getErrorMessage(error) === "SMTP_CONNECTION_FAILED") {
            return reply.status(400).send({
                message: "Falha ao autenticar no provedor SMTP. Verifique o usuário, a Senha de Aplicativo e se o SMTP está liberado no provedor.",
            });
        }
        if (getErrorMessage(error) === "SMTP_ENCRYPTION_NOT_CONFIGURED") {
            return reply.status(500).send({
                message: "Criptografia de credenciais SMTP não configurada no servidor.",
            });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function removeCompanySmtpController(
    request: FastifyRequest<{ Querystring: SmtpPurposeQueryInput }>,
    reply: FastifyReply,
) {
    const purpose = request.query?.purpose ?? "default";
    try {
        const companyId = request.tenant?.activeCompanyId;
        if (!companyId) {
            return reply.status(400).send({ message: "No active company context" });
        }

        const updated = await usecaseRemoveCompanySmtp(companyId, purpose);

        void recordAuditLog({
            companyId: updated.id,
            actorId: request.user.id,
            actorRole: request.user.role,
            action: "company.smtp.removed",
            targetTable: "companies",
            targetId: updated.id,
            metadata: { purpose, revokedByUser: true },
            ...extractRequestMeta(request),
        });

        return reply.status(200).send({
            message: "Credenciais SMTP removidas permanentemente.",
            company: serializeCompanySafe(updated),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "COMPANY_NOT_FOUND") {
            return reply.status(404).send({ message: "Company not found" });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}

export async function createPersonalCompanyController(
    request: FastifyRequest<{ Body: CreatePersonalCompanyInput }>,
    reply: FastifyReply,
) {
    try {
        if (request.user.role === "administrator") {
            return reply.status(403).send({
                message: "Administradores da plataforma SaaS devem criar uma conta pessoal separada.",
            });
        }

        const created = await usecaseCreatePersonalWorkspace(
            request.user.id,
            request.body ?? {},
        );
        void recordAuditLog({
            companyId: created.id,
            actorId: request.user.id,
            actorRole: request.user.role,
            action: "company.personal.created",
            targetTable: "companies",
            targetId: created.id,
            statusCode: 201,
            ...extractRequestMeta(request),
        });
        return reply.status(201).send({
            message: "Conta pessoal (CPF) criada com sucesso!",
            company: serializeCompanySafe(created),
        });
    } catch (error: unknown) {
        if (getErrorMessage(error) === "INVALID_CPF") {
            return reply.status(400).send({ message: "CPF do usuário inválido para criar conta pessoal." });
        }
        if (getErrorMessage(error) === "USER_NOT_FOUND") {
            return reply.status(404).send({ message: "Usuário não encontrado ou inativo." });
        }
        if (getErrorMessage(error) === "PERSONAL_ACCOUNT_ALREADY_EXISTS") {
            return reply.status(409).send({
                message: "Já existe uma conta pessoal (CPF) cadastrada para este CPF.",
            });
        }
        return reply.status(500).send({ message: "Internal server error" });
    }
}
