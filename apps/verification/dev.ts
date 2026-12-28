import worker from "./worker";

Bun.serve({
  hostname: "127.0.0.1",
  port: 4318,
  fetch: (request) => worker.fetch(request, { APP_ORIGIN: "http://localhost:4317" }),
});
