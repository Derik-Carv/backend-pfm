import type { FastifyInstance } from "fastify";
import { allRoles } from "@/lib/roles.list";
import { authMiddleware } from "@/middlewares/auth.middleware";
import { inspectRole } from "@/middlewares/role.middleware";
import { rateLimitProfiles } from "@/policies/rateLimit";
import {
    convertReceiptToPayableController,
    createReceiptController,
    deleteReceiptController,
    exportReceiptsController,
    getReceiptFileController,
    listReceiptsController,
    replaceReceiptFileController,
    updateReceiptController,
} from "./receipts.controller";

const allWorkspaceRoles = [
    allRoles.company_admin,
    allRoles.manager,
    allRoles.finance,
    allRoles.observer,
    allRoles.colaborator,
];

const writeReceiptRoles = [
    allRoles.company_admin,
    allRoles.manager,
    allRoles.finance,
    allRoles.colaborator,
];

const financeWriteRoles = [
    allRoles.company_admin,
    allRoles.finance,
];

export async function receiptsRoutes(app: FastifyInstance) {
    app.addHook("onRequest", authMiddleware);

    // Consulta, arquivo e exportação (colaborador vê apenas os próprios lançamentos)
    app.register(async (readRoutes) => {
        readRoutes.addHook("preHandler", inspectRole(allWorkspaceRoles));
        readRoutes.get("/", listReceiptsController);
        readRoutes.get("/:id/file", getReceiptFileController);
        readRoutes.get(
            "/export",
            { config: { rateLimit: rateLimitProfiles.sensitive } },
            exportReceiptsController,
        );
    });

    // Registro, edição, anexo e remoção lógica (bloqueia observer)
    app.register(async (writeRoutes) => {
        writeRoutes.addHook("preHandler", inspectRole(writeReceiptRoles));
        writeRoutes.post(
            "/",
            { config: { rateLimit: rateLimitProfiles.sensitive } },
            createReceiptController,
        );
        writeRoutes.patch("/:id", updateReceiptController);
        writeRoutes.post(
            "/:id/file",
            { config: { rateLimit: rateLimitProfiles.sensitive } },
            replaceReceiptFileController,
        );
        writeRoutes.delete("/:id", deleteReceiptController);
    });

    // Conversão em lançamento no Contas a Pagar (exclusivo company_admin / finance)
    app.register(async (financeRoutes) => {
        financeRoutes.addHook("preHandler", inspectRole(financeWriteRoles));
        financeRoutes.post("/:id/to-payable", convertReceiptToPayableController);
    });
}
