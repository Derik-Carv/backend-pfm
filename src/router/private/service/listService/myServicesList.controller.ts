import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyRequest, FastifyReply } from "fastify";
import { usecaseMyServicesList } from "./myServicesList.usecase";
import { servicesListQuerySchema } from "../myServicesList.schemas";

export const getMyServicesListController = async (
    request: FastifyRequest,
    reply: FastifyReply,
) => {
    try {
        const userId = request.user.id;
        const companyIds = request.tenant?.accessibleCompanyIds;

        const { clientId } = servicesListQuerySchema.parse(request.query);
        const serviceList = await usecaseMyServicesList(
            userId,
            clientId,
            companyIds,
            request.user.role,
        );

        return reply.status(200).send({
            message: "Get find services list with success",
            myServicesList: serviceList,
        });
    } catch (error: unknown) {
        if (isZodError(error)) {
            return reply.status(400).send({
                message: "Validation error",
                issues: getZodIssues(error),
            });
        }

        if (getErrorMessage(error) === "SERVICE_NOT_FOUND") {
            return reply.status(404).send({
                message: "Service not found",
            });
        }

        if (getErrorMessage(error) === "USER_NOT_FOUND") {
            return reply.status(404).send({
                message: "User not found",
            });
        }

        if (getErrorMessage(error) === "ROLE_NOT_FOUND") {
            return reply.status(404).send({
                message: "Role not found",
            });
        }

        if (
            getErrorMessage(error) === "ROLE_ACESS_DENIED" ||
            getErrorMessage(error) === "USER_ACESS_DENIED"
        ) {
            return reply.status(403).send({
                message: "Access denied",
            });
        }

        return reply.status(500).send({
            message: "Internal server error while retrieving services",
        });
    }
};
