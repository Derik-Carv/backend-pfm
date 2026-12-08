import nodemailer from "nodemailer";

export const SMTP_PROVIDER_IDS = [
    "hostinger",
    "locaweb",
    "kinghost",
    "zoho",
    "gmail",
    "outlook",
    "uol",
    "terra",
] as const;

export type SmtpProviderId = (typeof SMTP_PROVIDER_IDS)[number];

export type SmtpProviderConfig = {
    id: SmtpProviderId;
    label: string;
    host: string;
    port: number;
    secure: boolean;
    requireTLS: boolean;
    requiresAppPassword: boolean;
};

// Catálogo fechado de provedores homologados (previne SSRF contra rede interna/Docker)
export const SMTP_PROVIDERS: Record<SmtpProviderId, SmtpProviderConfig> = {
    hostinger: {
        id: "hostinger",
        label: "Hostinger",
        host: "smtp.hostinger.com",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: false,
    },
    locaweb: {
        id: "locaweb",
        label: "Locaweb",
        host: "email-ssl.com.br",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: false,
    },
    kinghost: {
        id: "kinghost",
        label: "KingHost",
        host: "smtp.kinghost.net",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: false,
    },
    zoho: {
        id: "zoho",
        label: "Zoho Mail",
        host: "smtp.zoho.com",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: true,
    },
    gmail: {
        id: "gmail",
        label: "Google Workspace / Gmail",
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: true,
    },
    outlook: {
        id: "outlook",
        label: "Microsoft 365 / Outlook",
        host: "smtp.office365.com",
        port: 587,
        secure: false,
        requireTLS: true,
        requiresAppPassword: true,
    },
    uol: {
        id: "uol",
        label: "UOL Host",
        host: "smtps.uol.com.br",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: false,
    },
    terra: {
        id: "terra",
        label: "Terra Empresas",
        host: "smtp.terra.com.br",
        port: 465,
        secure: true,
        requireTLS: false,
        requiresAppPassword: false,
    },
};

export function isValidSmtpProvider(value: string): value is SmtpProviderId {
    return Object.prototype.hasOwnProperty.call(SMTP_PROVIDERS, value);
}

export function getSmtpProviderConfig(providerId: SmtpProviderId): SmtpProviderConfig {
    return SMTP_PROVIDERS[providerId];
}

export function createCompanySmtpTransport(
    providerId: SmtpProviderId,
    user: string,
    pass: string,
) {
    const config = getSmtpProviderConfig(providerId);
    return nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        requireTLS: config.requireTLS,
        tls: {
            minVersion: "TLSv1.2",
            rejectUnauthorized: true,
        },
        connectionTimeout: 8_000,
        greetingTimeout: 8_000,
        socketTimeout: 15_000,
        auth: {
            user,
            pass,
        },
    });
}
