import http from "http";
import https from "https";
import { URL } from "url";
import { ClaudeTrafficLogger, InterceptorConfig } from "./interceptor";
import { RawPair } from "./types";

export interface ProxyServerOptions extends InterceptorConfig {
	/** The real Anthropic API base URL to forward requests to */
	targetBaseUrl?: string;
}

/** HTTP hop-by-hop headers that must not be forwarded by proxies */
const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailers",
	"transfer-encoding",
	"upgrade",
]);

export class ProxyServer {
	private server: http.Server;
	private logger: ClaudeTrafficLogger;
	private targetBaseUrl: string;
	/** Parsed base path from targetBaseUrl (e.g. "/anthropic" from "https://host/anthropic") */
	private targetBasePath: string;
	private targetParsed: URL;
	private port: number = 0;
	private includeAllRequests: boolean;

	constructor(options: ProxyServerOptions = {}) {
		this.targetBaseUrl = options.targetBaseUrl || "https://api.anthropic.com";
		this.targetParsed = new URL(this.targetBaseUrl);
		// Strip trailing slash so concatenation works: "/anthropic" + "/v1/messages"
		this.targetBasePath = this.targetParsed.pathname.replace(/\/$/, "");
		this.includeAllRequests = process.env.CLAUDE_TRACE_INCLUDE_ALL_REQUESTS === "true";

		// Create logger without calling instrumentAll() - we log manually
		this.logger = new ClaudeTrafficLogger(options);

		this.server = http.createServer((req, res) => {
			this.handleRequest(req, res);
		});
	}

	private buildTargetPath(requestPath: string): { fullPath: string; realUrlString: string } {
		// Prepend the base path so subpaths like "/anthropic" are preserved.
		// e.g. base="/anthropic", request="/v1/messages" → "/anthropic/v1/messages"
		const fullPath = this.targetBasePath + requestPath;
		const realUrlString = `${this.targetParsed.protocol}//${this.targetParsed.host}${fullPath}`;
		return { fullPath, realUrlString };
	}

	private handleRequest(clientReq: http.IncomingMessage, clientRes: http.ServerResponse): void {
		const requestTimestamp = Date.now();
		const requestPath = clientReq.url || "/";

		// Build the real target URL, preserving any base path from ANTHROPIC_BASE_URL
		const { fullPath, realUrlString } = this.buildTargetPath(requestPath);

		// Check if this is a Claude API call we should log
		const shouldLog = ClaudeTrafficLogger.isClaudeAPI(realUrlString, {
			includeAllRequests: this.includeAllRequests,
			baseUrl: this.targetBaseUrl,
		});

		// Buffer the request body
		const requestChunks: Buffer[] = [];
		clientReq.on("data", (chunk: Buffer) => {
			requestChunks.push(chunk);
		});

		clientReq.on("end", () => {
			const requestBody = Buffer.concat(requestChunks);

			// Build outgoing headers:
			//  - Strip hop-by-hop headers (connection, transfer-encoding, etc.)
			//  - Fix host to target host
			//  - Force identity encoding so we can read responses as plain text
			//  - Set correct content-length since we buffered the full body
			const outgoingHeaders: Record<string, string> = {};
			for (const [key, value] of Object.entries(clientReq.headers)) {
				const lower = key.toLowerCase();
				if (HOP_BY_HOP_HEADERS.has(lower)) {
					continue; // Drop hop-by-hop headers
				} else if (lower === "host") {
					outgoingHeaders[key] = this.targetParsed.host;
				} else if (lower === "accept-encoding") {
					// Force identity to avoid gzip in logs
					outgoingHeaders[key] = "identity";
				} else if (lower === "content-length") {
					// Will set correct value below
					continue;
				} else if (value !== undefined) {
					outgoingHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
				}
			}
			// Ensure accept-encoding is set even if not present in original
			if (!outgoingHeaders["accept-encoding"]) {
				outgoingHeaders["accept-encoding"] = "identity";
			}
			// Set correct content-length for the buffered body
			if (requestBody.length > 0) {
				outgoingHeaders["content-length"] = String(requestBody.length);
			}

			const requestOptions: https.RequestOptions = {
				hostname: this.targetParsed.hostname,
				port: this.targetParsed.port || (this.targetParsed.protocol === "https:" ? 443 : 80),
				path: fullPath,
				method: clientReq.method || "GET",
				headers: outgoingHeaders,
			};

			const transport = this.targetParsed.protocol === "https:" ? https : http;

			const proxyReq = transport.request(requestOptions, (proxyRes) => {
				const responseTimestamp = Date.now();

				// Forward status and headers to client
				clientRes.writeHead(proxyRes.statusCode || 200, proxyRes.headers);

				// Stream response back while buffering for logging
				const responseChunks: Buffer[] = [];

				proxyRes.on("data", (chunk: Buffer) => {
					responseChunks.push(chunk);
					clientRes.write(chunk);
				});

				proxyRes.on("end", () => {
					clientRes.end();

					if (shouldLog) {
						const responseBody = Buffer.concat(responseChunks).toString("utf-8");
						this.logPair(
							clientReq,
							requestBody,
							realUrlString,
							requestTimestamp,
							proxyRes,
							responseBody,
							responseTimestamp,
						);
					}
				});
			});

			proxyReq.on("error", (err) => {
				console.error(`Proxy request error: ${err.message}`);
				if (!clientRes.headersSent) {
					clientRes.writeHead(502, { "Content-Type": "application/json" });
				}
				clientRes.end(JSON.stringify({ error: "Bad Gateway", message: err.message }));
			});

			// Send the buffered request body to the target
			if (requestBody.length > 0) {
				proxyReq.write(requestBody);
			}
			proxyReq.end();
		});
	}

	private logPair(
		clientReq: http.IncomingMessage,
		requestBody: Buffer,
		realUrl: string,
		requestTimestamp: number,
		proxyRes: http.IncomingMessage,
		responseBody: string,
		responseTimestamp: number,
	): void {
		// Parse request body
		let parsedRequestBody: unknown = null;
		if (requestBody.length > 0) {
			const bodyStr = requestBody.toString("utf-8");
			try {
				parsedRequestBody = JSON.parse(bodyStr);
			} catch {
				parsedRequestBody = bodyStr;
			}
		}

		// Redact sensitive headers from request
		const requestHeaders: Record<string, string> = {};
		for (const [key, value] of Object.entries(clientReq.headers)) {
			if (value !== undefined) {
				requestHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
			}
		}

		// Redact sensitive headers from response
		const responseHeaders: Record<string, string> = {};
		for (const [key, value] of Object.entries(proxyRes.headers)) {
			if (value !== undefined) {
				responseHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
			}
		}

		// Parse response body based on content type
		const contentType = proxyRes.headers["content-type"] || "";
		let responseData: { body?: unknown; body_raw?: string };

		if (contentType.includes("application/json")) {
			try {
				responseData = { body: JSON.parse(responseBody) };
			} catch {
				responseData = { body_raw: responseBody };
			}
		} else {
			responseData = { body_raw: responseBody };
		}

		const pair: RawPair = {
			request: {
				timestamp: requestTimestamp / 1000,
				method: clientReq.method || "GET",
				url: realUrl,
				headers: requestHeaders,
				body: parsedRequestBody,
			},
			response: {
				timestamp: responseTimestamp / 1000,
				status_code: proxyRes.statusCode || 0,
				headers: responseHeaders,
				...responseData,
			},
			logged_at: new Date().toISOString(),
		};

		this.logger.writePairToLog(pair);
		this.logger.generateHTML();
	}

	public async start(): Promise<number> {
		return new Promise((resolve, reject) => {
			this.server.on("error", reject);
			this.server.listen(0, "127.0.0.1", () => {
				const addr = this.server.address();
				if (addr && typeof addr === "object") {
					this.port = addr.port;
					resolve(this.port);
				} else {
					reject(new Error("Failed to get server address"));
				}
			});
		});
	}

	public async stop(): Promise<void> {
		return new Promise((resolve) => {
			this.logger.cleanup();
			this.server.close(() => resolve());
		});
	}

	public getPort(): number {
		return this.port;
	}
}
