import type { sendEmailNfDependencies } from "@/database/tables/nf/nf.interface";
import { CompaniesRepository } from "@/database/tables/companies/companies.repository";
import { resolveSafeArchivePath, verifyRealArchivePath } from "@/lib/archivePath";
import { hasTenantAccess } from "@/lib/tenant";
import type { NfSendEmailInput } from "../nf.schemas";
import { decryptSecret } from "@/lib/crypto/secrets";
import type { NfPixKeyType } from "@/lib/nodemailer/nodemailer";
import { sendEmailNf } from "@/lib/nodemailer/nodemailer";
import { isValidSmtpProvider } from "@/lib/nodemailer/smtpProviders";

const VALID_PIX_KEY_TYPES = new Set<NfPixKeyType>([
    "cnpj",
    "email",
    "phone",
    "evp",
]);

export function injejctSendEmailNf({
    findNf,
    clientsDb,
    findUser,
}: sendEmailNfDependencies) {
    return async function usecaseSendEmaNlNf(
        userId: string,
        nfData: NfSendEmailInput,
        accessibleCompanyIds?: string[],
    ) {
        await findUser.findId(userId);

        if (!accessibleCompanyIds || accessibleCompanyIds.length === 0) {
            throw new Error("NF_NUMBER_INVALID");
        }

        const nf = nfData.nfId
            ? await findNf.findId(nfData.nfId)
            : nfData.numberNf
              ? await findNf.findNfNumber(nfData.numberNf, accessibleCompanyIds)
              : null;

        if (!nf || !hasTenantAccess(nf.companyId, accessibleCompanyIds)) {
            throw new Error("NF_NUMBER_INVALID");
        }

        if (!nf.pathFile || !nf.acessKey || !nf.numberNf) {
            throw new Error("NF_FILE_NOT_FOUND");
        }

        let attachmentPath: string;
        try {
            const candidatePath = resolveSafeArchivePath(nf.pathFile);
            attachmentPath = await verifyRealArchivePath(candidatePath);
        } catch {
            throw new Error("NF_FILE_NOT_FOUND");
        }

        const client = await clientsDb.findById(nf.thirdPartyClientId);
        if (!client || !hasTenantAccess(client.companyId, accessibleCompanyIds)) {
            throw new Error("CLIENT_ID_INVALID");
        }

        if (!nfData.destinationEmail) {
            throw new Error("EMAIL_INVALID");
        }

        const companiesRepo = new CompaniesRepository();
        const company = nf.companyId
            ? await companiesRepo.findById(nf.companyId)
            : null;
        const companySender = company
            ? {
                  registeredCompanyName: company.registeredCompanyName,
                  tradeName: company.tradeName,
                  cnpj: company.cnpj,
                  phone: company.phone,
                  email: company.email,
              }
            : undefined;

        const pixKeyType =
            company?.pixKeyType &&
            VALID_PIX_KEY_TYPES.has(company.pixKeyType as NfPixKeyType)
                ? (company.pixKeyType as NfPixKeyType)
                : null;

        const pixInfo =
            company &&
            company.accountType !== "personal" &&
            pixKeyType &&
            company.pixKey
                ? {
                      receiver: company.registeredCompanyName,
                      cnpj: company.cnpj,
                      keyType: pixKeyType,
                      key:
                          pixKeyType === "cnpj"
                              ? company.cnpj
                              : company.pixKey,
                      bankName: company.pixBankName,
                  }
                : undefined;

        const customSmtp =
            company &&
            company.accountType !== "personal" &&
            company.smtpProvider &&
            isValidSmtpProvider(company.smtpProvider) &&
            company.smtpUser &&
            company.smtpPassEncrypted &&
            company.smtpPassIv &&
            company.smtpPassTag
                ? {
                      provider: company.smtpProvider,
                      user: company.smtpUser,
                      pass: decryptSecret(
                          {
                              encrypted: company.smtpPassEncrypted,
                              iv: company.smtpPassIv,
                              tag: company.smtpPassTag,
                              keyId: company.smtpKeyId,
                          },
                          `${company.id}:smtp_pass`,
                      ),
                  }
                : undefined;

        const mailResult = await sendEmailNf({
            numberNf: nf.numberNf,
            value: String(nf.totalValue),
            emissionDate: nf.emissionDate,
            acessKey: nf.acessKey,
            clientName: client.tradeName || client.registeredCompanyName,
            destinationEmail: nfData.destinationEmail,
            attachmentPath,
            companySender,
            pixInfo,
            customSmtp,
        });

        return {
            ...mailResult,
            transportUsed: customSmtp
                ? ("company_smtp" as const)
                : ("platform_smtp" as const),
        };
    };
}
