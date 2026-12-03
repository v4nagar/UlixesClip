import type { FastifyError, FastifyInstance } from "fastify";
import { ProviderError } from "./integrations/stripe.js";

/** Application error rendered as the spec's error shape { code, message, retryable, request_id, details }. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
    public readonly retryable = false,
  ) {
    super(message);
  }
}

export const unauthenticated = () => new AppError(401, "auth.unauthenticated", "Sign in to continue.");
/** Non-disclosing: identical for "does not exist" and "belongs to another workspace". */
export const notFound = (what = "resource") => new AppError(404, "not_found", `The ${what} was not found.`);
export const forbidden = (message = "Your role does not allow this action.") => new AppError(403, "auth.forbidden", message);
export const conflict = (code: string, message: string, details: Record<string, unknown> = {}) => new AppError(409, code, message, details);
export const invalid = (code: string, message: string, details: Record<string, unknown> = {}) => new AppError(422, code, message, details);
export const badRequest = (code: string, message: string, details: Record<string, unknown> = {}) => new AppError(400, code, message, details);

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof ProviderError) {
      // Provider failures never echo the provider's body (it can contain account details); the code says which provider.
      return reply.status(err.status).send({ code: err.code, message: err.message, retryable: err.status >= 500, request_id: req.id, details: { provider: err.provider } });
    }
    if (err instanceof AppError) {
      return reply.status(err.status).send({ code: err.code, message: err.message, retryable: err.retryable, request_id: req.id, details: err.details });
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.status(400).send({
        code: "request.invalid",
        message: "The request did not match the expected format.",
        retryable: false,
        request_id: req.id,
        details: { issues: fe.validation.map((v) => ({ path: v.instancePath || "/", message: v.message })) },
      });
    }
    if (fe.statusCode && fe.statusCode < 500) {
      return reply.status(fe.statusCode).send({ code: fe.code?.toLowerCase() ?? "request.error", message: fe.message, retryable: false, request_id: req.id, details: {} });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ code: "internal", message: "Something went wrong on our side.", retryable: true, request_id: req.id, details: {} });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ code: "route.not_found", message: "No such endpoint.", retryable: false, request_id: req.id, details: {} }),
  );
}
