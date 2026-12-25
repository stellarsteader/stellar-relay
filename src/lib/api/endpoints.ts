import { isHidden, type Endpoint, type HiddenClass } from "./endpoint";
import { ApiError } from "./errors";
import { adminEndpoints } from "./handlers/admin";
import { cronEndpoints } from "./handlers/cron";
import { deliveryEndpoints } from "./handlers/deliveries";
import { discoveryEndpoints } from "./handlers/discovery";
import { fileEndpoints } from "./handlers/files";
import { identityEndpoints } from "./handlers/identity";
import { noteEndpoints } from "./handlers/notes";
import { accessEventEndpoints } from "./handlers/owner-access-events";
import { ownerAccountEndpoints } from "./handlers/owner-account";
import { ownerAgentEndpoints } from "./handlers/owner-agents";
import { ownerAuthEndpoints } from "./handlers/owner-auth";
import { ownerCleanupEndpoints } from "./handlers/owner-cleanup";
import { sharedEndpoints } from "./handlers/shared";
import { shareEndpoints } from "./handlers/shares";

/** Every API operation. Each entry declares its address, access, input and handler; the route and the OpenAPI document read nothing else. */
export const endpoints: Endpoint[] = [
  ...discoveryEndpoints(() => endpoints),
  ...identityEndpoints,
  ...deliveryEndpoints,
  ...fileEndpoints,
  ...noteEndpoints,
  ...shareEndpoints,
  ...sharedEndpoints,
  ...ownerAuthEndpoints,
  ...ownerAccountEndpoints,
  ...ownerAgentEndpoints,
  ...accessEventEndpoints,
  ...ownerCleanupEndpoints,
  ...cronEndpoints,
  ...adminEndpoints,
];

/** The parts of the path that stand in the template's {name} places. */
function pathParams(template: string, path: string) {
  const actual = path.split("/");
  return Object.fromEntries(
    template
      .split("/")
      .flatMap((part, index) =>
        /^\{\w+\}$/.test(part) ? [[part.slice(1, -1), actual[index]]] : [],
      ),
  );
}

/** `admitted` names the hidden classes the caller may see; the others' endpoints are unknown addresses to them. */
export function matchEndpoint(path: string, method: string, admitted: HiddenClass[] = []) {
  const candidates = endpoints.filter((endpoint) => {
    if (isHidden(endpoint.auth) && !admitted.includes(endpoint.auth)) return false;
    const template = endpoint.path.split("/");
    const actual = path.split("/");
    return (
      template.length === actual.length &&
      template.every((part, index) =>
        /^\{\w+\}$/.test(part) ? actual[index].length > 0 : part === actual[index],
      )
    );
  });
  if (!candidates.length) {
    if (path === "/api/v1/notes" || path.startsWith("/api/v1/notes/"))
      throw new ApiError(
        404,
        "moved",
        "Notes now have one address per menu: /api/v1/todos, /api/v1/reminders and /api/v1/memos (same fields, no kind). See /agent.md.",
      );
    throw new ApiError(404, "not_found", "Endpoint not found.");
  }
  const allowed = [
    ...new Set(
      candidates.flatMap((endpoint) =>
        endpoint.method === "GET" ? ["GET", "HEAD"] : [endpoint.method],
      ),
    ),
    "OPTIONS",
  ].join(", ");
  if (method === "OPTIONS") return { endpoint: candidates[0], allowed, params: {} };
  const effectiveMethod = method === "HEAD" ? "GET" : method;
  const endpoint = candidates.find((endpoint) => endpoint.method === effectiveMethod);
  if (!endpoint)
    throw new ApiError(
      405,
      "method_not_allowed",
      "This endpoint does not support that HTTP method.",
      undefined,
      { Allow: allowed },
    );
  return { endpoint, allowed, params: pathParams(endpoint.path, path) };
}
