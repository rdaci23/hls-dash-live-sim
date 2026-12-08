const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const mcpEntry = path.join(root, "dist", "mcp.js");
const cliEntry = path.join(root, "dist", "cli.js");

function createStdioClient(scriptArgs, { useContentLength = false } = {}) {
  const child = spawn(process.execPath, scriptArgs, {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  let rawOut = Buffer.alloc(0);
  let stderrText = "";

  child.stderr.on("data", chunk => {
    stderrText += chunk.toString("utf8");
  });

  child.stdout.on("data", chunk => {
    rawOut = Buffer.concat([rawOut, chunk]);

    while (rawOut.length > 0) {
      const str = rawOut.toString("utf8");
      if (str.startsWith("Content-Length:")) {
        const sep = rawOut.indexOf("\r\n\r\n");
        if (sep === -1) break;
        const hdr = rawOut.subarray(0, sep).toString("utf8");
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        const len = m ? Number.parseInt(m[1], 10) : 0;
        if (rawOut.length < sep + 4 + len) break;
        const body = rawOut.subarray(sep + 4, sep + 4 + len).toString("utf8");
        rawOut = rawOut.subarray(sep + 4 + len);
        const msg = JSON.parse(body);
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      } else {
        const nl = rawOut.indexOf("\n");
        if (nl === -1) break;
        const line = rawOut.subarray(0, nl).toString("utf8").trim();
        rawOut = rawOut.subarray(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
    }
  });

  const sendRaw = payload => {
    const json = typeof payload === "string" ? payload : JSON.stringify(payload);
    if (useContentLength) {
      child.stdin.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      child.stdin.write(`${json}\n`);
    }
  };

  const request = (msg, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(msg.id);
        reject(new Error(`Timed out waiting for JSON-RPC response id=${msg.id}; stderr=${stderrText}`));
      }, timeoutMs);
      pending.set(msg.id, {
        resolve: res => {
          clearTimeout(timer);
          resolve(res);
        },
      });
      sendRaw(msg);
    });

  const close = () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("MCP server process failed to exit after stdin end"));
      }, 6000);
      child.once("exit", code => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.end();
    });

  return {
    child,
    sendRaw,
    request,
    close,
    getStderr: () => stderrText,
  };
}

function parseToolJson(response) {
  assert.ok(response && response.result, `Expected MCP result, got: ${JSON.stringify(response)}`);
  assert.notEqual(response.result.isError, true, `Unexpected MCP tool error: ${response.result.content?.[0]?.text}`);
  const text = response.result.content[0].text;
  assert.ok(!/Bearer\s+[A-Za-z0-9._-]+/i.test(text), "MCP response must never leak Bearer tokens");
  return JSON.parse(text);
}

test("MCP server exposes all 12 tools with complete MCP ToolAnnotations and protocol handling", async () => {
  const { MCP_TOOLS, createMcpServer } = require("../dist/index.js");
  assert.equal(MCP_TOOLS.length, 12);

  for (const tool of MCP_TOOLS) {
    assert.ok(tool.name && tool.description.length > 10);
    assert.ok(tool.inputSchema && tool.inputSchema.type === "object");
    assert.ok(tool.annotations, `Missing annotations on tool ${tool.name}`);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", `${tool.name}.readOnlyHint`);
    assert.equal(typeof tool.annotations.destructiveHint, "boolean", `${tool.name}.destructiveHint`);
    assert.equal(typeof tool.annotations.idempotentHint, "boolean", `${tool.name}.idempotentHint`);
    assert.equal(typeof tool.annotations.openWorldHint, "boolean", `${tool.name}.openWorldHint`);
  }

  const server = createMcpServer();
  try {
    const init = await server.processRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "hls-dash-live-sim");

    const fallbackInit = await server.processRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    assert.equal(fallbackInit.result.protocolVersion, "2025-03-26");

    const notif = await server.processRequest({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif, null);

    const ping = await server.processRequest({ jsonrpc: "2.0", id: 3, method: "ping" });
    assert.deepEqual(ping.result, {});

    const list = await server.processRequest({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    assert.equal(list.result.tools.length, 12);

    const unknownTool = await server.processRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    assert.equal(unknownTool.result.isError, true);
    assert.match(unknownTool.result.content[0].text, /Unknown MCP tool/);

    const unknownMethod = await server.processRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "resources/unknown",
    });
    assert.equal(unknownMethod.error.code, -32601);
  } finally {
    await server.closeAll();
  }
});

test("MCP Content-Length stdio server executes all 12 tools end-to-end against managed HLS simulator", { timeout: 30000 }, async t => {
  const client = createStdioClient([mcpEntry], { useContentLength: true });
  t.after(async () => {
    if (client.child.exitCode === null) await client.close();
  });

  const init = await client.request({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(init.result.serverInfo.name, "hls-dash-live-sim");
  client.sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

  // 1. list_manifest_templates
  const templates = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_manifest_templates", arguments: {} },
    }),
  );
  assert.ok(templates.count >= 6);
  assert.ok(templates.templates.some(entry => entry.name === "ladder"));

  // 2. start_simulator (default HLS fMP4)
  const started = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "start_simulator",
        arguments: { protocol: "hls", fixture: "default", segmentFormat: "fmp4" },
      },
    }),
  );
  assert.ok(started.managedSessionId.startsWith("sim-"));
  assert.equal(started.protocol, "hls");
  assert.ok(started.url.startsWith("http://127.0.0.1:"));
  assert.equal(started.controlToken, undefined, "controlToken must never be returned over MCP");
  const managedSessionId = started.managedSessionId;

  // 3. get_session_status
  const status = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_session_status", arguments: { managedSessionId } },
    }),
  );
  assert.equal(status.sessionId, started.sessionId);
  assert.equal(status.control.available, true);
  assert.match(status.note, /verify player playback recovery separately/i);

  // 4. list_session_catalog
  const catalog = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "list_session_catalog",
        arguments: { managedSessionId, search: "manifest", includeUnavailable: false },
      },
    }),
  );
  assert.ok(catalog.playlists.length >= 2);
  assert.ok(catalog.presets.some(p => p.id === "next-manifest-retry"));

  // 5. preview_manifest (root & video:0)
  const rootManifest = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "preview_manifest", arguments: { managedSessionId } },
    }),
  );
  assert.match(rootManifest.text, /^#EXTM3U/);

  const videoManifest = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "preview_manifest", arguments: { managedSessionId, playlist: "video:0" } },
    }),
  );
  assert.match(videoManifest.text, /#EXT-X-MEDIA-SEQUENCE:/);

  // 6. apply_manual_faults
  const applied = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "apply_manual_faults",
        arguments: { managedSessionId, bandwidthKbps: 600, latencyMs: 15 },
      },
    }),
  );
  assert.equal(applied.mode, "manual");
  assert.equal(applied.settings.network.bandwidthKbps, 600);
  assert.equal(applied.settings.segment.latencyMs, 15);

  // 7. inject_fault (segment.missing -> real HTTP fetch sees 404 then 200)
  const injected = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "inject_fault",
        arguments: { managedSessionId, type: "segment.missing" },
      },
    }),
  );
  assert.equal(injected.settings.segment.missing, "once");

  const firstMediaLine = videoManifest.text
    .split(/\r?\n/)
    .find(line => line && !line.startsWith("#"));
  const mediaUrl = new URL(firstMediaLine, videoManifest.url).href;
  const firstFetch = await fetch(mediaUrl);
  assert.equal(firstFetch.status, 404);
  const retryFetch = await fetch(mediaUrl);
  assert.equal(retryFetch.status, 200);

  // 8. clear_manual_faults
  const cleared = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "clear_manual_faults", arguments: { managedSessionId } },
    }),
  );
  assert.equal(cleared.settings.network.bandwidthKbps, 0);
  assert.equal(cleared.settings.segment.latencyMs, 0);

  // 9. run_scenario (next-manifest-retry)
  const scenarioStarted = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "run_scenario",
        arguments: { managedSessionId, presetId: "next-manifest-retry", wait: false },
      },
    }),
  );
  assert.equal(scenarioStarted.mode, "scenario");
  assert.equal(scenarioStarted.scenarioRun.presetId, "next-manifest-retry");

  // 10. stop_scenario
  const scenarioStopped = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "stop_scenario", arguments: { managedSessionId } },
    }),
  );
  assert.equal(scenarioStopped.scenarioRun.state, "idle");
  assert.ok(scenarioStopped.revision > scenarioStarted.revision);

  // 11. get_session_diagnostics (with evidence)
  const diag = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "get_session_diagnostics",
        arguments: { managedSessionId, maxLines: 50, includeEvidence: true },
      },
    }),
  );
  assert.equal(diag.sessionId, started.sessionId);
  assert.ok(diag.returnedLines > 0);
  assert.ok(diag.evidence && Array.isArray(diag.evidence.previousTests));

  // 12. stop_simulator
  const stopped = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "stop_simulator", arguments: { managedSessionId } },
    }),
  );
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.remaining, 0);

  await assert.rejects(() => fetch(started.origin + "/health"));

  const exitCode = await client.close();
  assert.equal(exitCode, 0);
});

test("CLI `mcp` newline-framed stdio starts DASH tracks fixture and auto-cleans owned simulators on stdin close", { timeout: 25000 }, async t => {
  const client = createStdioClient([cliEntry, "mcp"], { useContentLength: false });
  t.after(async () => {
    if (client.child.exitCode === null) await client.close();
  });

  const ping = await client.request({ jsonrpc: "2.0", id: 20, method: "ping" });
  assert.deepEqual(ping.result, {});

  const startedDash = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "start_simulator",
        arguments: { protocol: "dash", fixture: "tracks", videoRenditions: 2 },
      },
    }),
  );
  assert.equal(startedDash.protocol, "dash");
  assert.equal(startedDash.fixture, "tracks");

  const mpdPreview = parseToolJson(
    await client.request({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "preview_manifest",
        arguments: { managedSessionId: startedDash.managedSessionId },
      },
    }),
  );
  assert.match(mpdPreview.text, /<MPD\b/);

  // Close stdin WITHOUT calling stop_simulator; MCP server must clean up the owned DASH simulator cleanly.
  const exitCode = await client.close();
  assert.equal(exitCode, 0);
  await assert.rejects(() => fetch(startedDash.origin + "/health"));
});
