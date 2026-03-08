// vbr-mcp-server.js - Hybrid MCP/HTTP Server
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import express from "express";
import cors from "cors";
import swaggerUi from "swagger-ui-express";

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Get the directory path
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Parse command line arguments
const args = process.argv.slice(2);
const isHttpMode = args.includes('--http');
const isMcpMode = args.includes('--mcp');
const httpPort = parseInt(args.find(arg => arg.startsWith('--port='))?.split('=')[1]) || 8000;

// Default to both modes if no specific mode is specified
const runHttpMode = isHttpMode || (!isMcpMode && !isHttpMode);
const runMcpMode = isMcpMode || (!isMcpMode && !isHttpMode);

// Create an MCP server
const server = new McpServer({
  name: "VBR API Server",
  version: "1.0.0"
});

// Define the tools directory path
const toolsDir = path.join(__dirname, "tools");

// Store loaded tools for HTTP mode
const loadedTools = new Map();

// Dynamically load all tools
async function loadTools() {
  try {
    // Check if tools directory exists
    if (!fs.existsSync(toolsDir)) {
      fs.mkdirSync(toolsDir, { recursive: true });
    }

    // Read tool files from the directory (skip shared/ directory)
    const files = fs.readdirSync(toolsDir).filter(f => f.endsWith('.js'));

    // Import and register each tool
    for (const file of files) {
      try {
        const toolPath = path.join(toolsDir, file);
        const toolModule = await import(`file://${toolPath}`);

        if (toolModule.default && typeof toolModule.default === 'function') {
          // Register with MCP server
          toolModule.default(server);

          // Store tool info for HTTP mode
          const toolName = file.replace('.js', '').replace('-tool', '');
          loadedTools.set(toolName, toolModule.default);
        }
      } catch (err) {
        process.stderr.write(`Error loading tool ${file}: ${err.message}\n`);
      }
    }
  } catch (error) {
    process.stderr.write(`Error loading tools: ${error.message}\n`);
  }
}

// Simple in-memory rate limiter (60 req/min per IP)
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 60;

function rateLimiter(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress;
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(ip, { windowStart: now, count: 1 });
    return next();
  }

  entry.count++;
  if (entry.count > RATE_LIMIT_MAX) {
    return res.status(429).json({ error: "Too many requests. Limit: 60 per minute." });
  }
  return next();
}

// API key auth middleware
function apiKeyAuth(req, res, next) {
  const apiKey = process.env.HTTP_API_KEY;
  if (!apiKey) return next(); // no key configured = skip

  // Skip auth for health and docs
  if (req.path === '/health' || req.path === '/docs' || req.path.startsWith('/docs/') || req.path === '/openapi.json' || req.path === '/') {
    return next();
  }

  const provided = req.headers['x-api-key'] || req.query.apiKey;
  if (provided !== apiKey) {
    return res.status(401).json({ error: "Invalid or missing API key. Provide X-API-Key header." });
  }
  return next();
}

// Create HTTP server with OpenAPI endpoints
function createHttpServer() {
  const app = express();

  // CORS - restricted origins
  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:3000'];
  app.use(cors({ origin: allowedOrigins }));

  // Parse JSON bodies
  app.use(express.json());

  // Rate limiting
  app.use(rateLimiter);

  // API key auth
  app.use(apiKeyAuth);

  // Generate OpenAPI spec for all tools
  const openApiSpec = {
    openapi: "3.0.0",
    info: {
      title: "Veeam VBR MCP Server API",
      version: "1.0.0",
      description: "Hybrid MCP/HTTP server for Veeam Backup & Replication"
    },
    paths: {},
    components: {
      schemas: {}
    }
  };

  // Create endpoints for each tool
  for (const [toolName, toolFunction] of loadedTools) {
    const endpoint = `/${toolName}`;

    // Add to OpenAPI spec
    openApiSpec.paths[endpoint] = {
      post: {
        summary: `Execute ${toolName}`,
        description: `Executes the ${toolName} MCP tool`,
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {}
              }
            }
          }
        },
        responses: {
          "200": {
            description: "Successful execution",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    content: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          type: { type: "string" },
                          text: { type: "string" }
                        }
                      }
                    },
                    isError: { type: "boolean" }
                  }
                }
              }
            }
          }
        }
      }
    };

    // Create the endpoint
    app.post(endpoint, async (req, res) => {
      try {
        // Create a mock MCP server context for the tool
        const mockServer = {
          tool: (name, schema, handler) => {
            mockServer.currentHandler = handler;
          }
        };

        // Register the tool to get its handler
        toolFunction(mockServer);

        if (mockServer.currentHandler) {
          const result = await mockServer.currentHandler(req.body);
          res.json(result);
        } else {
          res.status(500).json({ error: "Tool handler not found" });
        }
      } catch (error) {
        res.status(500).json({
          error: error.message,
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true
        });
      }
    });
  }

  // Serve OpenAPI spec
  app.get('/openapi.json', (req, res) => {
    res.json(openApiSpec);
  });

  // Serve Swagger UI
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Health check endpoint
  app.get('/health', (req, res) => {
    res.json({
      status: 'healthy',
      mode: 'http',
      tools: Array.from(loadedTools.keys()),
      timestamp: new Date().toISOString()
    });
  });

  // Root endpoint
  app.get('/', (req, res) => {
    res.json({
      name: "Veeam VBR MCP Server",
      version: "1.0.0",
      mode: "http",
      description: "Hybrid MCP/HTTP server for Veeam Backup & Replication",
      endpoints: {
        docs: "/docs",
        openapi: "/openapi.json",
        health: "/health",
        tools: Array.from(loadedTools.keys()).map(tool => `/${tool}`)
      }
    });
  });

  return app;
}

// Main execution function
async function main() {
  // Load all tools first
  await loadTools();

  process.stderr.write(`Loaded ${loadedTools.size} tools: ${Array.from(loadedTools.keys()).join(', ')}\n`);

  if (runHttpMode) {
    if (!process.env.HTTP_API_KEY) {
      process.stderr.write("WARNING: HTTP mode running without HTTP_API_KEY. Tool endpoints are unauthenticated.\n");
    }
    process.stderr.write(`Starting HTTP server on port ${httpPort}...\n`);
    const httpApp = createHttpServer();

    httpApp.listen(httpPort, () => {
      process.stderr.write(`HTTP server running on http://localhost:${httpPort}\n`);
      process.stderr.write(`API documentation available at http://localhost:${httpPort}/docs\n`);
    });
  }

  if (runMcpMode) {
    process.stderr.write('Starting MCP server...\n');

    // Start receiving messages on stdin and sending messages on stdout
    const transport = new StdioServerTransport();
    await server.connect(transport);

    process.stderr.write('MCP server started successfully\n');
  }

  if (!runHttpMode && !runMcpMode) {
    process.stderr.write('No mode specified. Use --http for HTTP mode, --mcp for MCP mode, or both for hybrid mode.\n');
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGINT', () => {
  process.stderr.write('Shutting down gracefully...\n');
  process.exit(0);
});

process.on('SIGTERM', () => {
  process.stderr.write('Shutting down gracefully...\n');
  process.exit(0);
});

// Start the server
main().catch(error => {
  process.stderr.write(`Failed to start server: ${error.message}\n`);
  process.exit(1);
});
