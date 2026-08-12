import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
} from "@opentelemetry/api";
import type { Context, Next } from "hono";

const TRACER_NAME = "tdai-memory-proxy";
let tracingEnabled = false;

export function setProxyTracingEnabled(enabled: boolean): void {
  tracingEnabled = enabled;
}

export function currentProxyTraceId(): string | undefined {
  if (!tracingEnabled) return undefined;
  const traceId = trace.getSpan(context.active())?.spanContext().traceId;
  return traceId && !/^0+$/.test(traceId) ? traceId : undefined;
}

export function injectProxyTraceHeaders(headers: Record<string, string>): void {
  if (!tracingEnabled) return;
  propagation.inject(context.active(), headers, {
    set(carrier, key, value) {
      carrier[key] = value;
    },
  });
}

export async function withProxyClientSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  if (!tracingEnabled) {
    const span = trace.getTracer(TRACER_NAME).startSpan(name);
    try {
      return await fn(span);
    } finally {
      span.end();
    }
  }
  return trace.getTracer(TRACER_NAME).startActiveSpan(
    name,
    { kind: SpanKind.CLIENT, attributes },
    async (span) => {
      try {
        const value = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return value;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

export async function proxyTraceMiddleware(c: Context, next: Next): Promise<void> {
  if (!tracingEnabled || c.req.path === "/health") {
    await next();
    return;
  }
  const parentContext = propagation.extract(ROOT_CONTEXT, c.req.raw.headers, {
    get(carrier, key) {
      return carrier.get(key) ?? undefined;
    },
    keys(carrier) {
      return [...carrier.keys()];
    },
  });
  await trace.getTracer(TRACER_NAME).startActiveSpan(
    "proxy.request",
    {
      kind: SpanKind.SERVER,
      attributes: {
        "http.request.method": c.req.method,
        "url.path": c.req.path,
      },
    },
    parentContext,
    async (span) => {
      c.header("x-trace-id", span.spanContext().traceId);
      try {
        await next();
        span.setAttribute("http.response.status_code", c.res.status);
        span.setStatus(c.res.status >= 400
          ? { code: SpanStatusCode.ERROR, message: `HTTP ${c.res.status}` }
          : { code: SpanStatusCode.OK });
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
