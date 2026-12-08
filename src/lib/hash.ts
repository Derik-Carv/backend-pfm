/**
 * Creates a FIFO async semaphore to bound concurrent CPU/memory-heavy operations
 * (such as Argon2id hashing) inside tight container memory limits.
 */
export function createAsyncSemaphore(maxConcurrency: number) {
    const limit = Math.max(
        1,
        Math.floor(Number.isFinite(maxConcurrency) ? maxConcurrency : 1),
    );
    let active = 0;
    const queue: Array<() => void> = [];

    const acquire = async (): Promise<void> => {
        if (active < limit) {
            active += 1;
            return;
        }
        await new Promise<void>((resolve) => {
            queue.push(resolve);
        });
        active += 1;
    };

    const release = (): void => {
        active = Math.max(0, active - 1);
        const next = queue.shift();
        if (next) {
            next();
        }
    };

    return {
        async run<T>(fn: () => Promise<T>): Promise<T> {
            await acquire();
            try {
                return await fn();
            } finally {
                release();
            }
        },
    };
}

const parsedConcurrency = Number.parseInt(
    process.env.ARGON2_MAX_CONCURRENCY ?? "2",
    10,
);
const argon2Concurrency = Math.min(
    4,
    Math.max(1, Number.isFinite(parsedConcurrency) ? parsedConcurrency : 2),
);
const argon2Semaphore = createAsyncSemaphore(argon2Concurrency);

export async function hashPassword(password: string): Promise<string> {
    return argon2Semaphore.run(() =>
        Bun.password.hash(password, {
            algorithm: "argon2id",
            memoryCost: 65536,
            timeCost: 3,
        }),
    );
}

export async function verifyPassword(
    password: string,
    hashedPassword: string,
): Promise<boolean> {
    return argon2Semaphore.run(() =>
        Bun.password.verify(password, hashedPassword),
    );
}
