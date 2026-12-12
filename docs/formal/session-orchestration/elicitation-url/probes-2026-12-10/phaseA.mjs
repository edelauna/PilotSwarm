import { CopilotClient, cfg, log } from "./common.mjs";
import { writeFileSync } from "node:fs";
const client = new CopilotClient();
const session = await client.createSession(cfg(async (ctx) => { log("A.handler", ctx); await new Promise(() => {}); }));
session.on((e) => { if (/elicitation|tool\.execution/.test(e.type)) log("A.event." + e.type, e.data); });
writeFileSync(process.argv[2], session.sessionId);
session.send({ prompt: "Call the tool needs_auth from the probe-mock MCP server now. Then say what happened." }).catch((e) => log("A.err", String(e)));
await new Promise(() => {});
