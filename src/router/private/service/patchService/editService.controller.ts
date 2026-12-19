import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyRequest, FastifyReply } from "fastify";
import {
    serviceEditBaseSchema,
    type ServiceEditInput,
} from "../myServicesList.schemas";
import { usecaseEditService } from "./editService.usecase";

export const editServicesController = async (
    request: FastifyRequest<{ Params: { id: string }; Body: ServiceEditInput }>,
    reply: FastifyReply,
) => {
    try {
        const userId = request.user.id;
        const params = request.params;
        const data = serviceEditBaseSchema.parse(request.body);
        const accessibleCompanyIds = request.tenant?.accessibleCompanyIds;

        const editService = await usecaseEditService(
            userId,
            params,
            data,
            accessibleCompanyIds,
        );

        return reply.status(201).send({
            message: "Edited service with sucess",
            service: editService,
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

        if (getErrorMessage(error) === "ROLE_ACESS_DENIED") {
            return reply.status(403).send({
                message: "Access denied",
            });
        }

        if (
            getErrorMessage(error) === "NEW_SERVICE_DETAILS_INVALID" ||
            getErrorMessage(error) === "NEW_SERVICE_STATUS_INVALID"
        ) {
            return reply.status(400).send({
                message: "Invalid service details or status",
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

        return reply.status(500).send({
            message: "Internal server error while editing service",
        });
    }
};
