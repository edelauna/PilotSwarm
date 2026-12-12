import { PgSessionCatalogProvider } from '../../dist/index.js';
import { FilteredControlledOperation } from '../../dist/url-elicitation/controlled-operation.js';
import { UrlElicitationKeyring } from '../../dist/url-elicitation/secrets.js';
import { AuthorizationUrlPolicy } from '../../dist/url-elicitation/url-policy.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const catalog = await PgSessionCatalogProvider.create(process.env.PS_TEST_DATABASE_URL, process.argv[2]);
try {
    await catalog.initialize();
    const operation = new FilteredControlledOperation({ binding: JSON.parse(process.argv[3]), invocation: JSON.parse(process.argv[4]), requiredIds: ['auth-1', 'auth-2'], serverIdentityDigest: process.argv[6],
        keys: new UrlElicitationKeyring('fixture', { fixture: Buffer.alloc(32, 27).toString('base64') }), redactions: catalog.urlResultRedactions,
        urlPolicy: new AuthorizationUrlPolicy('fixture', ['auth.example.test']),
        currentServer: () => ({ serverKey: 'fixture', endpoint: 'https://fixture.example.test/mcp', tools: ['protected_write'], headers: { Authorization: 'Bearer ROTATED_SECRET' } }),
        transportFactory: (_url, headers, fetch) => new StreamableHTTPClientTransport(new URL(process.argv[5]), { fetch, requestInit: { headers } }),
    });
    process.stdout.write(JSON.stringify(await operation.resolve()));
} finally { await catalog.close(); }
