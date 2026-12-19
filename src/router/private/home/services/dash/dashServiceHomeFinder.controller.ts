import { getErrorMessage, getZodIssues, isZodError } from "@/lib/errors";
import type { FastifyRequest, FastifyReply } from "fastify";
import { usecaseMyServicesHomeFind } from "./dashServiceHomeFinder.usecase";
import { getServicesFinderParamsSchema } from "../services.schemas";
import { paginationQuerySchema } from "@/router/pagination.schema";

export const getServicesHomeFinderController = async (
    request: FastifyRequest,
    reply: FastifyReply,
) => {
    try {
        const userId = request.user.id;
        const params = getServicesFinderParamsSchema.parse(request.params);
        const pagination = paginationQuerySchema.parse(request.query);
        const companyIds = request.tenant?.accessibleCompanyIds;

        const menuData = await usecaseMyServicesHomeFind(
            userId,
            params,
            pagination,
            companyIds,
        );

        return reply.status(200).send({
            message: "Get find services home overview with success",
            finder: menuData,
        });
    } catch (error: unknown) {
        if (isZodError(error)) {
            return reply.status(400).send({
                message: "Validation error",
                issues: getZodIssues(error),
            });
        }

        if (getErrorMessage(error) === "USER_NOT_FOUND") {
            return reply.status(404).send({
                message: "User not found",
            });
        }

        if (getErrorMessage(error) === "TYPE_OR_FINDER_ERROR") {
            return reply.status(404).send({
                message: "Type of finder not found",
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
