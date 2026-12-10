/**
 * Host-local (cron / worker / Python on the VPS) vs internet traffic.
 *
 * nginx sets `X-Real-IP $remote_addr` on every location that proxies to the app
 * (deploy/nginx/solution.resell-lausanne.ch.conf) and overwrites whatever the client sent.
 * The container port is published on 127.0.0.1 only (docker-compose.yml). So a request
 * WITHOUT X-Real-IP reached the app directly on the host loopback: crons calling
 * http://127.0.0.1:3000 or http://localhost:3000.
 *
 * Never trust the Host header alone: nginx forwards the client's Host, so
 * `Host: localhost` can be sent from anywhere on the internet.
 * Next itself fills X-Forwarded-For from the socket, so that header proves nothing either.
 */
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "web"]);

export function isHostLocalRequest(headers: Headers): boolean {
  if (String(headers.get("x-real-ip") ?? "").trim()) return false;
  const host = String(headers.get("host") ?? "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "");
  return LOCAL_HOSTNAMES.has(host);
}
