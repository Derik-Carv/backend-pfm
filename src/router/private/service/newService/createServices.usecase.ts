import { allRoles } from "@/lib/roles.list";
import { hasTenantAccess } from "@/lib/tenant";
import { UsersRepository } from "@/database/tables/users/users.repository";
import { RoleRepository } from "@/database/tables/roles/roles.repository";
import { ServicesRepository } from "@/database/tables/services/services.repository";
import { StatusServiceRepository } from "@/database/tables/statusService/statusService.repository";
import { BundledRepository } from "@/database/tables/bundled/bundled.repository";
import { ClientRepository } from "@/database/tables/clients/clients.repository";
import type { ServiceCreateInput } from "../myServicesList.schemas";

export async function usecaseCreateService(
    userId: string,
    data: ServiceCreateInput,
    activeCompanyId?: string,
    accessibleCompanyIds?: string[],
    effectiveRole?: string,
) {
    const allowedRoles = [
        allRoles.administrator,
        allRoles.company_admin,
        allRoles.manager,
        allRoles.finance,
    ];

    const userData = new UsersRepository();
    const roleData = new RoleRepository();
    const clientData = new ClientRepository();
    const statusData = new StatusServiceRepository();
    const servicesData = new ServicesRepository();
    const bundled = new BundledRepository();

    const user = await userData.findId(userId);
    if (!user) {
        throw new Error("USER_NOT_FOUND");
    }

    const userRole = await roleData.findById(user.roleId);

    if (!userRole) {
        throw new Error("ROLE_NOT_FOUND");
    }

    const roleCheck = allowedRoles.includes(effectiveRole ?? userRole.name);

    if (!roleCheck) {
        throw new Error("ROLE_ACESS_DENIED");
    }

    const validClient = await clientData.findById(data.clientId);

    if (
        !validClient ||
        !hasTenantAccess(validClient.companyId, accessibleCompanyIds)
    ) {
        throw new Error("CLIENT_NOT_FOUND");
    }

    const defaultStatus = await statusData.findName("Fila");

    if (!data.statusServiceId) {
        if (!defaultStatus) {
            throw new Error("STATUS_SERVICE_NOT_FOUND");
        }
        data.statusServiceId = defaultStatus.id;
    }

    if (!data.statusServiceId) {
        throw new Error("STATUS_SERVICE_NOT_FOUND");
    }

    const targetCompanyId = validClient.companyId ?? activeCompanyId;
    const newService = await servicesData.create({
        serviceName: data.serviceName,
        price: data.price,
        initialDate: data.initialDate,
        finishDate: data.finishDate ?? null,
        clientId: data.clientId,
        details: data.details,
        statusServiceId: data.statusServiceId,
        ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
    });

    if (!newService) throw new Error("SERVICE_NOT_FOUND");

    if (user) {
        const newBundled = await bundled.create({
            userId: user.id,
            serviceBundledId: newService.id,
            serviceNameBundled: newService.serviceName,
            priceBundled: newService.price,
            clientIdBundled: newService.clientId,
            initialDateBundled: newService.initialDate,
            finishDateBundled: newService.finishDate,
        });
        if (!newBundled) {
            throw new Error("BUNDLED_CREATION_FAILED");
        }
    }

    return newService;
}
