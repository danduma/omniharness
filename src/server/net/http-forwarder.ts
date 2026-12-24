import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";

export interface HttpForwarder {
  handleRequest(request: IncomingMessage, response: ServerResponse): void;
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export interface HttpForwarderOptions {
  target: URL;
  requestHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders;
  responseHeaders?(headers: IncomingHttpHeaders): IncomingHttpHeaders;
  /** Plain-text 502 body when the target refuses the connection. */
  unavailable(detail: string): string;
}

/** Streams HTTP requests and websocket upgrades to one plain-HTTP server. */
export function createHttpForwarder(options: HttpForwarderOptions): HttpForwarder {
  const { target } = options;
  const mapResponseHeaders = options.responseHeaders ?? ((headers: IncomingHttpHeaders) => headers);
  const upstreamOptions = (request: IncomingMessage) => ({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    method: request.method,
    path: request.url,
    headers: options.requestHeaders(request.headers),
  });

  return {
    handleRequest(request, response) {
      const upstream = httpRequest(upstreamOptions(request), (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, mapResponseHeaders(upstreamResponse.headers));
        upstreamResponse.pipe(response);
        upstreamResponse.on("error", () => response.destroy());
      });

      upstream.on("error", (error) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        response.end(options.unavailable(error.message));
      });
      // A closed tab must not leave a long-lived response streaming to nobody.
      response.on("close", () => upstream.destroy());

      request.pipe(upstream);
    },
    handleUpgrade(request, socket, head) {
      const upstream = httpRequest(upstreamOptions(request));
      socket.on("error", () => upstream.destroy());

      upstream.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
        const statusLine = [
          `HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? "Switching Protocols"}`,
          ...Object.entries(upstreamResponse.headers).flatMap(([key, value]) =>
            Array.isArray(value) ? value.map((item) => `${key}: ${item}`) : value ? [`${key}: ${value}`] : []
          ),
          "",
          "",
        ].join("\r\n");
        socket.write(statusLine);
        // Frames the server sent along with its handshake belong to the browser.
        if (upstreamHead?.length) socket.write(upstreamHead);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
        upstreamSocket.on("error", () => socket.destroy());
        socket.on("error", () => upstreamSocket.destroy());
        upstreamSocket.on("close", () => socket.destroy());
        socket.on("close", () => upstreamSocket.destroy());
      });

      // A server that is down should drop the socket rather than leave the
      // browser waiting on a handshake that will never complete.
      upstream.on("response", () => socket.destroy());
      upstream.on("error", () => socket.destroy());

      if (head?.length) {
        upstream.write(head);
      }
      upstream.end();
    },
  };
}
