import { allRoles } from "@/lib/roles.list";
import { UsersRepository } from "@/database/tables/users/users.repository";
import { RoleRepository } from "@/database/tables/roles/roles.repository";
import { ServicesRepository } from "@/database/tables/services/services.repository";
import { BundledRepository } from "@/database/tables/bundled/bundled.repository";

export async function usecaseMyServicesList(
    userId: string,
    clientId?: string,
    companyIds?: string[],
    effectiveRole?: string,
) {
    const userData = new UsersRepository();
    const roleData = new RoleRepository();
    const servicesData = new ServicesRepository();
    const bundledData = new BundledRepository();

    const user = await userData.findId(userId);
    if (!user) {
        throw new Error("USER_NOT_FOUND");
    }

    const userRole = await roleData.findById(user.roleId);
    if (!userRole) {
        throw new Error("ROLE_NOT_FOUND");
    }

    if ((effectiveRole ?? userRole.name) === allRoles.colaborator) {
        const userBundles = await bundledData.findByUserId(userId);

        const serviceIds = [
            ...new Set(userBundles.map((item) => item.serviceBundledId)),
        ];

        if (!serviceIds || serviceIds.length === 0) {
            return { list: [] };
        }

        if (companyIds !== undefined && companyIds.length === 0) {
            return { list: [] };
        }

        const services = await Promise.all(
            serviceIds.map((id) => servicesData.findId(id)),
        );

        const serviceList = services.filter(
            (s): s is NonNullable<typeof s> =>
                Boolean(s) &&
                s.active &&
                (!companyIds ||
                    (s.companyId !== null && companyIds.includes(s.companyId))) &&
                (!clientId || s.clientId === clientId),
        );

        return { list: serviceList };
    }

    const services = clientId
        ? await servicesData.findActiveByClient(clientId, companyIds)
        : await servicesData.findActives(companyIds);

    return { list: services ?? [] };
}
