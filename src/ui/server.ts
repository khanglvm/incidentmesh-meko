import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, loadSampleIncidents, resolveIncident, seedKnowledgeBase } from "../agents/orchestrator.js";
import { auditIncidentFromMeko } from "../audit/trace-auditor.js";
import { runBenchmark } from "../benchmark/runner.js";
import { loadConfig } from "../config.js";
import { MekoMcpClient } from "../meko/client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML = path.join(__dirname, "public/index.html");

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export async function startDashboardServer(port = 4173): Promise<http.Server> {
  const config = loadConfig();
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = fs.readFileSync(PUBLIC_HTML, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        const dp = await meko.getOrCreateDatapack(config.datapackName);
        const incidentId = url.searchParams.get("incident") ?? undefined;
        const audit = await auditIncidentFromMeko(meko, dp.datapack_id, config.datapackName, incidentId);
        const benchPath = path.join(REPO_ROOT, "benchmarks/latest-benchmark.json");
        const benchmark = fs.existsSync(benchPath) ? JSON.parse(fs.readFileSync(benchPath, "utf8")) : null;
        sendJson(res, 200, {
          mekoWebUrl: config.mekoWebUrl,
          mekoMcpUrl: config.mekoMcpUrl,
          llmProvider: config.llmProvider,
          incidents: loadSampleIncidents(),
          audit,
          benchmark,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/run-benchmark") {
        const summary = await runBenchmark(meko, config, {
          datapackName: `${config.datapackName}-ui-${Date.now()}`,
          cleanup: false,
          writeReport: true,
        });
        sendJson(res, 200, summary);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/resolve") {
        const incidentId = url.searchParams.get("incident") ?? "INC-101";
        const incident = loadSampleIncidents().find((i) => i.id === incidentId);
        if (!incident) {
          sendJson(res, 404, { error: `Unknown incident ${incidentId}` });
          return;
        }
        const dp = await meko.getOrCreateDatapack(config.datapackName);
        await seedKnowledgeBase(meko, dp.datapack_id);
        const result = await resolveIncident(meko, config, dp.datapack_id, incident, {
          sessionTag: `dashboard-${Date.now()}`,
        });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });

  console.log(`IncidentMesh Trace Inspector running at http://127.0.0.1:${port}`);
  console.log(`Connected to Meko MCP at ${config.mekoMcpUrl} (datapack: ${config.datapackName})`);
  return server;
}
