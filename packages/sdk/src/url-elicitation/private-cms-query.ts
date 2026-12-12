import type { Pool, PoolClient } from 'pg';
/** Bounded private CMS I/O; destroy a connection on errors so writes cannot apply after timeout. */
export async function boundedPrivateCmsQuery(pool: Pool, text: string, values: unknown[]): Promise<{ rows: Array<{ value: unknown }> }> {
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let client: PoolClient;
    try {
        client = await Promise.race([
            pool.connect().then(connection => {
                if (expired) { connection.release(); throw new Error('secret_connection_deadline'); }
                return connection;
            }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => { expired = true; reject(new Error('secret_connection_deadline')); }, 5_000);
            }),
        ]);
    } finally { if (timer) clearTimeout(timer); }
    const bounded = (sql: string, parameters: unknown[] = []) => {
        const query = { text: sql, values: parameters, query_timeout: 6_000 };
        return client.query(query);
    };
    try {
        await bounded("BEGIN; SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '5s'");
        const result = await bounded(text, values);
        await bounded('COMMIT');
        client.release(); return result;
    } catch (error) {
        // Destroy the socket to roll back abandoned writes; do not leave a query queued after its deadline.
        client.release(error instanceof Error ? error : new Error('secret_query_failure'));
        throw error;
    }
}
