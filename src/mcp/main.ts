import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { existsSync } from 'node:fs';
import { config } from '../core/config.js';
import { CircuitBreaker } from '../engine/service.js';
import { EvidenceStore } from '../evidence/store.js';
import { Signer } from '../signer/signer.js';
import { createMcpServer } from './server.js';

// stdout is the MCP protocol channel: log to stderr only, and never log env values or key paths.
const allowExecute = process.env.PFCB_MCP_ALLOW_EXECUTE === '1';
let signer: Signer | null = null;
if (allowExecute) {
  try {
    if (existsSync(config.signerPath) && existsSync(config.vaultPath)) signer = new Signer();
    else console.error('[pfcb-mcp] execution enabled but no signer keys are configured; approved trades will not settle');
  } catch {
    console.error('[pfcb-mcp] signer could not be loaded; approved trades will not settle');
  }
}

const breaker = new CircuitBreaker(new EvidenceStore(), signer);
const server = createMcpServer({ breaker, allowExecute });
await server.connect(new StdioServerTransport());
console.error(`[pfcb-mcp] ready (execute ${allowExecute ? 'enabled' : 'disabled'})`);
