#!/usr/bin/env node
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  SessionControlClient,
  type ManualFlagsPatch,
  type MutationPinOptions,
} from "./support-tools/control-client.js";
import { startHlsim, type HlsSession } from "./support-tools/hls-sim-runner.js";
import type { FaultMode } from "./support-tools/live-stream-fault-config.js";
import { portNumber } from "./support-tools/safe-http.js";
import { listTemplates } from "./support-tools/stream-templates.js";
import { startTrackFixture } from "./support-tools/track-fixture-session.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: McpToolAnnotations;
  inputSchema: Record<string, unknown>;
}

interface ManagedSimulatorSession {
  managedSessionId: string;
  sessionId: string;
  protocol: "hls" | "dash";
  fixture: "default" | "tracks";
  url: string;
  origin: string;
  port: number;
  controlToken: string;
  tempDir: string;
  session: HlsSession;
  startedAt: string;
}

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const BOUNDARY_NOTE =
  "Simulator results describe HTTP/transport fault delivery and matching simulator-side assertions only; verify player playback recovery separately.";

const TARGET_PROPERTIES: Record<string, unknown> = {
  managedSessionId: {
    type: "string",
    description: "ID returned by start_simulator for a simulator owned by this MCP session",
  },
  url: {
    type: "string",
    description: "Target simulator HTTP(S) origin or manifest URL (if not using managedSessionId or sessionFile)",
  },
  sessionFile: {
    type: "string",
    description: "Path to a --session-file JSON created by hls-dash-live-sim livesim",
  },
  sessionId: {
    type: "string",
    description: "Optional simulator session UUID pin to prevent accidental cross-session control",
  },
  caCert: {
    type: "string",
    description: "Optional local CA certificate path when connecting to an --http2 HTTPS simulator",
  },
};

function packageVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
  } catch {
    return "0.5.0";
  }
}

async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a free loopback port")));
        return;
      }
      const allocated = address.port;
      server.close(err => {
        if (err) reject(err);
        else resolve(allocated);
      });
    });
  });
}

function redactErrorMessage(err: unknown, secrets: string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  let safe = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      safe = safe.split(secret).join("[redacted]");
    }
  }
  return safe.replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]").slice(0, 512) || "MCP tool error";
}

function parsePin(args: Record<string, unknown>): MutationPinOptions | undefined {
  const revision = args.revision !== undefined ? Number(args.revision) : undefined;
  const runId = typeof args.runId === "string" && args.runId ? args.runId : undefined;
  if (revision === undefined && runId === undefined) return undefined;
  if (revision !== undefined && !Number.isSafeInteger(revision)) {
    throw new Error("revision must be a safe integer");
  }
  return { revision, runId };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_manifest_templates",
    description:
      "List predefined (and workspace-saved) HLS/DASH live stream templates including bitrate ladders, window sizes, segment formats, and low-latency flags.",
    annotations: {
      title: "List Manifest Templates",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "start_simulator",
    description:
      "Start an owned localhost (127.0.0.1) HLS or Node-only DASH (tracks fixture) live simulator on an isolated port with an ephemeral in-memory control token. Automatically cleaned up when stopped or when the MCP session closes.",
    annotations: {
      title: "Start Managed Live Simulator",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        protocol: {
          type: "string",
          enum: ["hls", "dash"],
          default: "hls",
          description: "Stream protocol: hls (Node generated HLS or tracks fixture) or dash (Node-only tracks fixture)",
        },
        fixture: {
          type: "string",
          enum: ["default", "tracks"],
          default: "default",
          description:
            "Use 'tracks' for multi-rendition fMP4 + alternate audio + WebVTT/wvtt captions (always used for Node-only DASH)",
        },
        mode: {
          type: "string",
          enum: ["live", "event", "vod"],
          default: "live",
          description: "Playlist/stream presentation mode",
        },
        segmentFormat: {
          type: "string",
          enum: ["fmp4", "ts"],
          default: "fmp4",
          description: "HLS media container format for default HLS fixture",
        },
        lowLatency: {
          type: "boolean",
          default: false,
          description: "Enable LL-HLS parts, preload hints and blocking playlist reload (default HLS fixture)",
        },
        videoRenditions: {
          type: "number",
          enum: [2, 3],
          default: 2,
          description: "Video rendition count when fixture is 'tracks'",
        },
        windowSegments: {
          type: "number",
          default: 6,
          description: "Sliding live window segment count",
        },
        adBreakSegments: {
          type: "number",
          description: "Optional HLS ad pod segment count inserted after each content loop (switches to TS)",
        },
        port: {
          type: "number",
          description: "Optional loopback TCP port; defaults to an OS-assigned free port",
        },
      },
    },
  },
  {
    name: "stop_simulator",
    description:
      "Stop an owned simulator started by start_simulator (by managedSessionId, or all owned simulators when all=true) and remove its isolated temporary fault-config directory. Never stops unowned processes.",
    annotations: {
      title: "Stop Managed Live Simulator",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        managedSessionId: {
          type: "string",
          description: "ID returned by start_simulator",
        },
        all: {
          type: "boolean",
          default: false,
          description: "Stop all simulators owned by this MCP server instance",
        },
      },
    },
  },
  {
    name: "get_session_status",
    description:
      "Inertly inspect simulator health, sessionId, revision, active control mode, manual fault settings, and scenario run state without triggering faults.",
    annotations: {
      title: "Get Simulator Session Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
      },
    },
  },
  {
    name: "list_session_catalog",
    description:
      "Inertly discover advertised HLS/DASH playlists (without fetching media/init/keys) and list compatible deterministic fault scenario presets.",
    annotations: {
      title: "List Session Scenario Catalog",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
        discover: {
          type: "boolean",
          default: true,
          description: "Perform inert baseline playlist discovery before listing presets",
        },
        includeUnavailable: {
          type: "boolean",
          default: false,
          description: "Include presets whose prerequisites are not met by this stream",
        },
        search: {
          type: "string",
          description: "Optional case-insensitive filter on preset id, title, or description",
        },
      },
    },
  },
  {
    name: "preview_manifest",
    description:
      "Fetch an inert baseline HLS (.m3u8) or MPEG-DASH (.mpd) manifest preview using X-Sim-Manifest-Preview without consuming one-shot faults or seeding freezes.",
    annotations: {
      title: "Preview Baseline Manifest",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
        playlist: {
          type: "string",
          description: "Optional playlist selector (root, video:0, audio:0, text:0, or discovered URL)",
        },
      },
    },
  },
  {
    name: "apply_manual_faults",
    description:
      "Apply manual segment/network/manifest/DRM fault settings to a connected simulator session (switches to manual mode automatically when ensureManualMode is true).",
    annotations: {
      title: "Apply Manual Fault Settings",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
        ensureManualMode: {
          type: "boolean",
          default: true,
          description: "Automatically switch the session into manual mode before applying settings",
        },
        missing: { type: "string", enum: ["off", "once", "always"] },
        forbidden: { type: "string", enum: ["off", "once", "always"] },
        malformed: { type: "string", enum: ["off", "once", "always"] },
        latencyMs: { type: "number", description: "Fixed response delay in milliseconds" },
        bandwidthKbps: { type: "number", description: "Shared media bandwidth ceiling in kbps (0 disables)" },
        jitterMs: { type: "number", description: "Additional random response jitter ceiling in milliseconds" },
        freeze: { type: "string", enum: ["off", "always"], description: "Freeze live manifest advancement" },
        keyFailure: { type: "string", enum: ["off", "once", "always"] },
        keyMismatch: { type: "string", enum: ["off", "once", "always"] },
        revision: { type: "number", description: "Optional optimistic concurrency revision pin" },
      },
    },
  },
  {
    name: "inject_fault",
    description:
      "Arm a single one-shot manual fault (e.g. segment.missing, segment.forbidden, segment.malformed, segment.latencySpike, segment.latencyReset, drm.licenseFailure, drm.keyRotationMismatch) on the next matching request.",
    annotations: {
      title: "Inject One-Shot Fault",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["type"],
      properties: {
        ...TARGET_PROPERTIES,
        type: {
          type: "string",
          enum: [
            "segment.missing",
            "segment.forbidden",
            "segment.malformed",
            "segment.latencySpike",
            "segment.latencyReset",
            "drm.licenseFailure",
            "drm.keyRotationMismatch",
          ],
          description: "One-shot fault injection type",
        },
        value: {
          type: "number",
          description: "Delay in milliseconds (required only for segment.latencySpike)",
        },
        ensureManualMode: {
          type: "boolean",
          default: true,
          description: "Automatically switch the session into manual mode before injecting",
        },
        revision: { type: "number", description: "Optional optimistic concurrency revision pin" },
      },
    },
  },
  {
    name: "clear_manual_faults",
    description:
      "Restore all-off manual fault settings and cancel affected in-flight manual fault work for the connected session while retaining recorded evidence.",
    annotations: {
      title: "Clear Manual Faults",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
        revision: { type: "number", description: "Optional optimistic concurrency revision pin" },
      },
    },
  },
  {
    name: "run_scenario",
    description:
      "Switch the connected simulator into scenario mode, arm and start a deterministic fault preset (presetId), and optionally wait for a terminal simulator outcome. Simulator HTTP outcomes remain distinct from player playback recovery.",
    annotations: {
      title: "Run Deterministic Fault Scenario",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["presetId"],
      properties: {
        ...TARGET_PROPERTIES,
        presetId: {
          type: "string",
          description: "Preset ID from list_session_catalog (e.g. next-manifest-retry, next-video-retry)",
        },
        discover: {
          type: "boolean",
          default: true,
          description: "Perform inert playlist discovery before arming the preset",
        },
        wait: {
          type: "boolean",
          default: false,
          description: "Wait until the simulator reaches a terminal outcome (passed/failed/incomplete/stopped) or times out",
        },
        timeoutMs: {
          type: "number",
          default: 30000,
          description: "Maximum wait duration in milliseconds when wait=true",
        },
        pollIntervalMs: {
          type: "number",
          default: 250,
          description: "Polling interval in milliseconds when wait=true",
        },
      },
    },
  },
  {
    name: "stop_scenario",
    description:
      "Stop an active or armed scenario run on the connected simulator session while retaining collected evidence and leaving stream clocks running.",
    annotations: {
      title: "Stop Active Scenario",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
        revision: { type: "number", description: "Optional optimistic concurrency revision pin" },
        runId: { type: "string", description: "Optional optimistic concurrency scenario runId pin" },
      },
    },
  },
  {
    name: "get_session_diagnostics",
    description:
      "Retrieve bounded, redacted simulator JSONL diagnostics and optionally session-control evidence (previous manual tests, scenario runs, and request/fault observations).",
    annotations: {
      title: "Get Redacted Session Diagnostics",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPERTIES,
        maxLines: {
          type: "number",
          default: 100,
          description: "Maximum trailing diagnostic JSONL records to return (1-500)",
        },
        includeEvidence: {
          type: "boolean",
          default: false,
          description: "Include the structured /session-control/evidence report alongside diagnostics",
        },
      },
    },
  },
];

export interface McpServerInstance {
  readonly tools: McpToolDefinition[];
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  processRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null>;
  listManagedSimulators(): Array<Omit<ManagedSimulatorSession, "controlToken" | "session" | "tempDir">>;
  closeAll(): Promise<void>;
}

export function createMcpServer(): McpServerInstance {
  const managed = new Map<string, ManagedSimulatorSession>();

  const activeSecrets = (): string[] => {
    const secrets: string[] = [];
    if (process.env.HLS_DASH_CONTROL_TOKEN) secrets.push(process.env.HLS_DASH_CONTROL_TOKEN);
    for (const entry of managed.values()) secrets.push(entry.controlToken);
    return secrets;
  };

  const resolveClient = (args: Record<string, unknown>): SessionControlClient => {
    const managedId = typeof args.managedSessionId === "string" && args.managedSessionId.trim()
      ? args.managedSessionId.trim()
      : undefined;
    if (managedId) {
      const owned = managed.get(managedId);
      if (!owned) {
        throw new Error(`Unknown managedSessionId: ${managedId}`);
      }
      return new SessionControlClient({
        url: owned.url,
        sessionId: owned.sessionId,
        token: owned.controlToken,
      });
    }
    return new SessionControlClient({
      url: typeof args.url === "string" && args.url ? args.url : undefined,
      sessionFile: typeof args.sessionFile === "string" && args.sessionFile ? args.sessionFile : undefined,
      sessionId: typeof args.sessionId === "string" && args.sessionId ? args.sessionId : undefined,
      caCert: typeof args.caCert === "string" && args.caCert ? args.caCert : undefined,
    });
  };

  const closeManaged = async (id: string): Promise<boolean> => {
    const owned = managed.get(id);
    if (!owned) return false;
    managed.delete(id);
    try {
      await owned.session.close();
    } finally {
      fs.rmSync(owned.tempDir, { recursive: true, force: true });
    }
    return true;
  };

  const closeAll = async (): Promise<void> => {
    const ids = Array.from(managed.keys());
    await Promise.allSettled(ids.map(id => closeManaged(id)));
  };

  const listManagedSimulators = () =>
    Array.from(managed.values()).map(({ controlToken: _t, session: _s, tempDir: _d, ...pub }) => pub);

  const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (name === "list_manifest_templates") {
      const templates = listTemplates();
      return {
        count: templates.length,
        templates,
      };
    }

    if (name === "start_simulator") {
      const protocol: "hls" | "dash" = args.protocol === "dash" ? "dash" : "hls";
      const fixture: "default" | "tracks" =
        protocol === "dash" || args.fixture === "tracks" ? "tracks" : "default";
      const mode = (["live", "event", "vod"].includes(String(args.mode)) ? String(args.mode) : "live") as
        | "live"
        | "event"
        | "vod";
      const port = args.port !== undefined ? portNumber(Number(args.port)) : await allocateFreeLoopbackPort();
      const windowSegments =
        args.windowSegments !== undefined ? Math.max(2, Math.floor(Number(args.windowSegments))) : 6;
      const controlToken = randomBytes(24).toString("hex");
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hls-dash-mcp-"));
      const faultConfigPath = path.join(tempDir, "faults.json");

      let session: HlsSession | undefined;
      try {
        if (fixture === "tracks") {
          const videoRenditions = Number(args.videoRenditions) === 3 ? 3 : 2;
          session = await startTrackFixture({
            protocol,
            host: "127.0.0.1",
            port,
            mode,
            windowSegments,
            videoRenditions,
            faultConfigPath,
            controlToken,
          });
        } else {
          const adBreakSegments =
            args.adBreakSegments !== undefined ? Math.max(1, Math.floor(Number(args.adBreakSegments))) : undefined;
          const segmentFormat =
            adBreakSegments !== undefined
              ? "ts"
              : args.segmentFormat === "ts"
                ? "ts"
                : "fmp4";
          session = await startHlsim({
            host: "127.0.0.1",
            port,
            mode,
            windowSegments,
            segmentFormat,
            lowLatency: Boolean(args.lowLatency),
            adBreakSegments,
            dummyContent: true,
            faultConfigPath,
            controlToken,
          });
        }

        const client = new SessionControlClient({ url: session.url, token: controlToken });
        const health = await client.health();
        const origin = new URL(session.url).origin;
        const managedSessionId = `sim-${randomUUID().slice(0, 8)}`;
        const entry: ManagedSimulatorSession = {
          managedSessionId,
          sessionId: health.sessionId,
          protocol: health.protocol,
          fixture,
          url: session.url,
          origin,
          port,
          controlToken,
          tempDir,
          session,
          startedAt: new Date().toISOString(),
        };
        managed.set(managedSessionId, entry);

        return {
          managedSessionId: entry.managedSessionId,
          sessionId: entry.sessionId,
          protocol: entry.protocol,
          fixture: entry.fixture,
          url: entry.url,
          origin: entry.origin,
          port: entry.port,
          sessionControlsAvailable: true,
          startedAt: entry.startedAt,
          note: BOUNDARY_NOTE,
        };
      } catch (err) {
        if (session) {
          await session.close().catch(() => {});
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw err;
      }
    }

    if (name === "stop_simulator") {
      if (args.all === true) {
        const stoppedIds = Array.from(managed.keys());
        await closeAll();
        return { stopped: stoppedIds, remaining: 0 };
      }
      const id = typeof args.managedSessionId === "string" ? args.managedSessionId.trim() : "";
      if (!id) {
        throw new Error("Provide managedSessionId or set all=true to stop owned simulators");
      }
      const existed = await closeManaged(id);
      return {
        managedSessionId: id,
        stopped: existed,
        remaining: managed.size,
      };
    }

    if (name === "get_session_status") {
      const client = resolveClient(args);
      const status = await client.status();
      return { ...status, note: BOUNDARY_NOTE };
    }

    if (name === "list_session_catalog") {
      const client = resolveClient(args);
      const catalog = await client.catalog({ discover: args.discover !== false });
      const includeUnavailable = Boolean(args.includeUnavailable);
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
      const presets = Array.isArray(catalog.presets)
        ? (catalog.presets as Array<Record<string, unknown>>).filter(preset => {
            if (!includeUnavailable && !preset.enabled) return false;
            if (!search) return true;
            const hay = `${preset.id ?? ""} ${preset.title ?? ""} ${preset.description ?? ""}`.toLowerCase();
            return hay.includes(search);
          })
        : [];
      return {
        ...catalog,
        presets,
        presetCount: presets.length,
        note: BOUNDARY_NOTE,
      };
    }

    if (name === "preview_manifest") {
      const client = resolveClient(args);
      const playlist = typeof args.playlist === "string" && args.playlist.trim() ? args.playlist.trim() : undefined;
      return client.manifest({ playlist });
    }

    if (name === "apply_manual_faults") {
      const client = resolveClient(args);
      const patch: ManualFlagsPatch = {};
      if (args.missing !== undefined) patch.missing = String(args.missing) as FaultMode;
      if (args.forbidden !== undefined) patch.forbidden = String(args.forbidden) as FaultMode;
      if (args.malformed !== undefined) patch.malformed = String(args.malformed) as FaultMode;
      if (args.latencyMs !== undefined) patch.latencyMs = Number(args.latencyMs);
      if (args.bandwidthKbps !== undefined) patch.bandwidthKbps = Number(args.bandwidthKbps);
      if (args.jitterMs !== undefined) patch.jitterMs = Number(args.jitterMs);
      if (args.freeze !== undefined) patch.freeze = String(args.freeze) as "off" | "always";
      if (args.keyFailure !== undefined) patch.keyFailure = String(args.keyFailure) as FaultMode;
      if (args.keyMismatch !== undefined) patch.keyMismatch = String(args.keyMismatch) as FaultMode;
      const pin = parsePin(args);
      const ensureManualMode = args.ensureManualMode !== false && pin?.revision === undefined;
      const result = await client.apply({ patch, ensureManualMode }, pin);
      return { ...result, note: BOUNDARY_NOTE };
    }

    if (name === "inject_fault") {
      const client = resolveClient(args);
      const type = typeof args.type === "string" ? args.type.trim() : "";
      if (!type) throw new Error("type is required for inject_fault");
      const value = args.value !== undefined ? Number(args.value) : undefined;
      const pin = parsePin(args);
      const ensureManualMode = args.ensureManualMode !== false && pin?.revision === undefined;
      const result = await client.inject(type, { value, ensureManualMode }, pin);
      return { ...result, note: BOUNDARY_NOTE };
    }

    if (name === "clear_manual_faults") {
      const client = resolveClient(args);
      const result = await client.clear(parsePin(args));
      return { ...result, note: BOUNDARY_NOTE };
    }

    if (name === "run_scenario") {
      const client = resolveClient(args);
      const presetId = typeof args.presetId === "string" ? args.presetId.trim() : "";
      if (!presetId) throw new Error("presetId is required for run_scenario");
      const result = await client.run(presetId, {
        discover: args.discover !== false,
        wait: Boolean(args.wait),
        timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : 30000,
        pollIntervalMs: args.pollIntervalMs !== undefined ? Number(args.pollIntervalMs) : 250,
      });
      return { ...result, note: BOUNDARY_NOTE };
    }

    if (name === "stop_scenario") {
      const client = resolveClient(args);
      const result = await client.stop(parsePin(args));
      return { ...result, note: BOUNDARY_NOTE };
    }

    if (name === "get_session_diagnostics") {
      const client = resolveClient(args);
      const diag = await client.diagnostics();
      const maxLines = Math.min(500, Math.max(1, Math.floor(Number(args.maxLines ?? 100))));
      const allLines = diag.jsonl
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      const sliced = allLines.slice(-maxLines);
      const records = sliced.map(line => {
        try {
          return JSON.parse(line);
        } catch {
          return { raw: line };
        }
      });
      const includeEvidence = Boolean(args.includeEvidence);
      const evidence = includeEvidence ? await client.evidence() : undefined;
      return {
        sessionId: diag.sessionId,
        protocol: diag.protocol,
        totalLines: allLines.length,
        returnedLines: records.length,
        truncated: allLines.length > records.length,
        records,
        ...(evidence !== undefined ? { evidence } : {}),
        note: BOUNDARY_NOTE,
      };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  };

  const processRequest = async (req: JsonRpcRequest): Promise<Record<string, unknown> | null> => {
    if (req.method === "notifications/initialized") return null;

    if (req.method === "initialize") {
      const requested = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "";
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "hls-dash-live-sim", version: packageVersion() },
        },
      };
    }

    if (req.method === "ping") {
      return { jsonrpc: "2.0", id: req.id ?? null, result: {} };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: { tools: MCP_TOOLS },
      };
    }

    if (req.method === "tools/call") {
      try {
        const toolName = String(req.params?.name ?? "");
        const toolArgs = (req.params?.arguments as Record<string, unknown>) ?? {};
        const data = await callTool(toolName, toolArgs);
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: {
            isError: true,
            content: [{ type: "text", text: redactErrorMessage(err, activeSecrets()) }],
          },
        };
      }
    }

    if (req.id !== undefined) {
      return {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
    }

    return null;
  };

  return {
    tools: MCP_TOOLS,
    callTool,
    processRequest,
    listManagedSimulators,
    closeAll,
  };
}

export function startMcpStdioServer(): McpServerInstance {
  // Keep stdout strictly reserved for JSON-RPC frames; redirect library logs to stderr.
  const writeStderr = (...args: unknown[]) => {
    const line = args.map(a => (typeof a === "string" ? a : String(a))).join(" ");
    process.stderr.write(line + "\n");
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.warn = writeStderr;
  console.debug = writeStderr;

  const instance = createMcpServer();
  let useHeaderFraming = false;
  let shuttingDown = false;
  let inFlight = 0;
  let stdinClosed = false;

  const sendResponse = (payload: unknown): void => {
    const json = JSON.stringify(payload);
    if (useHeaderFraming) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const shutdown = async (exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await instance.closeAll().catch(() => {});
    process.exit(exitCode);
  };

  const maybeFinishOnClose = (): void => {
    if (stdinClosed && inFlight === 0) {
      void shutdown(0);
    }
  };

  const dispatch = async (rawJson: string): Promise<void> => {
    inFlight++;
    try {
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(rawJson) as JsonRpcRequest;
      } catch {
        sendResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      const response = await instance.processRequest(req);
      if (response) sendResponse(response);
    } finally {
      inFlight--;
      maybeFinishOnClose();
    }
  };

  let rawBuf = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);

    while (rawBuf.length > 0) {
      const str = rawBuf.toString("utf8");
      if (str.startsWith("Content-Length:")) {
        useHeaderFraming = true;
        const sepIdx = rawBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const headerPart = rawBuf.subarray(0, sepIdx).toString("utf8");
        const lenMatch = headerPart.match(/Content-Length:\s*(\d+)/i);
        const bodyLen = lenMatch ? Number.parseInt(lenMatch[1], 10) : 0;
        const totalLen = sepIdx + 4 + bodyLen;
        if (rawBuf.length < totalLen) return;
        const bodyStr = rawBuf.subarray(sepIdx + 4, totalLen).toString("utf8");
        rawBuf = rawBuf.subarray(totalLen);
        void dispatch(bodyStr);
      } else {
        const nlIdx = rawBuf.indexOf("\n");
        if (nlIdx === -1) return;
        const line = rawBuf.subarray(0, nlIdx).toString("utf8").trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (line) {
          void dispatch(line);
        }
      }
    }
  });

  process.stdin.once("end", () => {
    stdinClosed = true;
    maybeFinishOnClose();
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      void shutdown(0);
    });
  }

  return instance;
}

if (require.main === module) {
  startMcpStdioServer();
}
