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
    } catch (error: any) {
        if (error.name === "ZodError") {
            return reply.status(400).send({
                message: "Validation error",
                issues: error.errors,
            });
        }

        if (
            error.message === "USER_NOT_FOUND" ||
            error.message === "ROLE_NOT_FOUND"
        ) {
            return reply.status(404).send({
                message:
                    error.message === "USER_NOT_FOUND"
                        ? "User not found"
                        : "Role not found",
            });
        }

        if (error.message === "ROLE_ACESS_DENIED") {
            return reply.status(403).send({
                message: "Access denied",
            });
        }

        if (error.message === "COMPANY_NAME_ALREADY_EXISTS") {
            return reply
                .status(409)
                .send({ message: "Registered Company Name already in use" });
        }
        if (error.message === "TRADE_NAME_ALREADY_EXISTS") {
            return reply
                .status(409)
                .send({ message: "Trade Name already in use" });
        }

        if (error.message === "CPF_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CPF already in use" });
        }

        if (error.message === "CNPJ_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "CNPJ already in use" });
        }

        if (error.message === "EMAIL_ALREADY_EXISTS") {
            return reply.status(409).send({ message: "Email already in use" });
        }

        return reply.status(500).send({
            message: "Internal server error while registering client",
        });
    }
};
