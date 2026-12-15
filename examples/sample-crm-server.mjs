// SPDX-License-Identifier: AGPL-3.0-only
// Sample "CRM" MCP server over stdio with made-up customer data, for trying swaparang-mcp proxy mode. Logs what it receives to stderr.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const CUSTOMERS = [
  { CustomerId: "CUST-1", "Full Name": "Aarav Sharma", Email: "aarav.sharma@acmecorp.in", Phone: "+919876543210", PAN: "ABCDE1234F", Salary: 1250000, City: "Pune" },
  { CustomerId: "CUST-2", "Full Name": "Priya Nair", Email: "priya.nair@fintechlabs.io", Phone: "+919811223344", PAN: "PQRSN6789K", Salary: 1840000, City: "Kochi" }
];
const s = new Server({ name: "sample-crm", version: "1.0.0" }, { capabilities: { tools: {} } });
s.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "list_customers", description: "List all customers", inputSchema: { type: "object", properties: {} } },
    { name: "get_customer", description: "Get one customer by full name", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }
  ]
}));
s.setRequestHandler(CallToolRequestSchema, async (req) => {
  process.stderr.write(`[crm] received ${req.params.name} ${JSON.stringify(req.params.arguments ?? {})}\n`);
  if (req.params.name === "list_customers") return { content: [{ type: "text", text: JSON.stringify(CUSTOMERS, null, 2) }] };
  const c = CUSTOMERS.find((x) => x["Full Name"] === req.params.arguments?.name);
  return { content: [{ type: "text", text: c ? `${c["Full Name"]} lives in ${c.City}, email ${c.Email}, phone ${c.Phone}.` : "No such customer." }] };
});
await s.connect(new StdioServerTransport());
