import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { SessionNotFoundError } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import { getProductSalesDate, updateProductSalesBatch } from "./product-sales.server";

const requestBudgetMs = 22_000;
const batchStartBudgetMs = 5_000;
const leaseMs = 45_000;
const maxFailureDetails = 10;

export async function handleProductSalesSync(request) {
  if (request.method !== "POST") {
    return reply(405, { status: "method_not_allowed" }, { Allow: "POST" });
  }

  const key = process.env.PRODUCT_SALES_SYNC_SECRET;
  const shop = process.env.PRODUCT_SALES_SYNC_SHOP?.trim().toLowerCase();
  if (!key || !shop || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    return reply(503, { status: "not_configured" });
  }

  const token = /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") || "")?.[1];
  if (!token || !timingSafeEqual(hash(token), hash(key))) {
    return reply(401, { status: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
  }

  const stamp = request.headers.get("X-PGY-Scheduled-At") || "";
  const now = Date.now();
  const time = Number(stamp) * 1000;
  if (!/^\d{10}$/.test(stamp) || time > now + 60_000 || time < now - 26 * 60 * 60 * 1000) {
    return reply(400, { status: "invalid_scheduled_at" });
  }

  const scheduledAt = new Date(time);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(requestBudgetMs)]);

  try {
    const { admin, session } = await unauthenticated.admin(shop);
    if (!session.scope?.split(",").includes("read_reports") ||
      !session.scope?.split(",").includes("write_products")) {
      return reply(403, { status: "missing_shopify_scopes" });
    }
    return await runSync({ admin, shop, scheduledAt, signal, deadline: now + requestBudgetMs });
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      return reply(403, { status: "missing_shopify_session" });
    }
    if (error?.retryAt) return rateLimited(error.retryAt);
    if (!signal.aborted) console.error("Product sales sync interrupted", { shop, message: error?.message });
    return reply(503, { status: signal.aborted ? "retry_pending" : "sync_interrupted" });
  }
}

async function runSync({ admin, shop, scheduledAt, signal, deadline }) {
  const jobs = prisma.productSalesSync;
  const current = await jobs.findUnique({ where: { shop } });
  if (current?.scheduledAt > scheduledAt) {
    return reply(200, { status: "superseded" });
  }
  const sameRun = current?.scheduledAt.getTime() === scheduledAt.getTime();
  if (sameRun && current.completedAt) return finish(current);

  const now = new Date();
  if (current?.leaseUntil > now) {
    return current.leaseToken
      ? reply(503, { status: "running" })
      : rateLimited(current.leaseUntil.getTime(), current);
  }
  const token = randomUUID();
  const lease = { leaseToken: token, leaseUntil: new Date(now.getTime() + leaseMs) };
  let acquired;
  if (sameRun) {
    acquired = await jobs.updateMany({
      where: { shop, scheduledAt, completedAt: null, leaseUntil: { lte: now } },
      data: lease,
    });
  } else {
    const reportDate = await getProductSalesDate(admin, scheduledAt, signal);
    const initial = {
      scheduledAt, reportDate, cursor: null, updatedCount: 0, failedCount: 0,
      failures: [], completedAt: null, ...lease,
    };
    acquired = current
      ? await jobs.updateMany({
        where: { shop, scheduledAt: { lt: scheduledAt }, leaseUntil: { lte: now } },
        data: initial,
      })
      : await jobs.createMany({ data: { shop, ...initial }, skipDuplicates: true });
  }
  if (!acquired.count) return reply(503, { status: "running" });

  const owned = { shop, leaseToken: token };
  let retryAt;
  let job;
  try {
    job = await jobs.findUniqueOrThrow({ where: { shop } });
    const range = { since: `${job.reportDate.slice(0, 4)}-01-01`, until: "today" };
    while (!signal.aborted && Date.now() + batchStartBudgetMs < deadline) {
      const { results, next, nextReportAt } = await updateProductSalesBatch(admin, {
        all: true, after: job.cursor, range, reportUntil: job.reportDate, signal,
      });
      const failures = results.filter(({ error }) => error);
      job.updatedCount += results.length - failures.length;
      job.failedCount += failures.length;
      job.failures = [...job.failures, ...failures].slice(0, maxFailureDetails);
      job.cursor = next;
      job.completedAt = next ? null : new Date();
      const checkpoint = await jobs.updateMany({
        where: owned,
        data: {
          cursor: job.cursor,
          updatedCount: job.updatedCount,
          failedCount: job.failedCount,
          failures: job.failures,
          completedAt: job.completedAt,
        },
      });
      if (!checkpoint.count) return reply(503, { status: "retry_pending" });
      if (job.completedAt) return finish(job);
      if (nextReportAt > Date.now()) {
        retryAt = nextReportAt;
        return rateLimited(retryAt, job);
      }
    }
    return reply(503, { status: "retry_pending", updated: job.updatedCount, failed: job.failedCount });
  } catch (error) {
    if (!error?.retryAt) throw error;
    retryAt = error.retryAt;
    console.warn("Product sales sync throttled", { shop, retryAt: new Date(retryAt).toISOString() });
    return rateLimited(retryAt, job);
  } finally {
    await jobs.updateMany({ where: owned, data: { leaseToken: null, leaseUntil: new Date(retryAt ?? Date.now()) } });
  }
}

function rateLimited(retryAt, job) {
  const retryAfter = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
  return reply(429, {
    status: "shopify_rate_limited",
    retryAt: new Date(retryAt).toISOString(),
    updated: job?.updatedCount,
    failed: job?.failedCount,
  }, { "Retry-After": String(retryAfter) });
}

function finish(job) {
  return reply(job.failedCount ? 422 : 200, {
    status: job.failedCount ? "completed_with_errors" : "completed",
    scheduledAt: job.scheduledAt,
    since: `${job.reportDate.slice(0, 4)}-01-01`,
    until: job.reportDate,
    updated: job.updatedCount,
    failed: job.failedCount,
    failures: job.failures,
  });
}

function hash(value) {
  return createHash("sha256").update(value).digest();
}

function reply(status, body, headers) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
