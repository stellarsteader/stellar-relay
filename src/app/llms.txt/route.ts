import { indexFor } from "@/lib/guide";

export const GET = (request: Request) =>
  new Response(indexFor(request.headers), {
    headers: { "Content-Type": "text/plain; charset=UTF-8" },
  });
