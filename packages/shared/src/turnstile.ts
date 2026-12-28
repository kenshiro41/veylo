export function turnstileOrigin(appOrigin: string): string {
  const { hostname } = new URL(appOrigin);
  if (hostname === "localhost") return "http://127.0.0.1:4318";
  if (hostname === "127.0.0.1") return "http://localhost:4318";
  return `https://verify-${hostname}`;
}
