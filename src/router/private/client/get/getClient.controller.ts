import { getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyReply, FastifyRequest } from "fastify";
import { injectUseCaseActiveClients } from "./getClient.usecase";
import { paginationQuerySchema } from "@/router/pagination.schema";
import { ClientRepository } from "@/database/tables/clients/clients.repository";

const usecaseAllCLients = injectUseCaseActiveClients({
    clientsDb: new ClientRepository(),
});

export async function getClientsController(
    request: FastifyRequest,
    reply: FastifyReply,
) {
    try {
        const { page, limit } = paginationQuerySchema.parse(request.query);
        const companyIds = request.tenant?.accessibleCompanyIds;
        const result = await usecaseAllCLients(
            { page, limit },
            companyIds,
            request.user.id,
            request.user.role,
        );

        return reply.status(200).send({
            message: "Viewer Clients with sucess",
            clients: result.list,
            pagination: result.pagination,
        });
    } catch (error: unknown) {
        if (isZodError(error)) {
            return reply.status(400).send({
                message: "Validation error",
                issues: getZodIssues(error),
            });
        }

        return reply.status(500).send({
            message: "Internal server error while retrieving clients",
        });
    }
}
