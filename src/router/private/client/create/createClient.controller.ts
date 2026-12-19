import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createClientSchema, type CreateClientInput } from "../client.schemas";
import { ClientRepository } from "@/database/tables/clients/clients.repository";
import { UsersRepository } from "@/database/tables/users/users.repository";
import { RoleRepository } from "@/database/tables/roles/roles.repository";
import { injectUseCaseCreateClient } from "./createClient.usecase";

const usecaseCreateClient = injectUseCaseCreateClient({
    clientsDb: new ClientRepository(),
    findUser: new UsersRepository(),
    findRole: new RoleRepository(),
});

export const createClientController = async (
    request: FastifyRequest<{ Body: CreateClientInput }>,
    reply: FastifyReply,
) => {
    try {
        const data = createClientSchema.parse(request.body);
        const userId = request.user.id;
        const companyId = request.tenant?.activeCompanyId;

        const newClient = await usecaseCreateClient(
            userId,
            data,
            companyId,
            request.user.role,
        );

        return reply.status(201).send({
            message: "Client register with sucess",
            client: newClient,
        });
    } catch (error: unknown) {
        if (isZodError(error)) {
            return reply.status(400).send({
                message: "Validation error",
                issues: getZodIssues(error),
            });
        }

        if (
            getErrorMessage(error) === "USER_NOT_FOUND" ||
            getErrorMessage(error) === "ROLE_NOT_FOUND"
        ) {
            return reply.status(404).send({
                message:
                    getErrorMessage(error) === "USER_NOT_FOUND"
                        ? "User not found"
                        : "Role not found",
            });
        }

        if (getErrorMessage(error) === "ROLE_ACESS_DENIED") {
            return reply.status(403).send({
                message: "Access denied",
            });
        }

        if (getErrorMessage(error) === "COMPANY_NAME_ALREADY_EXISTS") {
            return reply
                .status(409)
                .send({ message: "Registered Company Name already in use" });
        }
        if (getErrorMessage(error) === "TRADE_NAME_ALREADY_EXISTS") {
            return reply
                .status(409)
                .send({ message: "Trade Name already in use" });
        }

        if (getErrorMessage(error) === "CPF_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CPF already in use" });
        }

        if (getErrorMessage(error) === "CNPJ_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CNPJ already in use" });
        }

        if (getErrorMessage(error) === "EMAIL_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Email already in use" });
        }

        return reply.status(500).send({
            message: "Internal server error while registering client",
        });
    }
};
