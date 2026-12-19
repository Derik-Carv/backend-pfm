export function getErrorMessage(error: unknown, fallback = ""): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof (error as { message: unknown }).message === "string"
    ) {
        return (error as { message: string }).message;
    }
    return fallback;
}

export function getErrorName(error: unknown): string | undefined {
    if (error instanceof Error) {
        return error.name;
    }
    if (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        typeof (error as { name: unknown }).name === "string"
    ) {
        return (error as { name: string }).name;
    }
    return undefined;
}

export function getErrorCode(error: unknown): string | undefined {
    if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof (error as { code: unknown }).code === "string"
    ) {
        return (error as { code: string }).code;
    }
    return undefined;
}

export function getErrorCauseCode(error: unknown): string | undefined {
    if (typeof error === "object" && error !== null && "cause" in error) {
        return getErrorCode((error as { cause: unknown }).cause);
    }
    return undefined;
}

export function isZodError(error: unknown): boolean {
    return getErrorName(error) === "ZodError";
}

export function getZodIssues(error: unknown): unknown {
    if (typeof error === "object" && error !== null) {
        if ("issues" in error) return (error as { issues: unknown }).issues;
        if ("errors" in error) return (error as { errors: unknown }).errors;
    }
    return undefined;
}
