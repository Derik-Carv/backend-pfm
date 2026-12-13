import nodemailer from "nodemailer";
import path from "node:path";
import {
    ARCHIVE_ROOT,
    resolveSafeArchivePath,
    verifyRealArchivePath,
} from "@/lib/archivePath";
import {
    createCompanySmtpTransport,
    type SmtpProviderId,
} from "@/lib/nodemailer/smtpProviders";

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function sanitizeHeaderValue(value: string, stripQuotes = false): string {
    const cleaned = value.replace(/[\r\n\0]+/g, " ").trim();
    return stripQuotes ? cleaned.replace(/"/g, "") : cleaned;
}

export type NfPixKeyType = "cnpj" | "email" | "phone" | "evp";

export type NfInfo = {
    numberNf: string;
    value: string;
    emissionDate: string;
    acessKey: string;
    clientName: string;
    destinationEmail: string;
    attachmentPath: string;
    companySender?: {
        registeredCompanyName: string;
        tradeName: string;
        cnpj: string;
        phone?: string | null;
        email?: string | null;
    };
    pixInfo?: {
        receiver: string;
        cnpj: string;
        keyType: NfPixKeyType;
        key: string;
        bankName?: string | null;
    };
    customSmtp?: {
        provider: SmtpProviderId;
        user: string;
        pass: string;
    };
};

export function formatCurrencyBrl(rawValue: string | number): string {
    const num = Number(String(rawValue ?? "").replace(",", "."));
    if (!Number.isFinite(num)) {
        return `R$ ${String(rawValue ?? "")}`;
    }
    return new Intl.NumberFormat("pt-BR", {
        style: "currency",
        currency: "BRL",
    }).format(num);
}

export function formatDateBr(rawDate: string): string {
    const trimmed = String(rawDate ?? "").trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (!match) return trimmed;
    return `${match[3]}/${match[2]}/${match[1]}`;
}

export function formatCnpjBr(rawCnpj: string): string {
    const digits = String(rawCnpj ?? "").replace(/\D/g, "");
    if (digits.length !== 14) return rawCnpj;
    return digits.replace(
        /^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/,
        "$1.$2.$3/$4-$5",
    );
}

export function pixKeyTypeLabel(keyType: NfPixKeyType): string {
    switch (keyType) {
        case "cnpj":
            return "CNPJ";
        case "email":
            return "E-mail";
        case "phone":
            return "Telefone";
        case "evp":
            return "Chave Aleatória (EVP)";
    }
}

export function formatPixKeyDisplay(
    keyType: NfPixKeyType,
    rawKey: string,
): string {
    if (keyType === "cnpj") {
        return formatCnpjBr(rawKey);
    }
    if (keyType === "phone") {
        const digits = String(rawKey ?? "").replace(/\D/g, "");
        if (digits.length === 13 && digits.startsWith("55")) {
            const local = digits.slice(2);
            return local.replace(/^(\d{2})(\d{5})(\d{4})$/, "($1) $2-$3");
        }
        if (digits.length === 12 && digits.startsWith("55")) {
            const local = digits.slice(2);
            return local.replace(/^(\d{2})(\d{4})(\d{4})$/, "($1) $2-$3");
        }
        if (digits.length === 11) {
            return digits.replace(/^(\d{2})(\d{5})(\d{4})$/, "($1) $2-$3");
        }
        if (digits.length === 10) {
            return digits.replace(/^(\d{2})(\d{4})(\d{4})$/, "($1) $2-$3");
        }
    }
    return rawKey;
}

const hostSmtp = process.env.SMTP_HOST;
const portSmtp = process.env.SMTP_PORT;
const authUserSmtp = {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
};
const name = process.env.NAME;

export const transport = nodemailer.createTransport({
    host: hostSmtp,
    port: portSmtp ? Number(portSmtp) : undefined,
    secure: portSmtp === "465",
    requireTLS: portSmtp !== "465",
    auth: authUserSmtp,
});

function ensureSmtpConfigured() {
    if (!hostSmtp || !portSmtp || !authUserSmtp.user || !authUserSmtp.pass) {
        throw new Error("SMTP_NOT_CONFIGURED");
    }
}

export async function sendVerificationCodeEmail(params: {
    to: string;
    code: string;
    purpose: "register" | "company_register" | "password_reset";
    recipientName?: string;
}) {
    ensureSmtpConfigured();

    const subject =
        params.purpose === "company_register"
            ? "Código de verificação — Solicitação de cadastro de empresa"
            : params.purpose === "register"
              ? "Código de verificação de cadastro — PFM"
              : "Código de recuperação de senha — PFM";

    const greeting = params.recipientName
        ? `Olá, <strong>${escapeHtml(params.recipientName)}</strong>,`
        : "Olá,";

    const actionLabel =
        params.purpose === "company_register"
            ? "confirmar a solicitação de cadastro da sua empresa"
            : params.purpose === "register"
              ? "concluir o seu cadastro no sistema"
              : "redefinir a sua senha de acesso";

    const safeFromName = sanitizeHeaderValue(name || "PFM", true);
    const safeTo = sanitizeHeaderValue(params.to);
    const safeCode = escapeHtml(params.code);

    try {
        // Nunca enviar BCC para códigos OTP / recuperação de senha
        return await transport.sendMail({
            from: `"${safeFromName}" <${authUserSmtp.user}>`,
            to: safeTo,
            subject,
            text: `Seu código de verificação para ${actionLabel} é: ${params.code}. Ele expira em 15 minutos. Se você não solicitou, ignore este e-mail.`,
            html: `
                <body style="margin: 0; padding: 24px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; line-height: 1.6; color: #1a202c; background-color: #f7fafc;">
                    <div style="max-width: 520px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 28px;">
                        <p style="margin: 0 0 12px 0;">${greeting}</p>
                        <p style="margin: 0 0 20px 0;">
                            Use o código de verificação abaixo para ${actionLabel}:
                        </p>
                        <div style="margin: 0 0 22px 0; padding: 16px; text-align: center; background-color: #f0fdf4; border: 1px solid #86efac; border-radius: 8px;">
                            <span style="font-family: monospace, Courier New; font-size: 30px; font-weight: bold; letter-spacing: 8px; color: #065f46;">
                                ${safeCode}
                            </span>
                        </div>
                        <p style="margin: 0 0 14px 0; font-size: 13px; color: #4a5568;">
                            Este código é válido por <strong>15 minutos</strong> e deve ser utilizado apenas por você.
                        </p>
                        <p style="margin: 0; font-size: 13px; color: #718096;">
                            Se você não fez esta solicitação, apenas ignore este e-mail.
                        </p>
                    </div>
                </body>
            `,
        });
    } catch (error) {
        console.error(
            "Error sending verification code email:",
            error instanceof Error ? error.message : "unknown error",
        );
        throw new Error("EMAIL_SEND_FAILED");
    }
}

export async function sendCompanyRequestDecisionEmail(params: {
    to: string;
    companyName: string;
    adminName: string;
    decision: "received" | "approved" | "rejected";
    username?: string;
    reason?: string;
}) {
    try {
        ensureSmtpConfigured();

        const safeCompanyName = escapeHtml(params.companyName);
        const safeAdminName = escapeHtml(params.adminName);
        const safeUsername = escapeHtml(params.username || "");
        const safeToHtml = escapeHtml(params.to);
        const safeReasonHtml = escapeHtml(params.reason || "Não informado.");
        const headerCompanyName = sanitizeHeaderValue(params.companyName);

        let subject = "";
        let text = "";
        let bodyHtml = "";

        if (params.decision === "received") {
            subject = `Solicitação recebida — ${headerCompanyName}`;
            text = `Olá ${params.adminName}, recebemos a solicitação de cadastro da empresa ${params.companyName}. Ela está aguardando aprovação do administrador da plataforma.`;
            bodyHtml = `
                <p style="margin: 0 0 14px 0;">Recebemos a solicitação de cadastro da empresa <strong>${safeCompanyName}</strong>.</p>
                <p style="margin: 0 0 14px 0;">Seu pedido está na fila de análise do administrador da plataforma. Você receberá um novo e-mail assim que houver uma definição.</p>
            `;
        } else if (params.decision === "approved") {
            subject = `Cadastro aprovado — ${headerCompanyName}`;
            text = `Olá ${params.adminName}, o cadastro da empresa ${params.companyName} foi aprovado! Seu usuário de administrador é ${params.username}. Você já pode entrar com seu usuário ou e-mail e a senha cadastrada.`;
            bodyHtml = `
                <p style="margin: 0 0 14px 0;">Temos uma ótima notícia: o cadastro da empresa <strong>${safeCompanyName}</strong> foi <strong>aprovado</strong>!</p>
                <div style="margin: 0 0 18px 0; padding: 14px 16px; background-color: #f0fdf4; border: 1px solid #86efac; border-radius: 8px;">
                    <p style="margin: 0 0 6px 0;"><strong>Usuário de acesso:</strong> ${safeUsername}</p>
                    <p style="margin: 0;"><strong>E-mail de acesso:</strong> ${safeToHtml}</p>
                </div>
                <p style="margin: 0 0 14px 0;">Você já pode acessar o sistema utilizando seu usuário ou e-mail e a senha definida na solicitação.</p>
            `;
        } else {
            subject = `Solicitação não aprovada — ${headerCompanyName}`;
            text = `Olá ${params.adminName}, a solicitação de cadastro da empresa ${params.companyName} não foi aprovada. Motivo: ${params.reason || "Não informado"}.`;
            bodyHtml = `
                <p style="margin: 0 0 14px 0;">Informamos que a solicitação de cadastro da empresa <strong>${safeCompanyName}</strong> não foi aprovada.</p>
                <div style="margin: 0 0 18px 0; padding: 14px 16px; background-color: #fef2f2; border: 1px solid #fca5a5; border-radius: 8px; color: #991b1b;">
                    <strong>Motivo:</strong> ${safeReasonHtml}
                </div>
            `;
        }

        return await transport.sendMail({
            from: `"${sanitizeHeaderValue(name || "PFM", true)}" <${authUserSmtp.user}>`,
            to: sanitizeHeaderValue(params.to),
            subject: sanitizeHeaderValue(subject),
            text,
            html: `
                <body style="margin: 0; padding: 24px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; line-height: 1.6; color: #1a202c; background-color: #f7fafc;">
                    <div style="max-width: 540px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 28px;">
                        <p style="margin: 0 0 12px 0;">Olá, <strong>${safeAdminName}</strong>,</p>
                        ${bodyHtml}
                        <p style="margin: 20px 0 0 0; font-size: 13px; color: #718096;">Atenciosamente, Equipe PFM.</p>
                    </div>
                </body>
            `,
        });
    } catch {
        return null;
    }
}

export function buildNfEmailContent(nfData: NfInfo) {
    const rawTradeName = nfData.companySender?.tradeName || name || "PFM";
    const rawRegisteredName =
        nfData.companySender?.registeredCompanyName || rawTradeName;
    const rawCnpj = nfData.companySender?.cnpj || "";
    const formattedCnpj = rawCnpj ? formatCnpjBr(rawCnpj) : "";

    const senderHeaderName = sanitizeHeaderValue(rawTradeName, true);
    const activeSenderEmail = nfData.customSmtp?.user || authUserSmtp.user || "";
    const from = `"${senderHeaderName}" <${sanitizeHeaderValue(activeSenderEmail)}>`;
    const replyTo = nfData.companySender?.email
        ? sanitizeHeaderValue(nfData.companySender.email)
        : undefined;
    const subject = sanitizeHeaderValue(
        `Nota Fiscal Eletrônica Nº ${nfData.numberNf} – ${rawTradeName}`,
    );

    const attachmentFilename = sanitizeHeaderValue(
        `Nota_Fiscal_${nfData.numberNf}.pdf`,
        true,
    ).replace(/[/\\]/g, "_");

    const formattedValue = formatCurrencyBrl(nfData.value);
    const formattedEmissionDate = formatDateBr(nfData.emissionDate);

    const senderNameHtml = escapeHtml(rawTradeName);
    const registeredNameHtml = escapeHtml(rawRegisteredName);
    const cnpjHtml = escapeHtml(formattedCnpj);
    const phoneHtml = escapeHtml(nfData.companySender?.phone || "");
    const emailHtml = escapeHtml(nfData.companySender?.email || "");
    const safeClientNameHtml = escapeHtml(nfData.clientName);
    const safeNumberNfHtml = escapeHtml(nfData.numberNf);
    const safeValueHtml = escapeHtml(formattedValue);
    const safeEmissionDateHtml = escapeHtml(formattedEmissionDate);
    const safeAccessKeyHtml = escapeHtml(nfData.acessKey);
    const safeSenderEmailHtml = escapeHtml(activeSenderEmail);

    const contactLinesHtml: string[] = [];
    const contactLinesText: string[] = [];
    if (nfData.companySender?.phone) {
        contactLinesHtml.push(
            `<p style="margin: 2px 0 0 0; color: #4a5568; font-size: 13px;">Telefone: ${phoneHtml}</p>`,
        );
        contactLinesText.push(`Telefone: ${nfData.companySender.phone}`);
    }
    if (nfData.companySender?.email) {
        contactLinesHtml.push(
            `<p style="margin: 2px 0 0 0; color: #4a5568; font-size: 13px;">E-mail: ${emailHtml}</p>`,
        );
        contactLinesText.push(`E-mail: ${nfData.companySender.email}`);
    }

    let pixSectionHtml = "";
    let pixSectionText = "";
    if (nfData.pixInfo) {
        const pixCnpjFormatted = formatCnpjBr(nfData.pixInfo.cnpj);
        const pixTypeText = pixKeyTypeLabel(nfData.pixInfo.keyType);
        const pixKeyDisplay = formatPixKeyDisplay(
            nfData.pixInfo.keyType,
            nfData.pixInfo.key,
        );
        const bankLineHtml = nfData.pixInfo.bankName
            ? `<li style="margin-bottom: 6px;"><strong>Banco:</strong> ${escapeHtml(nfData.pixInfo.bankName)}</li>`
            : "";
        const bankLineText = nfData.pixInfo.bankName
            ? `\n- Banco: ${nfData.pixInfo.bankName}`
            : "";

        pixSectionHtml = `
                    <div style="margin: 0 0 24px 0; padding: 14px 16px; background-color: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px;">
                        <p style="margin: 0 0 10px 0; font-weight: bold; color: #1a202c;">
                            Dados para Pagamento (PIX):
                        </p>
                        <ul style="margin: 0 0 10px 0; padding-left: 20px;">
                            <li style="margin-bottom: 6px;"><strong>Favorecido:</strong> ${escapeHtml(nfData.pixInfo.receiver)}</li>
                            <li style="margin-bottom: 6px;"><strong>CNPJ:</strong> ${escapeHtml(pixCnpjFormatted)}</li>
                            <li style="margin-bottom: 6px;"><strong>Chave PIX (${escapeHtml(pixTypeText)}):</strong> ${escapeHtml(pixKeyDisplay)}</li>
                            ${bankLineHtml}
                        </ul>
                        <p style="margin: 0; font-size: 12px; color: #4a5568;">
                            <strong>Aviso de segurança:</strong> antes de efetuar o pagamento, confirme se o favorecido e o CNPJ conferem com a Nota Fiscal em anexo.
                        </p>
                    </div>
              `;
        pixSectionText = `\nDados para Pagamento (PIX):\n- Favorecido: ${nfData.pixInfo.receiver}\n- CNPJ: ${pixCnpjFormatted}\n- Chave PIX (${pixTypeText}): ${pixKeyDisplay}${bankLineText}\nAviso de segurança: antes de efetuar o pagamento, confirme se o favorecido e o CNPJ conferem com a Nota Fiscal em anexo.\n`;
    }

    const issuerSummaryHtml = formattedCnpj
        ? `<li style="margin-bottom: 6px;"><strong>Empresa Emissora:</strong> ${registeredNameHtml} (CNPJ ${cnpjHtml})</li>`
        : `<li style="margin-bottom: 6px;"><strong>Empresa Emissora:</strong> ${registeredNameHtml}</li>`;
    const issuerIntroHtml = formattedCnpj
        ? `emitida por <strong>${senderNameHtml}</strong> (${registeredNameHtml}, CNPJ ${cnpjHtml}), referente aos serviços prestados`
        : `emitida por <strong>${senderNameHtml}</strong>, referente aos serviços prestados`;

    const issuerSummaryText = formattedCnpj
        ? `${rawRegisteredName} (CNPJ ${formattedCnpj})`
        : rawRegisteredName;
    const issuerIntroText = formattedCnpj
        ? `emitida por ${rawTradeName} (${rawRegisteredName}, CNPJ ${formattedCnpj}), referente aos serviços prestados`
        : `emitida por ${rawTradeName}, referente aos serviços prestados`;

    const text = [
        `Prezado(a) ${nfData.clientName},`,
        "",
        `Segue em anexo a Nota Fiscal eletrônica Nº ${nfData.numberNf}, ${issuerIntroText}.`,
        "",
        "Resumo da Nota Fiscal:",
        `- Nº da Nota: ${nfData.numberNf}`,
        `- Empresa Emissora: ${issuerSummaryText}`,
        `- Valor: ${formattedValue}`,
        `- Data de Emissão: ${formattedEmissionDate}`,
        `- Chave de Acesso: ${nfData.acessKey}`,
        pixSectionText,
        `Este é um e-mail automático enviado por ${activeSenderEmail} em nome de ${rawTradeName}${formattedCnpj ? ` (CNPJ ${formattedCnpj})` : ""}${nfData.customSmtp ? " via PFM" : ""}.`,
        "",
        "Atenciosamente,",
        rawTradeName,
        rawRegisteredName !== rawTradeName ? rawRegisteredName : "",
        ...contactLinesText,
    ]
        .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
        .join("\n");

    const html = `
                <body style="margin: 0; padding: 20px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; line-height: 1.6; color: #2d3748; background-color: #ffffff;">
                    <p style="margin: 0 0 16px 0;">
                        Prezado(a) <strong>${safeClientNameHtml}</strong>,
                    </p>
                    <p style="margin: 0 0 20px 0;">
                        Segue em anexo a Nota Fiscal eletrônica Nº <strong>${safeNumberNfHtml}</strong>, ${issuerIntroHtml}.
                    </p>
                    <p style="margin: 0 0 10px 0; font-weight: bold; color: #1a202c;">
                        Resumo da Nota Fiscal:
                    </p>
                    <ul style="margin: 0 0 24px 0; padding-left: 24px;">
                        <li style="margin-bottom: 6px;"><strong>Nº da Nota:</strong> ${safeNumberNfHtml}</li>
                        ${issuerSummaryHtml}
                        <li style="margin-bottom: 6px;"><strong>Valor:</strong> ${safeValueHtml}</li>
                        <li style="margin-bottom: 6px;"><strong>Data de Emissão:</strong> ${safeEmissionDateHtml}</li>
                        <li style="margin-bottom: 6px;">
                        <strong>Chave de Acesso:</strong><br>
                        <span style="font-family: monospace, Courier New; word-break: break-all; color: #4a5568;">${safeAccessKeyHtml}</span>
                        </li>
                    </ul>
                    ${pixSectionHtml}
                    <p style="margin: 0 0 24px 0; color: #4a5568; font-size: 13px;">
                        Este é um e-mail automático enviado por ${safeSenderEmailHtml} em nome de <strong>${senderNameHtml}</strong>${formattedCnpj ? ` (CNPJ ${cnpjHtml})` : ""}${nfData.customSmtp ? " via PFM" : ""}.
                    </p>
                    <p style="margin: 0 0 6px 0;">
                        Atenciosamente,
                    </p>
                    <p style="margin: 0 0 2px 0; font-weight: bold; color: #1a202c;">
                        ${senderNameHtml}
                    </p>
                    ${rawRegisteredName !== rawTradeName ? `<p style="margin: 0 0 4px 0; color: #4a5568; font-size: 13px;">${registeredNameHtml}</p>` : ""}
                    ${contactLinesHtml.join("\n                    ")}
                </body>
            `;

    return {
        from,
        replyTo,
        subject,
        text,
        html,
        attachmentFilename,
    };
}

export async function sendEmailNf(nfData: NfInfo) {
    if (!nfData.customSmtp) {
        ensureSmtpConfigured();
    }

    if (!nfData || !nfData.destinationEmail || !nfData.attachmentPath) {
        throw new Error(
            "Missing required parameters: nfData, destinationEmail or attachmentPath.",
        );
    }

    const safeAttachmentPath = resolveSafeArchivePath(nfData.attachmentPath);
    if (!safeAttachmentPath.startsWith(`${ARCHIVE_ROOT}${path.sep}`)) {
        throw new Error("INVALID_ARCHIVE_PATH");
    }

    const emailContent = buildNfEmailContent(nfData);
    const activeTransport = nfData.customSmtp
        ? createCompanySmtpTransport(
              nfData.customSmtp.provider,
              nfData.customSmtp.user,
              nfData.customSmtp.pass,
          )
        : transport;

    try {
        // Multi-tenant LGPD: nunca enviar BCC global entre empresas nem expor dados bancários de outro tenant
        return await activeTransport.sendMail({
            from: emailContent.from,
            to: sanitizeHeaderValue(nfData.destinationEmail),
            ...(emailContent.replyTo ? { replyTo: emailContent.replyTo } : {}),
            subject: emailContent.subject,
            text: emailContent.text,
            html: emailContent.html,
            attachments: [
                {
                    filename: emailContent.attachmentFilename,
                    path: safeAttachmentPath,
                },
            ],
        });
    } catch (error) {
        throw new Error("EMAIL_SEND_FAILED", { cause: error });
    } finally {
        if (nfData.customSmtp) {
            activeTransport.close();
        }
    }
}

export type BillingReminderInfo = {
    stage: string;
    description: string;
    documentNumber?: string | null;
    dueDate: string;
    amountCents: number;
    clientName: string;
    destinationEmail: string;
    digitableLine?: string | null;
    boletoPath?: string | null;
    boletoFilename?: string | null;
    companySender?: NfInfo["companySender"];
    pixInfo?: NfInfo["pixInfo"];
    customSmtp?: NfInfo["customSmtp"];
};

function describeReminderStage(stage: string, description: string, tradeName: string) {
    if (stage === "D0") {
        return {
            subject: `Lembrete de vencimento hoje — ${description} (${tradeName})`,
            headline: "Este título vence hoje.",
        };
    }
    if (stage.startsWith("D-")) {
        const days = stage.slice(2);
        return {
            subject: `Aviso de vencimento em ${days} ${days === "1" ? "dia" : "dias"} — ${description} (${tradeName})`,
            headline: `Lembramos que este título vence em ${days} ${days === "1" ? "dia" : "dias"}.`,
        };
    }
    if (stage.startsWith("D+")) {
        const days = stage.slice(2);
        return {
            subject: `Pendência em aberto (${days} ${days === "1" ? "dia" : "dias"} após o vencimento) — ${description} (${tradeName})`,
            headline: `Identificamos que este título encontra-se vencido há ${days} ${days === "1" ? "dia" : "dias"}. Caso o pagamento já tenha sido efetuado, desconsidere esta mensagem.`,
        };
    }
    return {
        subject: `Lembrete de pagamento — ${description} (${tradeName})`,
        headline: "Segue abaixo o resumo atualizado deste título para conferência.",
    };
}

export function buildBillingReminderEmailContent(info: BillingReminderInfo) {
    const rawTradeName = info.companySender?.tradeName || name || "PFM";
    const rawRegisteredName =
        info.companySender?.registeredCompanyName || rawTradeName;
    const rawCnpj = info.companySender?.cnpj || "";
    const formattedCnpj = rawCnpj ? formatCnpjBr(rawCnpj) : "";

    const activeSenderEmail = info.customSmtp?.user || authUserSmtp.user || "";
    const from = `"${sanitizeHeaderValue(rawTradeName, true)}" <${sanitizeHeaderValue(activeSenderEmail)}>`;
    const replyTo = info.companySender?.email
        ? sanitizeHeaderValue(info.companySender.email)
        : undefined;

    const stageMeta = describeReminderStage(info.stage, info.description, rawTradeName);
    const subject = sanitizeHeaderValue(stageMeta.subject);
    const formattedAmount = formatCurrencyBrl((info.amountCents / 100).toFixed(2));
    const formattedDueDate = formatDateBr(info.dueDate);

    const safeClientHtml = escapeHtml(info.clientName);
    const safeDescHtml = escapeHtml(info.description);
    const safeAmountHtml = escapeHtml(formattedAmount);
    const safeDueDateHtml = escapeHtml(formattedDueDate);
    const safeTradeHtml = escapeHtml(rawTradeName);
    const safeRegisteredHtml = escapeHtml(rawRegisteredName);
    const safeCnpjHtml = escapeHtml(formattedCnpj);
    const safeHeadlineHtml = escapeHtml(stageMeta.headline);
    const safeDocHtml = info.documentNumber ? escapeHtml(info.documentNumber) : "";
    const safeDigitableHtml = info.digitableLine
        ? escapeHtml(info.digitableLine)
        : "";
    const safeSenderEmailHtml = escapeHtml(activeSenderEmail);

    let pixHtml = "";
    let pixText = "";
    if (info.pixInfo) {
        const pixCnpj = formatCnpjBr(info.pixInfo.cnpj);
        const pixType = pixKeyTypeLabel(info.pixInfo.keyType);
        const pixKey = formatPixKeyDisplay(info.pixInfo.keyType, info.pixInfo.key);
        pixHtml = `
            <div style="margin: 0 0 20px 0; padding: 14px 16px; background-color: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px;">
                <p style="margin: 0 0 8px 0; font-weight: bold; color: #1a202c;">Dados para Pagamento (PIX):</p>
                <ul style="margin: 0 0 8px 0; padding-left: 20px;">
                    <li><strong>Favorecido:</strong> ${escapeHtml(info.pixInfo.receiver)}</li>
                    <li><strong>CNPJ:</strong> ${escapeHtml(pixCnpj)}</li>
                    <li><strong>Chave PIX (${escapeHtml(pixType)}):</strong> ${escapeHtml(pixKey)}</li>
                    ${info.pixInfo.bankName ? `<li><strong>Banco:</strong> ${escapeHtml(info.pixInfo.bankName)}</li>` : ""}
                </ul>
                <p style="margin: 0; font-size: 12px; color: #4a5568;">
                    <strong>Aviso de segurança:</strong> confirme o beneficiário (${safeRegisteredHtml}${formattedCnpj ? `, CNPJ ${safeCnpjHtml}` : ""}) antes de pagar.
                </p>
            </div>`;
        pixText = `\nDados para Pagamento (PIX):\n- Favorecido: ${info.pixInfo.receiver}\n- CNPJ: ${pixCnpj}\n- Chave PIX (${pixType}): ${pixKey}${info.pixInfo.bankName ? `\n- Banco: ${info.pixInfo.bankName}` : ""}\n`;
    }

    const digitableHtml = safeDigitableHtml
        ? `<div style="margin: 0 0 20px 0; padding: 12px 14px; background-color: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px;">
                <p style="margin: 0 0 6px 0; font-weight: bold; color: #1a202c;">Linha digitável do boleto:</p>
                <p style="margin: 0; font-family: monospace, Courier New; font-size: 13px; word-break: break-all; color: #1a202c;">${safeDigitableHtml}</p>
           </div>`
        : "";

    const digitableText = info.digitableLine
        ? `\nLinha digitável do boleto:\n${info.digitableLine}\n`
        : "";

    const contactHtml: string[] = [];
    const contactText: string[] = [];
    if (info.companySender?.phone) {
        contactHtml.push(`<p style="margin: 2px 0 0 0; color: #4a5568; font-size: 13px;">Telefone: ${escapeHtml(info.companySender.phone)}</p>`);
        contactText.push(`Telefone: ${info.companySender.phone}`);
    }
    if (info.companySender?.email) {
        contactHtml.push(`<p style="margin: 2px 0 0 0; color: #4a5568; font-size: 13px;">E-mail: ${escapeHtml(info.companySender.email)}</p>`);
        contactText.push(`E-mail: ${info.companySender.email}`);
    }

    const text = [
        `Prezado(a) ${info.clientName},`,
        "",
        stageMeta.headline,
        "",
        "Resumo da cobrança:",
        `- Referência: ${info.description}`,
        info.documentNumber ? `- Documento: ${info.documentNumber}` : "",
        `- Beneficiário: ${rawRegisteredName}${formattedCnpj ? ` (CNPJ ${formattedCnpj})` : ""}`,
        `- Vencimento: ${formattedDueDate}`,
        `- Valor em aberto: ${formattedAmount}`,
        info.boletoPath ? "- Boleto em PDF: segue em anexo neste e-mail." : "",
        digitableText,
        pixText,
        `Este é um e-mail automático enviado por ${activeSenderEmail} em nome de ${rawTradeName}${info.customSmtp ? " via PFM" : ""}.`,
        "",
        "Atenciosamente,",
        rawTradeName,
        ...contactText,
    ]
        .filter((line) => line !== "")
        .join("\n");

    const html = `
        <body style="margin: 0; padding: 20px; font-family: Arial, Helvetica, sans-serif; font-size: 15px; line-height: 1.6; color: #2d3748; background-color: #ffffff;">
            <p style="margin: 0 0 14px 0;">Prezado(a) <strong>${safeClientHtml}</strong>,</p>
            <p style="margin: 0 0 18px 0;">${safeHeadlineHtml}</p>
            <ul style="margin: 0 0 20px 0; padding-left: 22px;">
                <li><strong>Referência:</strong> ${safeDescHtml}</li>
                ${safeDocHtml ? `<li><strong>Documento:</strong> ${safeDocHtml}</li>` : ""}
                <li><strong>Beneficiário:</strong> ${safeRegisteredHtml}${formattedCnpj ? ` (CNPJ ${safeCnpjHtml})` : ""}</li>
                <li><strong>Vencimento:</strong> ${safeDueDateHtml}</li>
                <li><strong>Valor em aberto:</strong> ${safeAmountHtml}</li>
            </ul>
            ${digitableHtml}
            ${pixHtml}
            ${info.boletoPath ? `<p style="margin: 0 0 18px 0; font-size: 13px; color: #2d3748;">O boleto em PDF segue anexado a este e-mail. Antes de pagar, confira os dados do beneficiário.</p>` : ""}
            <p style="margin: 0 0 20px 0; color: #4a5568; font-size: 13px;">
                E-mail automático enviado por ${safeSenderEmailHtml} em nome de <strong>${safeTradeHtml}</strong>${info.customSmtp ? " via PFM" : ""}.
            </p>
            <p style="margin: 0 0 4px 0;">Atenciosamente,</p>
            <p style="margin: 0 0 2px 0; font-weight: bold; color: #1a202c;">${safeTradeHtml}</p>
            ${contactHtml.join("\n")}
        </body>
    `;

    return {
        from,
        replyTo,
        subject,
        text,
        html,
    };
}

export async function sendBillingReminderEmail(info: BillingReminderInfo): Promise<{
    messageId: string | null;
    transportUsed: "company_smtp" | "platform_smtp";
}> {
    if (!info.customSmtp) {
        ensureSmtpConfigured();
    }

    const attachments: Array<{ filename: string; path: string }> = [];
    if (info.boletoPath) {
        try {
            const candidate = resolveSafeArchivePath(info.boletoPath);
            const realPath = await verifyRealArchivePath(candidate);
            const rawFilename = info.boletoFilename || path.basename(realPath) || "boleto.pdf";
            attachments.push({
                filename: sanitizeHeaderValue(rawFilename, true).replace(/[/\\]/g, "_"),
                path: realPath,
            });
        } catch (fileErr) {
            if (
                fileErr instanceof Error &&
                "code" in fileErr &&
                fileErr.code === "ENOENT"
            ) {
                throw new Error("BOLETO_FILE_MISSING", { cause: fileErr });
            }
            throw new Error("EMAIL_SEND_FAILED", { cause: fileErr });
        }
    }

    const emailContent = buildBillingReminderEmailContent(info);
    const activeTransport = info.customSmtp
        ? createCompanySmtpTransport(
              info.customSmtp.provider,
              info.customSmtp.user,
              info.customSmtp.pass,
          )
        : transport;

    try {
        const result = await activeTransport.sendMail({
            from: emailContent.from,
            to: sanitizeHeaderValue(info.destinationEmail),
            ...(emailContent.replyTo ? { replyTo: emailContent.replyTo } : {}),
            subject: emailContent.subject,
            text: emailContent.text,
            html: emailContent.html,
            ...(attachments.length > 0 ? { attachments } : {}),
        });
        return {
            messageId: result?.messageId ? String(result.messageId) : null,
            transportUsed: info.customSmtp ? "company_smtp" : "platform_smtp",
        };
    } catch (error) {
        throw new Error("EMAIL_SEND_FAILED", { cause: error });
    } finally {
        if (info.customSmtp) {
            activeTransport.close();
        }
    }
}
