import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyRequest, FastifyReply } from "fastify";
import { usecaseGetStatusService } from "./getStatus.usecase";

export const getStatusServiceController = async (
    request: FastifyRequest,
    reply: FastifyReply,
) => {
    try {
        const userId = request.user.id;

        const status = await usecaseGetStatusService(userId);

        return reply.status(200).send({
            message: "Status service found",
            status: status,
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

        if (getErrorMessage(error) === "ROLE_ACESS_DENIED") {
            return reply.status(403).send({
                message: "Access denied",
            });
        }

        return reply.status(500).send({
            message: "Internal server error while registering role",
        });
    }
};
