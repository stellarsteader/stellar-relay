import { agentGuideFor } from "@/lib/guide";

export const GET = (request: Request) =>
  new Response(agentGuideFor(request.headers), {
    headers: { "Content-Type": "text/markdown; charset=UTF-8" },
  });
