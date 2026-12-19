import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
    ARCHIVE_ROOT,
    buildSafeNfArchivePath,
    resolveSafeArchivePath,
} from "@/lib/archivePath";
import { sharedRedact } from "@/config/logger";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import { DEFAULT_NF_TYPES } from "@/lib/defaultNfTypes";
import { sanitizeLegalControllerDocument } from "@/lib/lgpd/legal.constants";
import {
    buildNfEmailContent,
    escapeHtml,
    sanitizeHeaderValue,
} from "@/lib/nodemailer/nodemailer";
import {
    createCompanySmtpTransport,
    SMTP_PROVIDER_IDS,
} from "@/lib/nodemailer/smtpProviders";
import { hasTenantAccess, isValidUuid } from "@/lib/tenant";
import {
    assertValidPdfBuffer,
    NfPdfInconsistencyError,
    validateNfPdfText,
} from "@/router/private/NF/create/createNf.pdf";
import {
    nfAccessKeySchema,
    nfCreateBaseSchema,
    sendEmailNfSchema,
} from "@/router/private/NF/nf.schemas";
import { createClientSchema } from "@/router/private/client/client.schemas";
import { createCompanyUserBodySchema } from "@/router/private/companies/companies.schemas";
import { serviceCreateBaseSchema } from "@/router/private/service/myServicesList.schemas";
import { createTypeSchema } from "@/router/private/type/type.schemas";
import { loginSchema } from "@/router/public/login/login.schemas";
import { cpfClean, cpfValidateNormal } from "@/utils/checkCpf";

const VALID_COMPANY_UUID = "0194851b-55c1-7000-8000-000000000001";
const OTHER_COMPANY_UUID = "0194851b-55c1-7000-8000-000000000002";

describe("Tenant Isolation & UUID Helpers", () => {
    it("validates UUIDs strictly", () => {
        expect(isValidUuid(VALID_COMPANY_UUID)).toBe(true);
        expect(isValidUuid("not-a-uuid")).toBe(false);
        expect(isValidUuid("")).toBe(false);
        expect(isValidUuid(null)).toBe(false);
    });

    it("fails closed on empty/undefined accessibleCompanyIds or null companyId", () => {
        expect(hasTenantAccess(VALID_COMPANY_UUID, undefined)).toBe(false);
        expect(hasTenantAccess(VALID_COMPANY_UUID, [])).toBe(false);
        expect(hasTenantAccess(null, [VALID_COMPANY_UUID])).toBe(false);
        expect(hasTenantAccess(OTHER_COMPANY_UUID, [VALID_COMPANY_UUID])).toBe(false);
        expect(hasTenantAccess(VALID_COMPANY_UUID, [VALID_COMPANY_UUID])).toBe(true);
    });
});

describe("Archive Path Traversal Protection", () => {
    it("rejects traversal and paths outside archives/", () => {
        expect(() => resolveSafeArchivePath("")).toThrow();
        expect(() => resolveSafeArchivePath("../.env")).toThrow();
        expect(() => resolveSafeArchivePath("archives/../../etc/passwd")).toThrow();
        expect(() => resolveSafeArchivePath("/etc/passwd")).toThrow();

        const valid = resolveSafeArchivePath("archives/test/note.pdf");
        expect(valid.startsWith(`${ARCHIVE_ROOT}${path.sep}`)).toBe(true);
    });

    it("builds tenant-scoped NF paths safely even for malicious typeName", () => {
        expect(() =>
            buildSafeNfArchivePath("invalid-company", "Serviço", "1234"),
        ).toThrow();

        const built = buildSafeNfArchivePath(
            VALID_COMPANY_UUID,
            "../../etc",
            "12345678901234567890123456789012345678901234",
        );
        expect(built.absolutePath.startsWith(`${ARCHIVE_ROOT}${path.sep}`)).toBe(true);
        expect(built.relativePath).toContain(VALID_COMPANY_UUID);
        expect(built.relativePath).not.toContain("..");
    });
});

describe("Email HTML & Header Injection Protection", () => {
    it("escapes HTML tags and quotes", () => {
        const escaped = escapeHtml(`<script>alert("xss")</script> & 'test'`);
        expect(escaped).toBe(
            "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;",
        );
    });

    it("strips CR/LF/NUL from email headers", () => {
        const clean = sanitizeHeaderValue('Empresa\r\nBcc: evil@attacker.com"Test', true);
        expect(clean).not.toContain("\r");
        expect(clean).not.toContain("\n");
        expect(clean).not.toContain('"');
    });
});

describe("PDF Magic-Byte & Size Validation", () => {
    it("rejects empty, oversized, or non-PDF buffers", () => {
        expect(() => assertValidPdfBuffer(Buffer.alloc(0))).toThrow("EMPTY_FILE");
        expect(() => assertValidPdfBuffer(Buffer.from("<html>fake</html>"))).toThrow(
            "INVALID_FILE_TYPE",
        );
        expect(() =>
            assertValidPdfBuffer(Buffer.alloc(10 * 1024 * 1024 + 1, 0x25)),
        ).toThrow("PDF_FILE_TOO_LARGE");
        expect(() =>
            assertValidPdfBuffer(Buffer.from("%PDF-1.7\n%valid")),
        ).not.toThrow();
    });

    it("validates National NFS-e (50-char key), NF-e DANFE (44-digit spaced key), CT-e DACTE, and rejects tampered PDFs", () => {
        const nfseText = [
            "DANFSe v2.0 - Documento Auxiliar da NFS-e",
            "CHAVE DE ACESSO DA NFS-e 1502400226703647900019700000000000172612700006HWO0",
            "NÚMERO DA NFS-e 17",
            "DATA E HORA DA EMISSÃO DA NFS-e 10/12/2026 14:30:00",
            "VALOR TOTAL DA NFS-e VALOR DA OPERAÇÃO / SERVIÇO R$ 2.200,00",
        ].join(" ");

        expect(() =>
            validateNfPdfText(nfseText, {
                numberNf: "17",
                acessKey: "1502400226703647900019700000000000172612700006HWO0",
                emissionDate: "2026-12-10",
                totalValue: 2200,
            }),
        ).not.toThrow();

        expect(() =>
            validateNfPdfText(nfseText, {
                numberNf: "17",
                acessKey: "1502400226703647900019700000000000172612700006HWO0",
                emissionDate: "2026-12-10",
                totalValue: 9999,
            }),
        ).toThrow(NfPdfInconsistencyError);

        const danfeKeySpaced = "3526 1212 3456 7800 0195 5500 1000 0012 3410 0001 2345";
        const danfeKeyCompact = danfeKeySpaced.replace(/\s+/g, "");
        const danfeText = [
            "DANFE Documento Auxiliar da Nota Fiscal Eletrônica",
            "Nº 000.001.234 SÉRIE 001",
            `CHAVE DE ACESSO ${danfeKeySpaced}`,
            "DATA DA EMISSÃO 15/12/2026",
            "VALOR TOTAL DA NOTA 1.450,75",
        ].join(" ");

        expect(() =>
            validateNfPdfText(danfeText, {
                numberNf: "1234",
                acessKey: danfeKeyCompact,
                emissionDate: "2026-12-15",
                totalValue: 1450.75,
            }),
        ).not.toThrow();

        expect(() =>
            validateNfPdfText(danfeText, {
                numberNf: "1234",
                acessKey: danfeKeyCompact,
                emissionDate: "2026-12-15",
                totalValue: 1450.76,
            }),
        ).toThrow(NfPdfInconsistencyError);

        const cteKey = "41261298765432000110570010000005551000005551";
        const cteText = [
            "DACTE Documento Auxiliar do Conhecimento de Transporte Eletrônico",
            "NÚMERO 555",
            `CHAVE DE ACESSO ${cteKey}`,
            "DATA E HORA DE EMISSÃO 18/12/2026 09:15:00",
            "VALOR TOTAL DO SERVIÇO R$ 380,00",
        ].join(" ");

        expect(() =>
            validateNfPdfText(cteText, {
                numberNf: "555",
                acessKey: cteKey,
                emissionDate: "2026-12-18",
                totalValue: 380,
            }),
        ).not.toThrow();

        expect(() =>
            validateNfPdfText(cteText, {
                numberNf: "555",
                acessKey: "41261298765432000110570010000005551000009999",
                emissionDate: "2026-12-18",
                totalValue: 380,
            }),
        ).toThrow(NfPdfInconsistencyError);

        expect(() =>
            validateNfPdfText("Documento aleatório sem nenhum dado fiscal válido", {
                numberNf: "1",
                acessKey: cteKey,
                emissionDate: "2026-12-18",
                totalValue: 100,
            }),
        ).toThrow(NfPdfInconsistencyError);
    });
});

describe("CPF Cleaning & Validation", () => {
    it("strips non-digits and validates check digits", async () => {
        expect(cpfClean("123.456.789-00abc_")).toBe("12345678900");
        expect(await cpfValidateNormal("111.111.111-11")).toBe(false);
        expect(await cpfValidateNormal("12345678900")).toBe(false);
        expect(await cpfValidateNormal("529.982.247-25")).toBe(true);
    });
});

describe("Critical Input Schemas", () => {
    it("rejects path separators and dots in type names", () => {
        expect(createTypeSchema.safeParse({ name: ".." }).success).toBe(false);
        expect(createTypeSchema.safeParse({ name: "../evil" }).success).toBe(false);
        expect(createTypeSchema.safeParse({ name: "Serviço Prestado" }).success).toBe(true);
    });

    it("validates every default NF type name against schema, uniqueness, and archive paths", () => {
        expect(DEFAULT_NF_TYPES.length).toBe(45);
        const normalized = new Set<string>();
        for (const name of DEFAULT_NF_TYPES) {
            expect(createTypeSchema.safeParse({ name }).success).toBe(true);
            const key = name.trim().toLowerCase();
            expect(normalized.has(key)).toBe(false);
            normalized.add(key);

            const archivePath = buildSafeNfArchivePath(
                VALID_COMPANY_UUID,
                name,
                "12345678901234567890123456789012345678901234",
            );
            expect(archivePath.absolutePath.startsWith(`${ARCHIVE_ROOT}${path.sep}`)).toBe(true);
        }
    });

    it("strips disallowed mass-assignment fields from NF and Service create schemas", () => {
        const nfParsed = nfCreateBaseSchema.parse({
            typeId: VALID_COMPANY_UUID,
            numberNf: "1001",
            acessKey: "12345678901234567890123456789012345678901234",
            thirdPartyClientId: VALID_COMPANY_UUID,
            emissionDate: "2026-11-25",
            totalValue: 100,
            servicesId: VALID_COMPANY_UUID,
            cancelDate: "2026-11-25",
            pathFile: "/etc/passwd",
            active: false,
        });
        expect("cancelDate" in nfParsed).toBe(false);
        expect("pathFile" in nfParsed).toBe(false);
        expect("active" in nfParsed).toBe(false);

        const serviceParsed = serviceCreateBaseSchema.parse({
            id: VALID_COMPANY_UUID,
            serviceName: "Consultoria",
            price: "150.00",
            initialDate: "2026-11-25",
            clientId: VALID_COMPANY_UUID,
            details: "Detalhes",
        });
        expect("id" in serviceParsed).toBe(false);
    });

    it("accepts 44/50-char alphanumeric DANFSe v2.0 access keys and rejects truncated or symbol inputs", () => {
        // Real 50-char DANFSe v2.0 key format (digits + trailing alphanumeric code)
        expect(
            nfAccessKeySchema.safeParse(
                "1502400226703647900019700000000000172612700006HWO0",
            ).success,
        ).toBe(true);
        // 44-char alphanumeric NF-e key format (Reforma Tributária / NT)
        expect(
            nfAccessKeySchema.safeParse(
                "35261212345678000195550010000000151A2B3C4D5E",
            ).success,
        ).toBe(true);
        // Rejects truncated 46-char key, spaces, and path-traversal chars
        expect(
            nfAccessKeySchema.safeParse(
                "1502400226703647900019700000000000172612700006",
            ).success,
        ).toBe(false);
        expect(
            nfAccessKeySchema.safeParse(
                "../400226703647900019700000000000172612700006HWO0",
            ).success,
        ).toBe(false);
    });

    it("enforces password length bounds consistently", () => {
        const longPassword = "A".repeat(100);
        expect(
            loginSchema.safeParse({ username: "user", password: longPassword }).success,
        ).toBe(true);
        expect(
            createCompanyUserBodySchema.safeParse({
                name: "Ana",
                surname: "Silva",
                email: "ana@empresa.com",
                cpf: "52998224725",
                password: "short",
                roleName: "finance",
            }).success,
        ).toBe(false);
    });
});

describe("Legal Controller Document Sanitization", () => {
    it("masks 11-digit personal CPFs while keeping CNPJs and descriptive labels intact", () => {
        expect(sanitizeLegalControllerDocument("529.982.247-25")).toBe(
            "***.982.247-**",
        );
        expect(sanitizeLegalControllerDocument("52998224725")).toBe(
            "***.982.247-**",
        );
        expect(sanitizeLegalControllerDocument("12.345.678/0001-99")).toBe(
            "12.345.678/0001-99",
        );
        expect(
            sanitizeLegalControllerDocument(
                "Pessoa Física (sob solicitação ao DPO)",
            ),
        ).toBe("Pessoa Física (sob solicitação ao DPO)");
        expect(sanitizeLegalControllerDocument(null)).toBeNull();
        expect(sanitizeLegalControllerDocument(undefined)).toBeNull();
        expect(sanitizeLegalControllerDocument("")).toBeNull();
        expect(sanitizeLegalControllerDocument("   ")).toBeNull();
    });
});

describe("Client Schema & Personal Workspace Effective Role", () => {
    it("accepts empty optional cpf and validates 11-digit cpfs", () => {
        const emptyCpfParsed = createClientSchema.safeParse({
            registeredCompanyName: "Quatro Rodas Ltda",
            tradeName: "Quatro Rodas",
            cpf: "",
            cnpj: "19.580.567/0001-02",
        });
        expect(emptyCpfParsed.success).toBe(true);
        if (emptyCpfParsed.success) {
            expect(emptyCpfParsed.data.cpf).toBeUndefined();
        }

        const validCpfParsed = createClientSchema.safeParse({
            registeredCompanyName: "Cliente PF",
            tradeName: "Cliente PF",
            cpf: "529.982.247-25",
        });
        expect(validCpfParsed.success).toBe(true);
        if (validCpfParsed.success) {
            expect(validCpfParsed.data.cpf).toBe("52998224725");
        }

        const invalidCpfParsed = createClientSchema.safeParse({
            registeredCompanyName: "Cliente Invalido",
            tradeName: "Cliente Invalido",
            cpf: "12345",
        });
        expect(invalidCpfParsed.success).toBe(false);
    });
});

describe("Anti-Phishing NF Email Schema & Template Builder", () => {
    it("strips user-injected details/clientName/value fields from sendEmailNfSchema", () => {
        const parsed = sendEmailNfSchema.parse({
            nfId: VALID_COMPANY_UUID,
            destinationEmail: "cliente@empresa.com",
            details: "Pague urgente neste link https://phishing.test",
            value: "0.01",
            clientName: "Texto Falso",
        });

        expect(parsed).toEqual({
            nfId: VALID_COMPANY_UUID,
            destinationEmail: "cliente@empresa.com",
        });
        expect("details" in parsed).toBe(false);
        expect("value" in parsed).toBe(false);
        expect("clientName" in parsed).toBe(false);
    });

    it("formats BRL value, BR date, CNPJ, replyTo, footer contacts, and PIX anti-fraud warning", () => {
        const built = buildNfEmailContent({
            numberNf: "15",
            value: "2200.00",
            emissionDate: "2026-12-05",
            acessKey: "35261212345678000195550010000000151000000150",
            clientName: "Cliente <Script> LTDA",
            destinationEmail: "financeiro@cliente.com",
            attachmentPath: "archives/example.pdf",
            companySender: {
                registeredCompanyName: "Francisco & Carvalho Serviços LTDA",
                tradeName: 'Francisco "Carvalho"',
                cnpj: "19580567000102",
                phone: "(11) 99999-1234",
                email: "contato@emissora.com\r\nBcc: attacker@evil.com",
            },
            pixInfo: {
                receiver: "Francisco & Carvalho Serviços LTDA",
                cnpj: "19580567000102",
                keyType: "cnpj",
                key: "19580567000102",
                bankName: "Banco Inter",
            },
        });

        expect(built.replyTo).toBe("contato@emissora.com Bcc: attacker@evil.com");
        expect(built.replyTo).not.toContain("\r");
        expect(built.replyTo).not.toContain("\n");
        expect(built.subject).toBe(
            'Nota Fiscal Eletrônica Nº 15 – Francisco "Carvalho"',
        );
        expect(built.html).toContain("Cliente &lt;Script&gt; LTDA");
        expect(built.html).toContain("R$\u00a02.200,00");
        expect(built.html).toContain("05/12/2026");
        expect(built.html).toContain("19.580.567/0001-02");
        expect(built.html).toContain("Telefone: (11) 99999-1234");
        expect(built.html).toContain("E-mail: contato@emissora.com");
        expect(built.html).toContain("Dados para Pagamento (PIX):");
        expect(built.html).toContain("Chave PIX (CNPJ):");
        expect(built.html).toContain("Banco Inter");
        expect(built.html).toContain("Aviso de segurança:");
        expect(built.text).toContain("Dados para Pagamento (PIX):");
        expect(built.text).toContain("05/12/2026");

        const withoutPix = buildNfEmailContent({
            numberNf: "16",
            value: "500.5",
            emissionDate: "2026-12-06",
            acessKey: "35261212345678000195550010000000161000000160",
            clientName: "Cliente B",
            destinationEmail: "b@cliente.com",
            attachmentPath: "archives/example2.pdf",
            companySender: {
                registeredCompanyName: "Empresa B LTDA",
                tradeName: "Empresa B",
                cnpj: "19580567000102",
            },
        });

        expect(withoutPix.replyTo).toBeUndefined();
        expect(withoutPix.html).not.toContain("Dados para Pagamento (PIX):");
        expect(withoutPix.text).not.toContain("Dados para Pagamento (PIX):");

        const withCustomSmtp = buildNfEmailContent({
            numberNf: "17",
            value: "1500.00",
            emissionDate: "2026-12-08",
            acessKey: "35261212345678000195550010000000171000000170",
            clientName: "Cliente C",
            destinationEmail: "c@cliente.com",
            attachmentPath: "archives/example3.pdf",
            companySender: {
                registeredCompanyName: "Empresa C LTDA",
                tradeName: "Empresa C",
                cnpj: "19580567000102",
                email: "financeiro@empresac.com.br",
            },
            customSmtp: {
                provider: "hostinger",
                user: "cobranca@empresac.com.br",
                pass: "app-secret-not-in-email",
            },
        });

        expect(withCustomSmtp.from).toBe(
            '"Empresa C" <cobranca@empresac.com.br>',
        );
        expect(withCustomSmtp.html).toContain(
            "cobranca@empresac.com.br",
        );
        expect(withCustomSmtp.html).toContain("via PFM");
        expect(withCustomSmtp.html).not.toContain("app-secret-not-in-email");
        expect(withCustomSmtp.text).not.toContain("app-secret-not-in-email");
    });
});

describe("Tenant Secret Encryption (AES-256-GCM) & Logger Redact", () => {
    it("encrypts and decrypts secrets with unique IV, tenant AAD binding, and fail-closed key validation", () => {
        const prevKey = process.env.SMTP_ENCRYPTION_KEY;
        const prevKeyId = process.env.SMTP_ENCRYPTION_KEY_ID;
        try {
            process.env.SMTP_ENCRYPTION_KEY =
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
            process.env.SMTP_ENCRYPTION_KEY_ID = "v1";

            const a = encryptSecret("MinhaSenhaSmtp!2026", `${VALID_COMPANY_UUID}:smtp_pass`);
            const b = encryptSecret("MinhaSenhaSmtp!2026", `${VALID_COMPANY_UUID}:smtp_pass`);

            expect(a.encrypted).not.toBe("MinhaSenhaSmtp!2026");
            expect(a.iv).not.toBe(b.iv);
            expect(a.encrypted).not.toBe(b.encrypted);
            expect(a.keyId).toBe("v1");

            expect(decryptSecret(a, `${VALID_COMPANY_UUID}:smtp_pass`)).toBe(
                "MinhaSenhaSmtp!2026",
            );
            // Cross-tenant AAD mismatch fails authentication tag verification
            expect(() =>
                decryptSecret(a, `${OTHER_COMPANY_UUID}:smtp_pass`),
            ).toThrow();

            // Fail-closed when key is missing
            delete process.env.SMTP_ENCRYPTION_KEY;
            expect(() =>
                encryptSecret("MinhaSenhaSmtp!2026", `${VALID_COMPANY_UUID}:smtp_pass`),
            ).toThrow("SMTP_ENCRYPTION_NOT_CONFIGURED");
        } finally {
            if (prevKey !== undefined) process.env.SMTP_ENCRYPTION_KEY = prevKey;
            else delete process.env.SMTP_ENCRYPTION_KEY;
            if (prevKeyId !== undefined) process.env.SMTP_ENCRYPTION_KEY_ID = prevKeyId;
            else delete process.env.SMTP_ENCRYPTION_KEY_ID;
        }
    });

    it("includes tenant SMTP credential fields in Pino redaction list", () => {
        expect(sharedRedact).toContain("body.smtpPassword");
        expect(sharedRedact).toContain("smtpPassEncrypted");
        expect(sharedRedact).toContain("smtpPassIv");
        expect(sharedRedact).toContain("smtpPassTag");
        expect(sharedRedact).toContain("smtpUser");
    });

    it("enforces TLSv1.2+, rejectUnauthorized, and timeouts for every catalog SMTP provider", () => {
        expect(SMTP_PROVIDER_IDS.length).toBe(8);
        for (const providerId of SMTP_PROVIDER_IDS) {
            const transport = createCompanySmtpTransport(
                providerId,
                "cobranca@empresa.com.br",
                "app-password",
            );
            const options = (transport as unknown as {
                options: {
                    tls?: { minVersion?: string; rejectUnauthorized?: boolean };
                    connectionTimeout?: number;
                    greetingTimeout?: number;
                    socketTimeout?: number;
                };
            }).options;

            expect(options.tls?.minVersion).toBe("TLSv1.2");
            expect(options.tls?.rejectUnauthorized).toBe(true);
            expect(options.connectionTimeout).toBeGreaterThan(0);
            expect(options.greetingTimeout).toBeGreaterThan(0);
            expect(options.socketTimeout).toBeGreaterThan(0);
            transport.close();
        }
    });
});
