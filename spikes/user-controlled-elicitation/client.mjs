// Own the SQLite client in a separate process so process exit releases every native database handle.
import { createRequire } from 'node:module';
const { Client, SqliteProvider } = createRequire(import.meta.url)('duroxide');
const client = new Client(await SqliteProvider.open(process.argv[2]));

process.on('message', async ({ id, method, args }) => {
    try {
        const result = await client[method](...args);
        process.send({ id, result });
    } catch (error) {
        process.send({ id, error: error.message });
    }
});
process.send({ ready: true });
