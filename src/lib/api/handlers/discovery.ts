import { configurationStatus } from "../../config";
import { endpoint, type Endpoint } from "../endpoint";
import { openApiDocument } from "../openapi";

/** The registry lists these too, so it is passed in rather than imported. */
export const discoveryEndpoints = (registry: () => Endpoint[]) => [
  endpoint({
    method: "GET",
    path: "/api/v1/openapi.json",
    id: "getOpenApi",
    summary: "Read the public API contract",
    auth: "public",
    response: "OpenApi",
    // The OpenAPI document keeps its standard shape.
    bare: true,
    handler: () => openApiDocument(registry()),
  }),
  endpoint({
    method: "GET",
    path: "/api/v1/health",
    id: "getApiStatus",
    summary: "Read configuration status; this is not a database connectivity check",
    auth: "public",
    response: "Health",
    handler: () => ({
      data: {
        service: "stellar-relay",
        api_version: "v1",
        configuration: configurationStatus(),
        dependencies_verified: false,
        links: { guide: "/agent", agent_guide: "/agent.md", openapi: "/api/v1/openapi.json" },
      },
    }),
  }),
];
