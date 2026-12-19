import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyRequest, FastifyReply } from "fastify";
import { usecaseCreateService } from "./createServices.usecase";
import type { CreateServiceInput } from "../../manager/services/services.schemas";
import {
    serviceCreateBaseSchema,
    type ServiceCreateInput,
} from "../myServicesList.schemas";

export const createServicesController = async (
    request: FastifyRequest<{ Body: ServiceCreateInput }>,
    reply: FastifyReply,
) => {
    try {
        const userId = request.user.id;
        const data = serviceCreateBaseSchema.parse(request.body);
        const activeCompanyId = request.tenant?.activeCompanyId;
        const accessibleCompanyIds = request.tenant?.accessibleCompanyIds;

        const newService = await usecaseCreateService(
            userId,
            data,
            activeCompanyId,
            accessibleCompanyIds,
            request.user.role,
        );

        return reply.status(201).send({
            message: "Create service with sucess",
            service: newService,
        });
    } catch (error: unknown) {
        if (isZodError(error)) {
            return reply.status(400).send({
                message: "Validation error",
                issues: getZodIssues(error),
            });
        }

        if (getErrorMessage(error) === "ROLE_NOT_FOUND") {
            return reply.status(404).send({
                message: "Role not found",
            });
        }

        if (getErrorMessage(error) === "USER_NOT_FOUND") {
            return reply.status(404).send({
                message: "User not found",
            });
        }

        if (getErrorMessage(error) === "STATUS_SERVICE_NOT_FOUND") {
            return reply.status(404).send({
                message: "Status service not found",
            });
        }

        if (getErrorMessage(error) === "CLIENT_NOT_FOUND") {
            return reply.status(404).send({
                message: "Client service not found",
            });
        }

        if (getErrorMessage(error) === "SERVICE_NOT_FOUND") {
            return reply.status(404).send({
                message: "Service not found",
            });
        }

        if (getErrorMessage(error) === "ROLE_ACESS_DENIED") {
            return reply.status(403).send({
                message: "Access denied",
            });
        }

        if (getErrorMessage(error) === "BUNDLED_CREATION_FAILED") {
            return reply.status(422).send({
                message: "Failed to create bundled record",
            });
        }

        return reply.status(500).send({
            message: "Internal server error while registering role",
        });
    }
};
