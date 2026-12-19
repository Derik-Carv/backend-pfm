import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyReply, FastifyRequest } from "fastify";
import { editClientSchema, type EditClientInput } from "../client.schemas";
import { ClientRepository } from "@/database/tables/clients/clients.repository";
import { UsersRepository } from "@/database/tables/users/users.repository";
import { RoleRepository } from "@/database/tables/roles/roles.repository";
import { createEditClientUseCase } from "./editClient.usecase";

const usecaseEditClient = createEditClientUseCase({
    clientsDb: new ClientRepository(),
    findUser: new UsersRepository(),
    findRole: new RoleRepository(),
});

export const editClientController = async (
    request: FastifyRequest<{ Body: EditClientInput }>,
    reply: FastifyReply,
) => {
    try {
        const data = editClientSchema.parse(request.body);
        const userId = request.user.id;
        const accessibleCompanyIds = request.tenant?.accessibleCompanyIds;

        const responseClient = await usecaseEditClient(
            userId,
            data,
            accessibleCompanyIds,
            request.user.role,
        );

        return reply.status(200).send({
            message: "Client edited with sucess",
            client: responseClient,
        });
    } catch (error: unknown) {
        if (isZodError(error)) {
            return reply.status(400).send({
                message: "Validation error",
                issues: getZodIssues(error),
            });
        }

        if (getErrorMessage(error) === "INVALID_CPF") {
            return reply.status(400).send({ message: "Invalid CPF" });
        }

        if (getErrorMessage(error) === "ID_CLIENT_NOT_DEFINED") {
            return reply.status(400).send({ message: "Client ID is required" });
        }

        if (
            getErrorMessage(error) === "USER_NOT_FOUND" ||
            getErrorMessage(error) === "ROLE_NOT_FOUND"
        ) {
            return reply
                .status(404)
                .send({ message: "User or role not found" });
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
