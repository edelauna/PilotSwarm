import { PgSessionCatalogProvider } from '../../dist/index.js';
import { UrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
const catalog = await PgSessionCatalogProvider.create(process.env.PS_TEST_DATABASE_URL, process.argv[2]);
try {
    await catalog.initialize();
    const keys = new UrlElicitationKeyring('old', { old: Buffer.alloc(32, 23).toString('base64') });
    const filter = await catalog.urlResultRedactions.loadFilter(JSON.parse(process.argv[3]), keys);
    process.stdout.write(JSON.stringify({ reflected: await filter.sanitize('prefix EXPIRED_TOKEN suffix'), receipt: await filter.sanitize('Receipt R-4567') }));
} finally { await catalog.close(); }
