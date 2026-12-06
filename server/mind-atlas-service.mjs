import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { URL } from "node:url";
import {
  buildEntitlement,
  createCloudNotebook,
  deleteCloudNotebook,
  deleteExpiredSessions,
  ensureCreditAccount,
  getCloudNotebook,
  getCloudNotebookByShareToken,
  getSessionUser,
  getUserAiPreference,
  getUserSubscription,
  insertProductEvents,
  listCloudNotebooks,
  renameCloudNotebook,
  forgetStripeEvent,
  isSubscriptionActive,
  markStripeEventProcessed,
  markStripeEventProcessing,
  migrateDatabase,
  MONTHLY_CREDIT_MICRO_USD,
  recordUsageEvent,
  recordAnalyticsIngestStats,
  reserveCredit,
  saveUserAiPreference,
  refundStaleCreditReservations,
  settleCreditReservation,
  shareCloudNotebook,
  updateCloudNotebook,
  upsertGoogleUser,
  upsertSubscriptionByStripeCustomer,
  upsertSubscriptionByUserId,
  createSession,
  deleteSession,
} from "./service-db.mjs";
import { getEnv, parseJsonEnv, parseListEnv, readIntEnv, serviceRootDir } from "./service-config.mjs";
import { estimateModelPrice, estimateTokenCostMicroUsd, mergeModelPrices, modelGeneration, priceForInputTokens, resolveExactModelPrice } from "./model-pricing.mjs";
import { modelPriceAtTime, settleModelTokenUsage } from "./model-billing.mjs";
import { hostedModelLifecycle } from "./model-lifecycle.mjs";
import { stripePatchFromStripeSubscription } from "./stripe-subscription.mjs";
import {
  AnalyticsValidationError,
  analyticsEnabled,
  clientAnalyticsEnabled,
  hmacIdentifier,
  normalizeClientAnalyticsBatch,
  recordServerAnalyticsEventSafe,
} from "./analytics.mjs";
import {
  buildPromotionRedirect,
  decodePromotionContext,
  encodePromotionContext,
  promotionContextFromGoogleStart,
} from "./promotion-attribution.mjs";
import { fetchSupportedShogiSource } from "./shogi-source.mjs";
import { createSpatialRoutes, migrateSpatialDatabase } from "./spatial-service.mjs";

const serviceHost = getEnv("MIND_ATLAS_SERVICE_HOST", "127.0.0.1");
const servicePort = readIntEnv("MIND_ATLAS_SERVICE_PORT", 8788);
const publicOrigin = getEnv("MIND_ATLAS_PUBLIC_ORIGIN", "https://mind-atlas.org").replace(/\/+$/, "");
const distDir = path.resolve(serviceRootDir, getEnv("MIND_ATLAS_DIST_DIR", "dist"));
// Mind Atlas (Cards) is served under /card/ on every host: embedded in the universe
// on mind-atlas.org, and on its own at card.mind-atlas.org (whose DIST_DIR is this one).
const CARD_BASE_PATH = "/card";
const cardDistDir = path.resolve(serviceRootDir, getEnv("MIND_ATLAS_CARD_DIST_DIR", "dist-spatial"));
const sessionCookieName = "ma_session";
const oauthStateCookieName = "ma_oauth_state";
const oauthReturnCookieName = "ma_oauth_return";
const oauthAttributionCookieName = "ma_oauth_attribution";
const adminTrafficCookieName = "ma_admin_traffic";
const cookieSecure = getEnv("MIND_ATLAS_COOKIE_SECURE", publicOrigin.startsWith("https://") ? "1" : "0") !== "0";
const googleClientId = getEnv("GOOGLE_CLIENT_ID");
const googleClientSecret = getEnv("GOOGLE_CLIENT_SECRET");
const stripeSecretKey = getEnv("STRIPE_SECRET_KEY");
const stripeWebhookSecret = getEnv("STRIPE_WEBHOOK_SECRET");
const stripePriceId = getEnv("STRIPE_PRICE_ID");
const stripePortalReturnPath = getEnv("MIND_ATLAS_STRIPE_PORTAL_RETURN_PATH", "/");
const openAiApiKey = getEnv("MIND_ATLAS_OPENAI_API_KEY", getEnv("OPENAI_API_KEY"));
const openAiBaseUrl = getEnv("MIND_ATLAS_OPENAI_BASE_URL", "https://api.openai.com/v1").replace(/\/+$/, "");
const realtimeModel = getEnv("MIND_ATLAS_REALTIME_MODEL", "gpt-realtime-2");
const realtimeVoice = getEnv("MIND_ATLAS_REALTIME_VOICE", "marin");
const realtimeTranscriptionModel = getEnv("MIND_ATLAS_REALTIME_TRANSCRIPTION_MODEL", "gpt-4o-transcribe");
const transcriptionModel = getEnv("MIND_ATLAS_TRANSCRIPTION_MODEL", "gpt-4o-transcribe");
const maxOutputTokens = readIntEnv("MIND_ATLAS_SERVICE_MAX_OUTPUT_TOKENS", 4096);
// Models that think before they answer spend output tokens on the thinking.
// DeepSeek V4 Pro used ~4k tokens just deciding how to file 11 notes, hit the
// 4096 cap, and came back with neither text nor a tool call.
const reasoningMaxOutputTokens = readIntEnv("MIND_ATLAS_SERVICE_REASONING_MAX_OUTPUT_TOKENS", 16384);
const realtimeMaxOutputTokens = readIntEnv("MIND_ATLAS_REALTIME_MAX_OUTPUT_TOKENS", 512);
const realtimeMaxSessionSeconds = readIntEnv("MIND_ATLAS_REALTIME_MAX_SESSION_SECONDS", 300);
// Voice is billed for the time it actually ran. The session reservation is only a hold;
// what is kept is duration x rate, floored at the minimum and capped by the hold.
const realtimeUsdPerMinute = Number(getEnv("MIND_ATLAS_REALTIME_USD_PER_MINUTE", "0.12")) || 0.12;
const realtimeMinMicroUsd = readIntEnv("MIND_ATLAS_REALTIME_MIN_MICRO_USD", 20_000);

// ── Decision model (TypeSafe Jev): typed values with probabilities, never prose.
// Classification, scoring and tool picking live here instead of on a chat model, which is
// what makes them roughly fifty times cheaper and an order of magnitude faster.
const decisionApiKey = getEnv("MIND_ATLAS_TYPESAFE_API_KEY", getEnv("TYPESAFE_API_KEY"));
const decisionBaseUrl = getEnv("MIND_ATLAS_TYPESAFE_BASE_URL", "https://api.typesafe.ai/v1").replace(/\/+$/, "");
const decisionProviderId = "typesafe";
const decisionModel = getEnv("MIND_ATLAS_DECISION_MODEL", "jev-latest");
// The API allows 64k tokens for the state plus every question; stay well inside it.
const decisionMaxChars = readIntEnv("MIND_ATLAS_DECISION_MAX_CHARS", 60_000);
const decisionMaxQuestions = readIntEnv("MIND_ATLAS_DECISION_MAX_QUESTIONS", 120);
const decisionTimeoutMs = readIntEnv("MIND_ATLAS_DECISION_TIMEOUT_MS", 20_000);

const highCostMaxOutputTokens = readIntEnv("MIND_ATLAS_SERVICE_HIGH_COST_MAX_OUTPUT_TOKENS", 2048);
const highCostOutputUsdPer1m = Number(getEnv("MIND_ATLAS_SERVICE_HIGH_COST_OUTPUT_USD_PER_1M", "50"));
const realtimeSessionMicroUsd = readIntEnv("MIND_ATLAS_REALTIME_SESSION_MICRO_USD", 750_000);
const transcriptionMinMicroUsd = readIntEnv("MIND_ATLAS_TRANSCRIPTION_MIN_MICRO_USD", 2_000);
const transcriptionUsdPerMinute = Number(getEnv("MIND_ATLAS_TRANSCRIPTION_USD_PER_MINUTE", "0.006"));
const webSearchMinMicroUsd = readIntEnv("MIND_ATLAS_WEB_SEARCH_MIN_MICRO_USD", 15_000);
const defaultInputUsdPer1m = Number(getEnv("MIND_ATLAS_DEFAULT_INPUT_USD_PER_1M", "1.5"));
const defaultOutputUsdPer1m = Number(getEnv("MIND_ATLAS_DEFAULT_OUTPUT_USD_PER_1M", "8"));
const modelPrices = mergeModelPrices(parseJsonEnv("MIND_ATLAS_MODEL_PRICES_JSON", {}));
const modelPricePolicy = getEnv("MIND_ATLAS_MODEL_PRICE_POLICY", "allow-default").toLowerCase();
const jsonBodyMaxBytes = readIntEnv("MIND_ATLAS_SERVICE_JSON_MAX_BYTES", 2 * 1024 * 1024);
const cloudNotebookMaxBytes = readIntEnv("MIND_ATLAS_CLOUD_NOTEBOOK_MAX_BYTES", 10 * 1024 * 1024);
const formBodyMaxBytes = readIntEnv("MIND_ATLAS_SERVICE_FORM_MAX_BYTES", 28 * 1024 * 1024);
const stripeWebhookMaxBytes = readIntEnv("MIND_ATLAS_STRIPE_WEBHOOK_MAX_BYTES", 1024 * 1024);
const stripeWebhookToleranceSeconds = readIntEnv("MIND_ATLAS_STRIPE_WEBHOOK_TOLERANCE_SECONDS", 300);
const chatInputMaxChars = readIntEnv("MIND_ATLAS_SERVICE_CHAT_INPUT_MAX_CHARS", 300_000);
const chatReserveCharsPerToken = Math.max(1, Number(getEnv("MIND_ATLAS_SERVICE_CHAT_RESERVE_CHARS_PER_TOKEN", "2")) || 2);
const maxRequestEstimateMicroUsd = readIntEnv("MIND_ATLAS_SERVICE_MAX_REQUEST_ESTIMATE_MICRO_USD", 2_000_000);
const webSearchQueryMaxChars = readIntEnv("MIND_ATLAS_WEB_SEARCH_MAX_QUERY_CHARS", 1000);
const providerModelFetchEnabled = readBoolEnv("MIND_ATLAS_PROVIDER_MODEL_FETCH", true);
const providerModelCacheMs = readIntEnv("MIND_ATLAS_PROVIDER_MODEL_CACHE_MS", 5 * 60 * 1000);
const providerModelRefreshMs = readIntEnv("MIND_ATLAS_PROVIDER_MODEL_REFRESH_MS", providerModelCacheMs);
const providerModelFetchTimeoutMs = readIntEnv("MIND_ATLAS_PROVIDER_MODEL_FETCH_TIMEOUT_MS", 10_000);
const providerModelMaxCount = readIntEnv("MIND_ATLAS_PROVIDER_MODEL_MAX_COUNT", 80);
const ipRateLimitWindowMs = readIntEnv("MIND_ATLAS_RATE_LIMIT_WINDOW_MS", 60_000);
const ipRateLimitMax = readIntEnv("MIND_ATLAS_RATE_LIMIT_IP_MAX", 180);
const authRateLimitMax = readIntEnv("MIND_ATLAS_RATE_LIMIT_AUTH_MAX", 20);
const userAiRateLimitMax = readIntEnv("MIND_ATLAS_RATE_LIMIT_USER_AI_MAX", 30);
const userAiConcurrentRequests = readIntEnv("MIND_ATLAS_AI_CONCURRENT_REQUESTS", 2);
const realtimeConcurrentSessions = readIntEnv("MIND_ATLAS_REALTIME_CONCURRENT_SESSIONS", 1);
const shogiEngineUrl = getEnv("MIND_ATLAS_SHOGI_ENGINE_URL", "http://127.0.0.1:8787").replace(/\/+$/, "");
const shogiAnalysisMovetimeMs = readIntEnv("MIND_ATLAS_SHOGI_ANALYSIS_MOVETIME_MS", 5000);
const shogiAnalysisTimeoutMs = readIntEnv("MIND_ATLAS_SHOGI_ANALYSIS_TIMEOUT_MS", 30000);
const shogiAnalysisRateLimitMax = readIntEnv("MIND_ATLAS_RATE_LIMIT_SHOGI_ANALYSIS_MAX", 10);
const shogiAnalysisConcurrentRequests = readIntEnv("MIND_ATLAS_SHOGI_ANALYSIS_CONCURRENT_REQUESTS", 1);
// The evaluation file is what decides the answer, so it is the "model" in
// analytics; YaneuraOu is only the search that drives it.
const SHOGI_ENGINE_MODEL = "tuyoura11micro";
const SHOGI_ENGINE_ID = `yaneuraou-${SHOGI_ENGINE_MODEL}`;
const SHOGI_ENGINE_LABEL = "やねうら王 + つようら王11micro";
const shogiAnalysisPvMaxLength = readIntEnv("MIND_ATLAS_SHOGI_ANALYSIS_PV_MAX", 24);
const shogiAnalysisEnabled = readBoolEnv("MIND_ATLAS_SHOGI_ANALYSIS_ENABLED", true);
const sessionIdleDays = readIntEnv("MIND_ATLAS_SESSION_IDLE_DAYS", 7);
const staleReservationMinutes = readIntEnv("MIND_ATLAS_STALE_RESERVATION_MINUTES", 30);
const maintenanceIntervalMs = readIntEnv("MIND_ATLAS_MAINTENANCE_INTERVAL_MS", 5 * 60 * 1000);
const cloudNotebookMaxNodes = readIntEnv("MIND_ATLAS_CLOUD_NOTEBOOK_MAX_NODES", 5000);
const analyticsEventMaxBytes = readIntEnv("MIND_ATLAS_ANALYTICS_EVENT_MAX_BYTES", 32 * 1024);
const analyticsIpMax = readIntEnv("MIND_ATLAS_ANALYTICS_IP_MAX", 60);
const analyticsHmacKey = getEnv("MIND_ATLAS_ANALYTICS_HMAC_KEY");
const stagingMockAuth = readBoolEnv("MIND_ATLAS_STAGING_MOCK_AUTH", false);
const stagingMockBilling = readBoolEnv("MIND_ATLAS_STAGING_MOCK_BILLING", false);
const stagingMockProviders = readBoolEnv("MIND_ATLAS_STAGING_MOCK_PROVIDERS", false);
// Declared here because it needs the staging switch above: with mocks on, the decision
// model answers locally, so the harness runs without a TypeSafe key.
const decisionConfigured = stagingMockProviders || isUsableServiceSecret(decisionApiKey);
const stagingMockEmail = getEnv("MIND_ATLAS_STAGING_MOCK_EMAIL", "staging-user@example.test");
const stagingMockName = getEnv("MIND_ATLAS_STAGING_MOCK_NAME", "Staging User");
const openAiApiKeyUsable = isUsableServiceSecret(openAiApiKey);

const providerCatalog = createProviderCatalog();
const providerModelCache = new Map();
const providerModelShutdowns = new Map();
const providerModelInflight = new Map();
const providerModelProbeCache = new Map();
const openAiTokenParamByModel = new Map();
const rateLimitBuckets = new Map();
const userConcurrencyCounts = new Map();
const activeRealtimeSessions = new Map();
const openRealtimeSessions = new Map();

assertSafeProductionConfig();
await migrateDatabase();
// 空間UI（MindAtlas β）用のテーブルを追加する。既存テーブルは変更しない。
await migrateSpatialDatabase();
// MIND_ATLAS_MAINTENANCE_INTERVAL_MS=0 のサービス（同じ DB を共有する β）は、
// セッション削除やクレジット返金を本体に任せて二重実行しない。
if (maintenanceIntervalMs > 0) await runServiceMaintenanceOnce("startup");

const server = http.createServer(async (request, response) => {
  try {
    enforceRateLimit(request);
    setCors(request, response);
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }

    const url = new URL(request.url ?? "/", publicOrigin);
    enforceBrowserOrigin(request, url);

    if (request.method === "GET" || request.method === "HEAD") {
      const canonicalRedirect = buildCanonicalPageRedirect(url.pathname, url.searchParams);
      if (canonicalRedirect) {
        redirectResponse(response, `${publicOrigin}${canonicalRedirect}`, 301);
        return;
      }
    }

    if (request.method === "GET") {
      const promotionRedirect = buildPromotionRedirect(url.pathname, url.searchParams);
      if (promotionRedirect) {
        redirectResponse(response, `${publicOrigin}${promotionRedirect.location}`);
        return;
      }
    }

    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        service: "mind-atlas-service",
        publicService: true,
        spatial: true,
        configured: {
          google: stagingMockAuth || Boolean(googleClientId && googleClientSecret),
          stripe: stagingMockBilling || Boolean(stripeSecretKey && stripePriceId),
          openai: stagingMockProviders || openAiApiKeyUsable,
          anthropic: providerCatalog.some((provider) => provider.id === "anthropic" && provider.configured),
          deepseek: providerCatalog.some((provider) => provider.id === "deepseek" && provider.configured),
          decide: decisionConfigured,
          stagingMocks: {
            auth: stagingMockAuth,
            billing: stagingMockBilling,
            providers: stagingMockProviders,
          },
        },
        providers: providerCatalog.map((provider) => ({
          id: provider.id,
          label: provider.label,
          configured: provider.configured,
        })),
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/service/session") {
      const user = await authenticate(request);
      const session = await createSessionResponse(user);
      setCookie(response, adminTrafficCookieName, user?.role === "admin" ? "1" : "", {
        maxAge: user?.role === "admin" ? 30 * 24 * 60 * 60 : 0,
      });
      sendJson(response, 200, session);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/analytics/events") {
      await handleAnalyticsEvents(request, response);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/chat/options") {
      sendJson(response, 200, await createChatOptionsResponse());
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/analytics/config") {
      sendJson(response, 200, { enabled: clientAnalyticsEnabled() });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/auth/google/start") {
      await handleGoogleStart(request, response, url);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/auth/google/callback") {
      await handleGoogleCallback(request, response, url);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/auth/logout") {
      const token = parseCookies(request.headers.cookie)[sessionCookieName];
      await deleteSession(token);
      setCookie(response, sessionCookieName, "", { maxAge: 0 });
      setCookie(response, adminTrafficCookieName, "", { maxAge: 0 });
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/billing/checkout") {
      await handleBillingCheckout(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/billing/portal") {
      await handleBillingPortal(request, response);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/billing/mock-checkout") {
      await handleMockBillingCheckout(request, response, url);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/billing/stripe/webhook") {
      await handleStripeWebhook(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/account/ai-preference") {
      await handleSaveAiPreference(request, response);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cloud/notebooks") {
      await handleCloudNotebookList(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cloud/notebooks") {
      await handleCloudNotebookSave(request, response);
      return;
    }

    if (url.pathname.startsWith("/api/cloud/notebooks/")) {
      const cloudNotebookPath = url.pathname.slice("/api/cloud/notebooks/".length);
      if (request.method === "POST" && cloudNotebookPath.endsWith("/share")) {
        await handleCloudNotebookShareExisting(request, response, cloudNotebookPath.slice(0, -"/share".length));
        return;
      }
      if (request.method === "PATCH") {
        await handleCloudNotebookUpdate(request, response, cloudNotebookPath);
        return;
      }
      if (request.method === "DELETE") {
        await handleCloudNotebookDelete(request, response, cloudNotebookPath);
        return;
      }
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/cloud/notebooks/")) {
      await handleCloudNotebookLoad(request, response, url.pathname.slice("/api/cloud/notebooks/".length));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/share/notebooks") {
      await handleCloudNotebookShare(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/board-records/shogi/source") {
      await handleShogiSourceImport(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/board-records/shogi/analyze") {
      await handleShogiAnalysis(request, response);
      return;
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/share/notebooks/")) {
      await handleCloudNotebookPublicLoad(request, response, url.pathname.slice("/api/share/notebooks/".length));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/ai/decide") {
      await handleDecide(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/ai/text-partner-turn") {
      await handleTextPartnerTurn(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/realtime/calls") {
      await handleRealtimeCall(request, response);
      return;
    }

    if (request.method === "POST" && /^\/api\/realtime\/calls\/[A-Za-z0-9_-]+\/end$/.test(url.pathname)) {
      await handleRealtimeCallEnd(request, response, url.pathname.split("/")[4]);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/audio/transcriptions") {
      await handleAudioTranscription(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/tools/web-search") {
      await handleWebSearch(request, response);
      return;
    }

    if (await getSpatialRoutes().handle(request, response, url)) {
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      sendJson(response, 404, createServiceErrorPayload(new ServiceError(404, "not_found", "Not found")));
      return;
    }

    if (request.method === "GET" || request.method === "HEAD") {
      if (url.pathname === CARD_BASE_PATH) {
        response.writeHead(301, { Location: `${CARD_BASE_PATH}/${url.search}` });
        response.end();
        return;
      }
      if (url.pathname.startsWith(`${CARD_BASE_PATH}/`)) {
        const cardPath = url.pathname.slice(CARD_BASE_PATH.length);
        // A shared card space is a page of the card app, not a missing file.
        const sharePage = /^\/s\/[A-Za-z0-9_-]{8,}\/?$/.test(cardPath);
        await serveStatic(response, request.method, sharePage ? "/index.html" : cardPath, cardDistDir);
        return;
      }
      await serveStatic(response, request.method, url.pathname);
      return;
    }

    sendJson(response, 405, createServiceErrorPayload(new ServiceError(405, "method_not_allowed", "Method not allowed")));
  } catch (error) {
    const status = error instanceof ServiceError ? error.status : 500;
    const message = error instanceof Error ? error.message : "Mind Atlas service failed";
    if (status >= 500) console.error(error);
    sendJson(response, status, createServiceErrorPayload(error, status, message));
  }
});

server.listen(servicePort, serviceHost, () => {
  console.log(`Mind Atlas service listening on http://${serviceHost}:${servicePort}`);
  console.log(`Public origin: ${publicOrigin}`);
  console.log(`Static dist: ${distDir}`);
  console.log(`Card app dist: ${cardDistDir} (served under ${CARD_BASE_PATH}/)`);
});
scheduleProviderModelRefresh();
scheduleServiceMaintenance();

let spatialRoutes = null;
function getSpatialRoutes() {
  // ServiceError はファイル末尾で宣言されるので、最初のリクエスト時に組み立てる
  spatialRoutes ??= createSpatialRoutes({
    ServiceError,
    authenticate,
    requireUser,
    readRawBody,
    sendJson,
    consumeRateLimit,
    requestClientIp,
    serveStatic,
    publicOrigin,
    openAiApiKey: openAiApiKeyUsable ? openAiApiKey : "",
    openAiBaseUrl,
    mockProviders: stagingMockProviders,
  });
  return spatialRoutes;
}

function assertSafeProductionConfig() {
  if (!isProductionOrigin()) return;
  const enabledMocks = [
    stagingMockAuth ? "MIND_ATLAS_STAGING_MOCK_AUTH" : "",
    stagingMockBilling ? "MIND_ATLAS_STAGING_MOCK_BILLING" : "",
    stagingMockProviders ? "MIND_ATLAS_STAGING_MOCK_PROVIDERS" : "",
  ].filter(Boolean);
  if (enabledMocks.length) {
    throw new Error(`Refusing to start production service with staging mocks enabled: ${enabledMocks.join(", ")}`);
  }
  if (!cookieSecure) throw new Error("Refusing to start production service without secure cookies");
  if ((analyticsEnabled() || clientAnalyticsEnabled()) && analyticsHmacKey.length < 32) {
    throw new Error("MIND_ATLAS_ANALYTICS_HMAC_KEY must contain at least 32 characters when analytics is enabled");
  }
  if (modelPricePolicy !== "require-model") {
    throw new Error("Refusing to start production service unless MIND_ATLAS_MODEL_PRICE_POLICY=require-model");
  }
  if (realtimeMaxOutputTokens < 1 || realtimeMaxOutputTokens > 4096) {
    throw new Error("MIND_ATLAS_REALTIME_MAX_OUTPUT_TOKENS must be between 1 and 4096");
  }
  if (realtimeMaxSessionSeconds < 30 || realtimeMaxSessionSeconds > 1800) {
    throw new Error("MIND_ATLAS_REALTIME_MAX_SESSION_SECONDS must be between 30 and 1800");
  }
}

function isProductionOrigin() {
  const origin = new URL(publicOrigin);
  return origin.protocol === "https:" && !["localhost", "127.0.0.1", "::1"].includes(origin.hostname);
}

async function runServiceMaintenanceOnce(reason) {
  try {
    const [deletedSessions, refundedReservations] = await Promise.all([
      deleteExpiredSessions(sessionIdleDays),
      refundStaleCreditReservations({ olderThanMinutes: staleReservationMinutes }),
    ]);
    if (deletedSessions || refundedReservations) {
      console.log(`Mind Atlas service maintenance (${reason}): deletedSessions=${deletedSessions} refundedReservations=${refundedReservations}`);
    }
  } catch (error) {
    console.error(`Mind Atlas service maintenance failed (${reason})`, error);
  }
}

function scheduleServiceMaintenance() {
  if (maintenanceIntervalMs <= 0) return;
  const timer = setInterval(() => {
    void runServiceMaintenanceOnce("interval");
  }, maintenanceIntervalMs);
  timer.unref?.();
}

function enforceRateLimit(request) {
  const url = new URL(request.url ?? "/", publicOrigin);
  if (url.pathname === "/health") return;
  const ip = requestClientIp(request);
  consumeRateLimit(`ip:${ip}`, ipRateLimitMax, ipRateLimitWindowMs);
  if (url.pathname.startsWith("/api/auth/")) {
    consumeRateLimit(`auth:${ip}`, authRateLimitMax, 10 * 60 * 1000);
  }
}

function enforceUserRateLimit(userId, scope, maxRequests) {
  consumeRateLimit(`user:${scope}:${userId}`, maxRequests, ipRateLimitWindowMs);
}

function consumeRateLimit(key, maxRequests, windowMs) {
  if (maxRequests <= 0 || windowMs <= 0) return;
  const now = Date.now();
  const current = rateLimitBuckets.get(key);
  if (!current || current.resetAt <= now) {
    rateLimitBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  if (current.count >= maxRequests) {
    throw new ServiceError(429, "Rate limit exceeded");
  }
  current.count += 1;
}

function requestClientIp(request) {
  const forwardedFor = stringValue(request.headers["x-forwarded-for"]).split(",")[0]?.trim();
  return forwardedFor || stringValue(request.headers["x-real-ip"]) || request.socket?.remoteAddress || "unknown";
}

function enterUserConcurrency(key, limit) {
  if (limit <= 0) return () => {};
  const count = userConcurrencyCounts.get(key) ?? 0;
  if (count >= limit) throw new ServiceError(429, "Too many concurrent AI requests");
  userConcurrencyCounts.set(key, count + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (userConcurrencyCounts.get(key) ?? 1) - 1);
    if (next) userConcurrencyCounts.set(key, next);
    else userConcurrencyCounts.delete(key);
  };
}

function attachReleaseOnResponse(response, release) {
  let released = false;
  const once = () => {
    if (released) return;
    released = true;
    release();
  };
  response.once?.("finish", once);
  response.once?.("close", once);
  response.once?.("error", once);
}

function enterRealtimeSession(userId) {
  if (realtimeConcurrentSessions <= 0) return () => {};
  const key = `realtime:${userId}`;
  const now = Date.now();
  const existing = (activeRealtimeSessions.get(key) ?? []).filter((item) => item.expiresAt > now);
  if (existing.length >= realtimeConcurrentSessions) {
    activeRealtimeSessions.set(key, existing);
    throw new ServiceError(429, "Too many concurrent Realtime sessions");
  }
  const entry = { id: crypto.randomUUID(), expiresAt: now + realtimeMaxSessionSeconds * 1000 };
  existing.push(entry);
  activeRealtimeSessions.set(key, existing);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = (activeRealtimeSessions.get(key) ?? []).filter((item) => item.id !== entry.id && item.expiresAt > Date.now());
    if (next.length) activeRealtimeSessions.set(key, next);
    else activeRealtimeSessions.delete(key);
  };
  const timer = setTimeout(release, realtimeMaxSessionSeconds * 1000);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
    release();
  };
}

async function handleGoogleStart(_request, response, url) {
  const returnTo = safeReturnPath(url.searchParams.get("returnTo") || "/");
  const attribution = promotionContextFromGoogleStart(returnTo, url.searchParams.get("trigger"));
  if (stagingMockAuth) {
    await handleMockGoogleLogin(response, returnTo, attribution);
    return;
  }
  if (!googleClientId || !googleClientSecret) throw new ServiceError(503, "Google OAuth is not configured");
  const state = crypto.randomBytes(24).toString("base64url");
  setCookie(response, oauthStateCookieName, state, { maxAge: 600 });
  setCookie(response, oauthReturnCookieName, returnTo, { maxAge: 600 });
  setCookie(response, oauthAttributionCookieName, encodePromotionContext(attribution), { maxAge: 600 });
  const redirect = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  redirect.searchParams.set("client_id", googleClientId);
  redirect.searchParams.set("redirect_uri", `${publicOrigin}/api/auth/google/callback`);
  redirect.searchParams.set("response_type", "code");
  redirect.searchParams.set("scope", "openid email profile");
  redirect.searchParams.set("state", state);
  redirect.searchParams.set("access_type", "offline");
  redirect.searchParams.set("prompt", "select_account");
  redirectResponse(response, redirect.toString());
}

async function handleGoogleCallback(request, response, url) {
  const cookies = parseCookies(request.headers.cookie);
  const attribution = decodePromotionContext(cookies[oauthAttributionCookieName]);
  const expectedState = cookies[oauthStateCookieName];
  const receivedState = url.searchParams.get("state") ?? "";
  if (!expectedState || expectedState !== receivedState) throw new ServiceError(400, "Google OAuth state did not match");
  const code = url.searchParams.get("code") ?? "";
  if (!code) throw new ServiceError(400, "Google OAuth code is missing");

  const token = await fetchFormJson("https://oauth2.googleapis.com/token", {
    code,
    client_id: googleClientId,
    client_secret: googleClientSecret,
    redirect_uri: `${publicOrigin}/api/auth/google/callback`,
    grant_type: "authorization_code",
  });
  const accessToken = stringValue(token.access_token);
  if (!accessToken) throw new ServiceError(502, "Google OAuth token response did not include an access token");
  const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const profile = await readUpstreamJson(profileResponse);
  const email = stringValue(profile.email);
  const sub = stringValue(profile.sub);
  if (!email || !sub) throw new ServiceError(502, "Google profile did not include email/sub");
  if (profile.email_verified !== true) throw new ServiceError(403, "Google account email is not verified");
  const user = await upsertGoogleUser({
    sub,
    email,
    name: stringValue(profile.name),
    picture: stringValue(profile.picture),
  });
  if (user.created) {
    await recordServerAnalyticsEventSafe("google_user_created", {
      eventId: `google-user-created:${user.id}`,
      userId: user.id,
      pageGroup: "app",
      attribution,
      properties: { trigger: attribution.trigger },
    });
  }
  await recordServerAnalyticsEventSafe("google_login_completed", {
    eventId: `google-login:${receivedState}`,
    userId: user.id,
    pageGroup: "app",
    attribution,
    properties: { trigger: attribution.trigger },
  });
  const sessionToken = await createSession(user.id);
  setCookie(response, sessionCookieName, sessionToken, { maxAge: 30 * 24 * 60 * 60 });
  setCookie(response, oauthStateCookieName, "", { maxAge: 0 });
  const returnTo = safeReturnPath(cookies[oauthReturnCookieName] || "/");
  setCookie(response, oauthReturnCookieName, "", { maxAge: 0 });
  setCookie(response, oauthAttributionCookieName, "", { maxAge: 0 });
  redirectResponse(response, `${publicOrigin}${returnTo}`);
}

async function handleMockGoogleLogin(response, returnTo, attribution) {
  const user = await upsertGoogleUser({
    sub: getEnv("MIND_ATLAS_STAGING_MOCK_GOOGLE_SUB", "mock-google-staging-user"),
    email: stagingMockEmail,
    name: stagingMockName,
    picture: "",
  });
  if (user.created) {
    await recordServerAnalyticsEventSafe("google_user_created", {
      eventId: `google-user-created:${user.id}`,
      userId: user.id,
      pageGroup: "app",
      attribution,
      properties: { trigger: attribution.trigger },
    });
  }
  await recordServerAnalyticsEventSafe("google_login_completed", {
    eventId: `mock-google-login:${crypto.randomUUID()}`,
    userId: user.id,
    pageGroup: "app",
    attribution,
    properties: { trigger: attribution.trigger },
  });
  const sessionToken = await createSession(user.id);
  setCookie(response, sessionCookieName, sessionToken, { maxAge: 30 * 24 * 60 * 60 });
  redirectResponse(response, `${publicOrigin}${returnTo}`);
}

async function handleAnalyticsEvents(request, response) {
  if (!clientAnalyticsEnabled()) {
    response.writeHead(204).end();
    return;
  }
  const ip = requestClientIp(request);
  consumeRateLimit(`analytics:${ip}`, analyticsIpMax, ipRateLimitWindowMs);
  const payload = await readJson(request, analyticsEventMaxBytes);
  const user = await authenticate(request);
  let events;
  try {
    events = normalizeClientAnalyticsBatch(payload, { userId: user?.role === "admin" ? null : user?.id ?? null });
  } catch (error) {
    if (error instanceof AnalyticsValidationError) {
      await recordAnalyticsIngestStats({ rejected: Array.isArray(payload?.events) ? Math.max(1, Math.min(20, payload.events.length)) : 1 });
      throw new ServiceError(400, "analytics_event_rejected", error.message);
    }
    throw error;
  }
  if (user?.role === "admin") {
    response.writeHead(204).end();
    return;
  }
  const result = await insertProductEvents(events);
  await recordAnalyticsIngestStats({ accepted: result.inserted, duplicates: result.duplicates });
  sendJson(response, 200, result);
}

async function handleBillingCheckout(request, response) {
  const user = await requireUser(request);
  if (stagingMockBilling) {
    sendJson(response, 200, { url: `${publicOrigin}/api/billing/mock-checkout?returnTo=${encodeURIComponent("/?billing=success")}` });
    return;
  }
  if (!stripeSecretKey || !stripePriceId) throw new ServiceError(503, "Stripe Billing is not configured");
  const subscription = await getUserSubscription(user.id);
  const params = {
    mode: "subscription",
    success_url: `${publicOrigin}/?billing=success`,
    cancel_url: `${publicOrigin}/?billing=cancelled`,
    client_reference_id: user.id,
    customer_email: subscription?.stripe_customer_id ? undefined : user.email,
    customer: subscription?.stripe_customer_id,
    "line_items[0][price]": stripePriceId,
    "line_items[0][quantity]": "1",
    "subscription_data[metadata][mind_atlas_user_id]": user.id,
    "metadata[mind_atlas_user_id]": user.id,
  };
  const checkout = await stripeFormRequest("/v1/checkout/sessions", compactObject(params));
  sendJson(response, 200, { url: checkout.url });
}

async function handleBillingPortal(request, response) {
  const user = await requireUser(request);
  if (stagingMockBilling) {
    sendJson(response, 200, { url: `${publicOrigin}/?billing=portal-mock` });
    return;
  }
  if (!stripeSecretKey) throw new ServiceError(503, "Stripe Billing is not configured");
  const subscription = await getUserSubscription(user.id);
  if (!subscription?.stripe_customer_id) throw new ServiceError(400, "Stripe customer is not available yet");
  const portal = await stripeFormRequest("/v1/billing_portal/sessions", {
    customer: subscription.stripe_customer_id,
    return_url: `${publicOrigin}${safeReturnPath(stripePortalReturnPath)}`,
  });
  sendJson(response, 200, { url: portal.url });
}

async function handleMockBillingCheckout(request, response, url) {
  if (!stagingMockBilling) throw new ServiceError(404, "Not found");
  const user = await requireUser(request);
  const startedAt = Math.floor(Date.now() / 1000);
  const periodSeconds = readIntEnv("MIND_ATLAS_STAGING_MOCK_PERIOD_SECONDS", 30 * 24 * 60 * 60);
  await upsertSubscriptionByUserId(user.id, {
    stripeCustomerId: `mock_cus_${user.id}`,
    stripeSubscriptionId: `mock_sub_${user.id}`,
    status: "active",
    priceId: stripePriceId || "mock_price_monthly_10_usd",
    currentPeriodStart: new Date(startedAt * 1000).toISOString(),
    currentPeriodEnd: new Date((startedAt + periodSeconds) * 1000).toISOString(),
    cancelAtPeriodEnd: false,
  });
  redirectResponse(response, `${publicOrigin}${safeReturnPath(url.searchParams.get("returnTo") || "/?billing=success")}`);
}

async function handleStripeWebhook(request, response) {
  if (!stripeWebhookSecret) throw new ServiceError(503, "Stripe webhook secret is not configured");
  const rawBody = await readRawBody(request, stripeWebhookMaxBytes);
  verifyStripeSignature(rawBody, request.headers["stripe-signature"] ?? "");
  const event = JSON.parse(rawBody.toString("utf8"));
  const eventId = stringValue(event.id);
  if (eventId) {
    const shouldProcess = await markStripeEventProcessing(eventId, stringValue(event.type));
    if (!shouldProcess) {
      sendJson(response, 200, { received: true, duplicate: true });
      return;
    }
  }
  try {
    await applyStripeEvent(event);
    await markStripeEventProcessed(eventId);
  } catch (error) {
    await forgetStripeEvent(eventId);
    throw error;
  }
  sendJson(response, 200, { received: true });
}

async function handleCloudNotebookList(request, response) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud", 60);
  const result = await listCloudNotebooks(user.id, cloudNotebookMaxBytes);
  sendJson(response, 200, {
    directory: "Mind Atlas cloud text storage",
    notebooks: result.notebooks.map(formatCloudNotebookEntry),
    quota: result.quota,
  });
}

async function handleCloudNotebookSave(request, response) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud", 30);
  const payload = await readJson(request, cloudNotebookMaxBytes + 64 * 1024);
  const { data, title, fileFormat, sizeBytes } = normalizeCloudNotebookPayload(payload);
  const result = await createCloudNotebook({
    userId: user.id,
    title,
    fileFormat,
    data,
    sizeBytes,
    visibility: "private",
    quotaBytes: cloudNotebookMaxBytes,
  });
  await recordServerAnalyticsEventSafe("cloud_save_completed", {
    eventId: `cloud-save:${result.notebook.id}:${new Date(result.notebook.updated_at).getTime()}`,
    userId: user.id,
    pageGroup: "app",
    properties: { notebook_id: result.notebook.id, operation: "create", size_bytes: sizeBytes },
  });
  sendJson(response, 200, {
    ...formatCloudNotebookEntry(result.notebook),
    directory: "Mind Atlas cloud text storage",
    prunedCount: result.prunedCount,
    quota: result.quota,
  });
}

async function handleCloudNotebookLoad(request, response, id) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud", 60);
  const notebookId = decodeURIComponent(id || "");
  if (!isCloudNotebookId(notebookId)) throw new ServiceError(400, "Invalid cloud notebook id");
  const notebook = await getCloudNotebook(user.id, notebookId);
  if (!notebook) throw new ServiceError(404, "Cloud notebook was not found");
  sendJson(response, 200, {
    entry: formatCloudNotebookEntry(notebook),
    ...cloudNotebookContentResponse(notebook),
  });
}

async function handleCloudNotebookUpdate(request, response, id) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud", 30);
  const notebookId = decodeURIComponent(id || "");
  if (!isCloudNotebookId(notebookId)) throw new ServiceError(400, "Invalid cloud notebook id");
  const payload = await readJson(request, cloudNotebookMaxBytes + 64 * 1024);
  if (payload && typeof payload === "object" && ("root" in payload || "record" in payload)) {
    const { data, title, fileFormat, sizeBytes } = normalizeCloudNotebookPayload(payload);
    const result = await updateCloudNotebook({
      userId: user.id,
      notebookId,
      title,
      fileFormat,
      data,
      sizeBytes,
      quotaBytes: cloudNotebookMaxBytes,
    });
    if (!result) throw new ServiceError(404, "Cloud notebook was not found");
    await recordServerAnalyticsEventSafe("cloud_save_completed", {
      eventId: `cloud-save:${result.notebook.id}:${new Date(result.notebook.updated_at).getTime()}`,
      userId: user.id,
      pageGroup: "app",
      properties: { notebook_id: result.notebook.id, operation: "overwrite", size_bytes: sizeBytes },
    });
    sendJson(response, 200, {
      ...formatCloudNotebookEntry(result.notebook),
      directory: "Mind Atlas cloud text storage",
      prunedCount: result.prunedCount,
      quota: result.quota,
    });
    return;
  }
  const title = safeCloudText(payload?.title, "Mind Atlas", 240);
  const result = await renameCloudNotebook({
    userId: user.id,
    notebookId,
    title,
    quotaBytes: cloudNotebookMaxBytes,
  });
  if (!result) throw new ServiceError(404, "Cloud notebook was not found");
  sendJson(response, 200, {
    ...formatCloudNotebookEntry(result.notebook),
    directory: "Mind Atlas cloud text storage",
    prunedCount: result.prunedCount,
    quota: result.quota,
  });
}

async function handleCloudNotebookDelete(request, response, id) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud", 30);
  const notebookId = decodeURIComponent(id || "");
  if (!isCloudNotebookId(notebookId)) throw new ServiceError(400, "Invalid cloud notebook id");
  const result = await deleteCloudNotebook(user.id, notebookId, cloudNotebookMaxBytes);
  if (!result.deleted) throw new ServiceError(404, "Cloud notebook was not found");
  sendJson(response, 200, {
    ok: true,
    id: notebookId,
    quota: result.quota,
  });
}

async function handleCloudNotebookShare(request, response) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud-share", 20);
  const payload = await readJson(request, cloudNotebookMaxBytes + 64 * 1024);
  const { data, title, fileFormat, sizeBytes } = normalizeCloudNotebookPayload(payload);
  const token = createShareToken();
  const result = await createCloudNotebook({
    userId: user.id,
    title,
    fileFormat,
    data,
    sizeBytes,
    visibility: "public",
    shareToken: token,
    quotaBytes: cloudNotebookMaxBytes,
  });
  await recordServerAnalyticsEventSafe("share_link_created", {
    eventId: `share-create:${result.notebook.id}`,
    userId: user.id,
    pageGroup: "app",
    properties: { notebook_id: result.notebook.id, new_share: true },
  });
  sendJson(response, 200, {
    url: `${publicOrigin}/#s=${token}`,
    token,
    entry: formatCloudNotebookEntry(result.notebook),
    prunedCount: result.prunedCount,
    quota: result.quota,
  });
}

async function handleCloudNotebookShareExisting(request, response, id) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "cloud-share", 20);
  const notebookId = decodeURIComponent(id || "");
  if (!isCloudNotebookId(notebookId)) throw new ServiceError(400, "Invalid cloud notebook id");
  const result = await shareCloudNotebook({
    userId: user.id,
    notebookId,
    shareToken: createShareToken(),
    quotaBytes: cloudNotebookMaxBytes,
  });
  if (!result) throw new ServiceError(404, "Cloud notebook was not found");
  const entry = formatCloudNotebookEntry(result.notebook);
  const token = entry.shareToken;
  if (!token) throw new ServiceError(500, "Cloud notebook share token could not be created");
  await recordServerAnalyticsEventSafe("share_link_created", {
    eventId: `share-existing:${result.notebook.id}:${new Date(result.notebook.updated_at).getTime()}`,
    userId: user.id,
    pageGroup: "app",
    properties: { notebook_id: result.notebook.id, new_share: true },
  });
  sendJson(response, 200, {
    url: `${publicOrigin}/#s=${token}`,
    token,
    entry,
    quota: result.quota,
  });
}

async function handleCloudNotebookPublicLoad(request, response, tokenSegment) {
  const token = decodeURIComponent(tokenSegment || "");
  if (!isShareToken(token)) throw new ServiceError(400, "Invalid share token");
  const notebook = await getCloudNotebookByShareToken(token);
  if (!notebook) throw new ServiceError(404, "Shared Mind Atlas link was not found");
  await recordServerAnalyticsEventSafe("share_link_opened", {
    actorHash: analyticsHmacKey
      ? hmacIdentifier(analyticsHmacKey, `share-viewer:${new Date().toISOString().slice(0, 10)}`, `${requestClientIp(request)}:${stringValue(request.headers["user-agent"])}`)
      : null,
    userId: null,
    pageGroup: "share",
    properties: { notebook_id: notebook.id, owner_user_id: notebook.user_id },
  });
  sendJson(response, 200, {
    entry: formatCloudNotebookEntry(notebook),
    ...cloudNotebookContentResponse(notebook),
  });
}

async function handleShogiSourceImport(request, response) {
  const payload = await readJson(request, 16 * 1024);
  const sourceUrl = stringValue(payload?.url).trim();
  if (!sourceUrl || sourceUrl.length > 1000) throw new ServiceError(400, "A supported shogi share URL is required");
  try {
    sendJson(response, 200, await fetchSupportedShogiSource(sourceUrl));
  } catch (error) {
    throw new ServiceError(400, "shogi_source_unavailable", stringValue(error?.message || error));
  }
}

/**
 * SFEN travels on to the engine as part of a USI command line, so the charset
 * is validated here as well as in the bridge: no caller may smuggle a newline
 * and append their own engine commands.
 */
const SHOGI_SFEN_PATTERN = /^[1-9a-zA-Z+*/ -]{1,160}$/;

async function handleShogiAnalysis(request, response) {
  if (!shogiAnalysisEnabled) throw new ServiceError(503, "service_not_configured", "Shogi analysis is not configured");
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "shogi-analysis", shogiAnalysisRateLimitMax);
  const release = enterUserConcurrency(`shogi-analysis:${user.id}`, shogiAnalysisConcurrentRequests);
  attachReleaseOnResponse(response, release);
  const payload = await readJson(request, 8 * 1024);
  const sfen = stringValue(payload?.sfen).trim();
  if (!SHOGI_SFEN_PATTERN.test(sfen)) throw new ServiceError(400, "A valid SFEN position is required");
  const sideToMove = sfen.split(" ")[1] === "w" ? "gote" : "sente";
  const startedAt = Date.now();
  await recordServerAnalyticsEventSafe("ai_request_started", {
    userId: user.id,
    pageGroup: "app",
    properties: { feature: "shogi_analysis", provider: "yaneuraou", model: SHOGI_ENGINE_MODEL },
  });

  let engineResult;
  try {
    const engineResponse = await fetch(`${shogiEngineUrl}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sfen, movetimeMs: shogiAnalysisMovetimeMs }),
      signal: AbortSignal.timeout(shogiAnalysisTimeoutMs),
    });
    const text = await engineResponse.text();
    const data = text ? JSON.parse(text) : {};
    if (!engineResponse.ok) {
      throw new ServiceError(
        engineResponse.status === 503 ? 503 : 502,
        "engine_unavailable",
        stringValue(data?.error) || "The shogi engine is unavailable",
      );
    }
    engineResult = data;
  } catch (error) {
    await recordServerAnalyticsEventSafe("ai_request_failed", {
      userId: user.id,
      pageGroup: "app",
      properties: {
        feature: "shogi_analysis",
        provider: "yaneuraou",
        model: SHOGI_ENGINE_MODEL,
        duration_ms: Date.now() - startedAt,
        error_code: error instanceof ServiceError ? stringValue(error.code) || "engine_error" : "engine_unreachable",
      },
    });
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(504, "engine_unavailable", "The shogi engine did not answer in time");
  }

  await recordServerAnalyticsEventSafe("ai_request_succeeded", {
    userId: user.id,
    pageGroup: "app",
    properties: {
      feature: "shogi_analysis",
      provider: "yaneuraou",
      model: SHOGI_ENGINE_MODEL,
      duration_ms: Date.now() - startedAt,
    },
  });
  sendJson(response, 200, {
    engine: {
      id: SHOGI_ENGINE_ID,
      name: stringValue(engineResult?.engineName),
      label: stringValue(engineResult?.label) || SHOGI_ENGINE_LABEL,
    },
    analyzedAt: new Date().toISOString(),
    sfen,
    sideToMove,
    movetimeMs: Number(engineResult?.movetimeMs) || shogiAnalysisMovetimeMs,
    depth: Number(engineResult?.depth) || 0,
    seldepth: Number(engineResult?.seldepth) || 0,
    nodes: Number(engineResult?.nodes) || 0,
    nps: Number(engineResult?.nps) || 0,
    elapsedMs: Number(engineResult?.elapsedMs) || 0,
    terminal: Boolean(engineResult?.terminal),
    book: Boolean(engineResult?.book),
    score: normalizeShogiScoreToSente(engineResult?.score, sideToMove),
    bestMove: stringValue(engineResult?.bestMove),
    pv: Array.isArray(engineResult?.pv) ? engineResult.pv.slice(0, shogiAnalysisPvMaxLength).map(stringValue) : [],
  });
}

/**
 * USI reports every score from the mover's point of view. The product always
 * shows sente-positive numbers, so the flip happens once, here, rather than in
 * every consumer.
 */
function normalizeShogiScoreToSente(score, sideToMove) {
  const kind = stringValue(score?.kind);
  const value = Number(score?.value);
  if (!Number.isFinite(value) || (kind !== "cp" && kind !== "mate")) return null;
  return { kind, sente: sideToMove === "gote" ? -value : value };
}

async function handleTextPartnerTurn(request, response) {
  const { user, subscription, credit } = await requireAiEntitlement(request, response);
  const payload = await readJson(request);
  const provider = providerCatalog.find((item) => item.id === stringValue(payload.provider));
  if (!provider) throw new ServiceError(400, "Unknown chat provider");
  if (!provider.configured) throw new ServiceError(503, `${provider.label} is not configured`);
  const model = await resolveProviderModel(provider, payload.model);
  const outputTokenLimit = fitOutputTokensToRequestCap(provider.id, model, payload, maxOutputTokensForModel(provider.id, model));
  const requestEstimate = enforceChatRequestLimits({ credit, provider, model, payload, outputTokenLimit });
  const startedAt = Date.now();
  const requestId = `req_${crypto.randomUUID()}`;
  const reservation = await reserveUsageCredit({
    user,
    subscription,
    requestId,
    provider: provider.id,
    model,
    amountMicroUsd: requestEstimate.reservationMicroUsd,
    metadata: {
      kind: "chat",
      estimatedInputTokens: requestEstimate.estimatedInputTokens,
      inputOnlyCost: requestEstimate.inputOnlyCost,
      requestCeiling: requestEstimate.requestCeiling,
      ...(requestEstimate.minimumSettlementMicroUsd ? { minimumSettlementMicroUsd: requestEstimate.minimumSettlementMicroUsd } : {}),
      outputTokenLimit,
      ...(requestEstimate.overageAllowed ? { overageAllowed: requestEstimate.overageAllowed } : {}),
    },
  });
  let result;
  try {
    result = await callProviderToolTurn(provider, { ...payload, model, maxOutputTokens: outputTokenLimit });
  } catch (error) {
    await refundUsageReservation({ user, subscription, reservation, provider: provider.id, model, reason: "chat_upstream_error" });
    throw error;
  }
  const usage = applyMinimumSettlementUsage(
    normalizeUsage(result.raw?.usage, provider.id, result.model, Date.now() - startedAt, payload, result.text),
    requestEstimate.minimumSettlementMicroUsd,
  );
  const account = await meterReservedUsage({
    user,
    subscription,
    requestId,
    provider: provider.id,
    model: result.model,
    usage,
    reservation,
    metadata: {
      kind: "chat",
      requestedModel: model,
      ...(usage.rawEstimatedCostMicroUsd ? { rawEstimatedCostMicroUsd: usage.rawEstimatedCostMicroUsd } : {}),
    },
  });
  sendJson(response, 200, {
    text: result.text,
    toolCalls: result.toolCalls,
    provider: provider.id,
    model: result.model,
    ...(result.finishReason ? { finishReason: result.finishReason } : {}),
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: usage.estimatedCostMicroUsd / 1_000_000,
      durationMs: usage.durationMs,
      creditRemainingPercent: creditPercent(account),
    },
  });
}

/**
 * Ask the decision model. The body is the System One shape: a state to look at and a map
 * of typed questions. Nothing here writes text, so output tokens cost nothing and a whole
 * batch of questions settles for a fraction of a single chat turn.
 */
async function handleDecide(request, response) {
  const { user, subscription } = await requireAiEntitlement(request, response);
  if (!decisionConfigured) throw new ServiceError(503, "decision_unavailable", "The decision model is not configured");
  const payload = await readJson(request, decisionMaxChars * 2 + 8192);
  const questions = payload.questions && typeof payload.questions === "object" && !Array.isArray(payload.questions) ? payload.questions : null;
  const names = questions ? Object.keys(questions) : [];
  if (!names.length) throw new ServiceError(400, "No questions to decide");
  if (names.length > decisionMaxQuestions) {
    throw new ServiceError(413, "too_many_questions", `At most ${decisionMaxQuestions} questions per request`);
  }
  const state = payload.state ?? "";
  const stateChars = typeof state === "string" ? state.length : JSON.stringify(state).length;
  const questionChars = JSON.stringify(questions).length;
  if (stateChars + questionChars > decisionMaxChars) {
    throw new ServiceError(413, "request_too_large", "Decision request is too large for hosted service mode");
  }
  const startedAt = Date.now();
  const requestId = `req_${crypto.randomUUID()}`;
  const purpose = stringValue(payload.purpose).slice(0, 40);
  const estimatedInputTokens = Math.max(1, Math.ceil((stateChars + questionChars) / chatReserveCharsPerToken));
  const reservation = await reserveUsageCredit({
    user,
    subscription,
    requestId,
    provider: decisionProviderId,
    model: decisionModel,
    amountMicroUsd: Math.max(1, estimateCostMicroUsd(decisionProviderId, decisionModel, Math.ceil(estimatedInputTokens * 1.5), 0)),
    metadata: { kind: "decide", purpose, questions: names.length, estimatedInputTokens },
  });
  let result;
  try {
    result = await callDecisionModel({ state, questions });
  } catch (error) {
    await refundUsageReservation({ user, subscription, reservation, provider: decisionProviderId, model: decisionModel, reason: "decide_upstream_error" });
    throw error;
  }
  const inputTokens = numberValue(result.usage?.input_tokens) ?? estimatedInputTokens;
  const outputTokens = numberValue(result.usage?.output_tokens) ?? 0;
  const usage = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    estimatedCostMicroUsd: estimateCostMicroUsd(decisionProviderId, result.model || decisionModel, inputTokens, outputTokens),
    durationMs: Date.now() - startedAt,
  };
  const account = await meterReservedUsage({
    user,
    subscription,
    requestId,
    provider: decisionProviderId,
    model: result.model || decisionModel,
    usage,
    reservation,
    metadata: { kind: "decide", purpose, questions: names.length },
  });
  sendJson(response, 200, {
    answers: result.answers,
    model: result.model || decisionModel,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: usage.estimatedCostMicroUsd / 1_000_000,
      durationMs: usage.durationMs,
      creditRemainingPercent: creditPercent(account),
    },
  });
}

async function callDecisionModel({ state, questions }) {
  if (stagingMockProviders) return createMockDecision({ state, questions });
  const body = { model: decisionModel, state, questions };
  let upstream;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    upstream = await fetch(`${decisionBaseUrl}/systemone`, {
      method: "POST",
      headers: bearerHeaders(decisionApiKey, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(decisionTimeoutMs),
    });
    // 429 (rate limited) and 529 (overloaded) are the two the docs say to back off on.
    if (upstream.status !== 429 && upstream.status !== 529) break;
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  const raw = await readUpstreamJson(upstream);
  const answers = raw?.answers && typeof raw.answers === "object" ? raw.answers : {};
  return { answers, model: stringValue(raw?.model) || decisionModel, usage: raw?.usage };
}

/**
 * Staging only. Answers are deterministic so the local harness can exercise every path;
 * a test drives a specific answer by putting [[jev:<question>=<value>]] in the state.
 */
function createMockDecision({ state, questions }) {
  const text = (typeof state === "string" ? state : JSON.stringify(state ?? "")).toLowerCase();
  const scripted = new Map();
  for (const match of text.matchAll(/\[\[jev:([a-z0-9_.:-]+)=([^\]]+)\]\]/gi)) scripted.set(match[1].toLowerCase(), match[2].trim());
  const answers = {};
  for (const [name, question] of Object.entries(questions)) {
    const want = scripted.get(String(name).toLowerCase());
    const criteria = question?.criteria;
    if (question?.type === "score") {
      const levels = Array.isArray(criteria) && criteria.length > 1 ? criteria : ["low", "high"];
      const top = levels.length - 1;
      // Unscripted answers are spread deterministically by the question text, so the local
      // harness sees a believable layout instead of every card landing on one spot.
      const spread = [...`${name}:${stringValue(question.instructions)}`].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 100_000, 7);
      const score = want === undefined ? (spread % (top * 4 + 1)) / 4 : Math.max(0, Math.min(top, Number(want) || 0));
      answers[name] = {
        type: "score",
        score,
        legend: Object.fromEntries(levels.map((level, index) => [String(index), level])),
        confidence: want === undefined ? 0.55 : 0.95,
      };
      continue;
    }
    if (question?.type === "choice") {
      const options = criteria && typeof criteria === "object" && !Array.isArray(criteria) ? Object.keys(criteria) : [];
      if (!options.length) continue;
      // Take what the test asked for, else the option whose own name shows up in the state.
      const picked = options.find((option) => option.toLowerCase() === String(want ?? "").toLowerCase())
        ?? options.find((option) => option.length > 2 && text.includes(option.toLowerCase()))
        ?? options[0];
      const confidence = want === undefined ? 0.6 : 0.95;
      const rest = (1 - confidence) / Math.max(1, options.length - 1);
      answers[name] = {
        type: "choice",
        choice: picked,
        probabilities: Object.fromEntries(options.map((option) => [option, option === picked ? confidence : rest])),
        confidence,
      };
      continue;
    }
    answers[name] = { type: "noul", noul: want === undefined ? 0.5 : /^(1|true|yes|y)$/i.test(want) ? 0.96 : 0.04 };
  }
  const inputTokens = Math.max(1, estimateTokens(text) + estimateTokens(JSON.stringify(questions)));
  return { answers, model: `mock-${decisionModel}`, usage: { input_tokens: inputTokens, output_tokens: 0 } };
}

async function handleRealtimeCall(request, response) {
  const { user, subscription } = await requireAiEntitlement(request, null, { attachConcurrency: false });
  if (!stagingMockProviders && !openAiApiKeyUsable) throw new ServiceError(503, "OpenAI API key is not configured");
  const payload = await readJson(request);
  const startedAt = Date.now();
  const requestId = `rt_${crypto.randomUUID()}`;
  const model = resolveRealtimeModel(payload.model);
  const sdp = stringValue(payload.sdp);
  if (!sdp.trim()) throw new ServiceError(400, "sdp is required");
  const releaseRealtimeSession = enterRealtimeSession(user.id);
  let reservation;
  try {
    reservation = await reserveUsageCredit({
      user,
      subscription,
      requestId,
      provider: "openai",
      model,
      amountMicroUsd: realtimeSessionMicroUsd,
      metadata: { kind: "realtime_session_reservation", maxSessionSeconds: realtimeMaxSessionSeconds, maxOutputTokens: realtimeMaxOutputTokens },
    });
  } catch (error) {
    releaseRealtimeSession();
    throw error;
  }
  if (stagingMockProviders) {
    const account = await meterReservedUsage({
      user,
      subscription,
      requestId,
      provider: "openai",
      model,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostMicroUsd: realtimeSessionMicroUsd,
        durationMs: Date.now() - startedAt,
      },
      reservation,
      metadata: { kind: "realtime_session_reservation", mock: true },
    });
    response.writeHead(200, {
      "Content-Type": "application/sdp",
      "X-Mind-Atlas-Credit-Remaining-Percent": String(Math.round(creditPercent(account))),
      "X-Mind-Atlas-Realtime-Max-Session-Seconds": String(realtimeMaxSessionSeconds),
    });
    response.end(createMockRealtimeSdp());
    releaseRealtimeSession();
    return;
  }
  const formData = new FormData();
  formData.set("sdp", sdp);
  formData.set("session", JSON.stringify(buildRealtimeSessionConfig({ ...payload, model })));
  let text;
  try {
    const upstream = await fetch(`${openAiBaseUrl}/realtime/calls`, {
      method: "POST",
      headers: bearerHeaders(openAiApiKey),
      body: formData,
    });
    text = await upstream.text();
    if (!upstream.ok) {
      console.warn("OpenAI Realtime call failed", { status: upstream.status, bodyPreview: text.slice(0, 500) });
      throw new ServiceError(upstream.status, `OpenAI Realtime call failed with ${upstream.status}`);
    }
  } catch (error) {
    releaseRealtimeSession();
    await refundUsageReservation({ user, subscription, reservation, provider: "openai", model, reason: "realtime_upstream_error" });
    throw error;
  }
  // The call is live now. It is settled when the browser reports the end (or when the
  // session limit runs out), so a short conversation costs a short conversation.
  openRealtimeSessions.set(requestId, {
    userId: user.id,
    model,
    reservation,
    startedAt: Date.now(),
    release: releaseRealtimeSession,
    timer: scheduleRealtimeSettlement(requestId),
  });
  response.writeHead(200, {
    "Content-Type": "application/sdp",
    "X-Mind-Atlas-Credit-Remaining-Percent": String(Math.round(creditPercent(await ensureCreditAccount(user.id, subscription)))),
    "X-Mind-Atlas-Realtime-Max-Session-Seconds": String(realtimeMaxSessionSeconds),
    "X-Mind-Atlas-Realtime-Session-Id": requestId,
  });
  response.end(text);
}

function scheduleRealtimeSettlement(requestId) {
  const timer = setTimeout(() => {
    void settleRealtimeSession(requestId, "timeout");
  }, (realtimeMaxSessionSeconds + 5) * 1000);
  timer.unref?.();
  return timer;
}

/** 実際に話していた時間ぶんだけ課金し、余りは返す */
async function settleRealtimeSession(requestId, reason) {
  const session = openRealtimeSessions.get(requestId);
  if (!session) return null;
  openRealtimeSessions.delete(requestId);
  clearTimeout(session.timer);
  session.release();
  const durationMs = Math.max(0, Date.now() - session.startedAt);
  const minutes = Math.min(realtimeMaxSessionSeconds, durationMs / 1000) / 60;
  const byDuration = Math.round(minutes * realtimeUsdPerMinute * 1_000_000);
  const costMicroUsd = Math.min(session.reservation.reservedMicroUsd, Math.max(realtimeMinMicroUsd, byDuration));
  try {
    const user = { id: session.userId };
    const subscription = await getUserSubscription(session.userId);
    return await meterReservedUsage({
      user,
      subscription,
      requestId,
      provider: "openai",
      model: session.model,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostMicroUsd: costMicroUsd, durationMs },
      reservation: session.reservation,
      metadata: { kind: "realtime_session", seconds: Math.round(durationMs / 1000), endedBy: reason },
    });
  } catch (error) {
    console.error("Failed to settle a Realtime session", error);
    return null;
  }
}

async function handleRealtimeCallEnd(request, response, requestId) {
  const user = await requireUser(request);
  const session = openRealtimeSessions.get(requestId);
  if (!session || session.userId !== user.id) {
    // Already settled by the timer, or not this user's session: nothing to do.
    sendJson(response, 200, { settled: false });
    return;
  }
  const account = await settleRealtimeSession(requestId, "client");
  sendJson(response, 200, { settled: true, creditRemainingPercent: account ? Math.round(creditPercent(account)) : undefined });
}

async function handleAudioTranscription(request, response) {
  const { user, subscription } = await requireAiEntitlement(request, response);
  if (!stagingMockProviders && !openAiApiKeyUsable) throw new ServiceError(503, "OpenAI API key is not configured");
  const startedAt = Date.now();
  const requestId = `tr_${crypto.randomUUID()}`;
  const formData = await readFormData(request);
  const audio = formData.get("audio");
  if (!audio || typeof audio === "string") throw new ServiceError(400, "audio file is required");
  if (typeof audio.size === "number" && audio.size > 26 * 1024 * 1024) throw new ServiceError(413, "audio_too_large", "Audio file is too large for transcription");
  if (!isAllowedAudioMimeType(audio.type)) throw new ServiceError(415, "Audio file type is not supported");
  const transcriptionCostMicroUsd = estimateTranscriptionMicroUsd(audio);
  const reservation = await reserveUsageCredit({
    user,
    subscription,
    requestId,
    provider: "openai",
    model: transcriptionModel,
    amountMicroUsd: transcriptionCostMicroUsd,
    metadata: { kind: "audio_transcription", audioSizeBytes: audio.size, audioMimeType: audio.type },
  });
  if (stagingMockProviders) {
    const text = getEnv("MIND_ATLAS_STAGING_MOCK_TRANSCRIPT", "Mock dictation transcript from staging.");
    const usage = {
      inputTokens: 0,
      outputTokens: estimateTokens(text),
      totalTokens: estimateTokens(text),
      estimatedCostMicroUsd: transcriptionCostMicroUsd,
      durationMs: Date.now() - startedAt,
    };
    const account = await meterReservedUsage({
      user,
      subscription,
      requestId,
      provider: "openai",
      model: transcriptionModel,
      usage,
      reservation,
      metadata: { kind: "audio_transcription", audioSizeBytes: audio.size, audioMimeType: audio.type, mock: true },
    });
    sendJson(response, 200, {
      text,
      model: transcriptionModel,
      durationMs: usage.durationMs,
      audioSizeBytes: audio.size,
      audioMimeType: audio.type,
      creditRemainingPercent: creditPercent(account),
    });
    return;
  }
  const upstreamForm = new FormData();
  upstreamForm.set("model", transcriptionModel);
  upstreamForm.set("file", audio, audio.name || "dictation.webm");
  let data;
  try {
    const upstream = await fetch(`${openAiBaseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: bearerHeaders(openAiApiKey),
      body: upstreamForm,
    });
    data = await readUpstreamJson(upstream);
  } catch (error) {
    await refundUsageReservation({ user, subscription, reservation, provider: "openai", model: transcriptionModel, reason: "transcription_upstream_error" });
    throw error;
  }
  const usage = {
    inputTokens: 0,
    outputTokens: estimateTokens(data.text),
    totalTokens: estimateTokens(data.text),
    estimatedCostMicroUsd: transcriptionCostMicroUsd,
    durationMs: Date.now() - startedAt,
  };
  const account = await meterReservedUsage({
    user,
    subscription,
    requestId,
    provider: "openai",
    model: transcriptionModel,
    usage,
    reservation,
    metadata: { kind: "audio_transcription", audioSizeBytes: audio.size, audioMimeType: audio.type },
  });
  sendJson(response, 200, {
    text: stringValue(data.text),
    model: transcriptionModel,
    durationMs: usage.durationMs,
    audioSizeBytes: audio.size,
    audioMimeType: audio.type,
    creditRemainingPercent: creditPercent(account),
  });
}

async function handleWebSearch(request, response) {
  const { user, subscription } = await requireAiEntitlement(request, response);
  if (!stagingMockProviders && !openAiApiKeyUsable) throw new ServiceError(503, "OpenAI API key is not configured");
  const startedAt = Date.now();
  const requestId = `ws_${crypto.randomUUID()}`;
  const payload = await readJson(request);
  const query = stringValue(payload.query).trim();
  if (!query) throw new ServiceError(400, "query is required");
  if (query.length > webSearchQueryMaxChars) throw new ServiceError(413, "Web search query is too large");
  const webSearchModel = getEnv("MIND_ATLAS_WEB_SEARCH_MODEL", stagingMockProviders ? "mock-web-search" : "gpt-4.1-mini");
  const webSearchMaxOutputTokens = readIntEnv("MIND_ATLAS_WEB_SEARCH_MAX_OUTPUT_TOKENS", 2048);
  const webSearchReserveMicroUsd = stagingMockProviders
    ? webSearchMinMicroUsd
    : Math.max(webSearchMinMicroUsd, estimateCostMicroUsd("openai", webSearchModel, estimateTokens(query), webSearchMaxOutputTokens));
  const queryMetadata = createPrivateQueryMetadata(query);
  const reservation = await reserveUsageCredit({
    user,
    subscription,
    requestId,
    provider: "openai",
    model: webSearchModel,
    amountMicroUsd: webSearchReserveMicroUsd,
    metadata: { kind: "web_search", ...queryMetadata },
  });
  if (stagingMockProviders) {
    const model = webSearchModel;
    const text = `Mock web search result for: ${query}`;
    const usage = applyMinimumEstimatedCost(
      normalizeUsage(null, "openai", model, Date.now() - startedAt, payload, text),
      webSearchMinMicroUsd,
    );
    const account = await meterReservedUsage({
      user,
      subscription,
      requestId,
      provider: "openai",
      model,
      usage,
      reservation,
      metadata: { kind: "web_search", ...queryMetadata, mock: true },
    });
    sendJson(response, 200, {
      text,
      citations: [{ title: "Mock source", url: "https://example.test/mind-atlas-staging" }],
      sources: [{ title: "Mock source", url: "https://example.test/mind-atlas-staging" }],
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        estimatedCostUsd: usage.estimatedCostMicroUsd / 1_000_000,
        durationMs: usage.durationMs,
        creditRemainingPercent: creditPercent(account),
      },
    });
    return;
  }
  let data;
  try {
    const upstream = await fetch(`${openAiBaseUrl}/responses`, {
      method: "POST",
      headers: bearerHeaders(openAiApiKey, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        model: webSearchModel,
        tools: [{ type: "web_search" }],
        input: query,
        max_output_tokens: webSearchMaxOutputTokens,
      }),
    });
    data = await readUpstreamJson(upstream);
  } catch (error) {
    await refundUsageReservation({ user, subscription, reservation, provider: "openai", model: webSearchModel, reason: "web_search_upstream_error" });
    throw error;
  }
  const text = extractResponseText(data);
  const resultModel = stringValue(data.model) || webSearchModel;
  const usage = applyMinimumEstimatedCost(
    normalizeUsage(data.usage, "openai", resultModel, Date.now() - startedAt, payload, text),
    webSearchMinMicroUsd,
  );
  const account = await meterReservedUsage({
    user,
    subscription,
    requestId,
    provider: "openai",
    model: resultModel,
    usage,
    reservation,
    metadata: { kind: "web_search", ...queryMetadata },
  });
  sendJson(response, 200, {
    text,
    citations: extractResponseCitations(data),
    sources: extractResponseCitations(data),
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: usage.estimatedCostMicroUsd / 1_000_000,
      durationMs: usage.durationMs,
      creditRemainingPercent: creditPercent(account),
    },
  });
}

async function callProviderToolTurn(provider, payload) {
  if (stagingMockProviders) return createMockProviderToolTurn(provider, payload);
  if (provider.kind === "anthropic") return await callAnthropicToolTurn(provider, payload);
  return await callOpenAiCompatibleToolTurn(provider, payload);
}

function createMockProviderToolTurn(provider, payload) {
  const model = stringValue(payload.model) || provider.defaultModel;
  const userText = Array.isArray(payload.messages)
    ? payload.messages.map((message) => message?.role === "user" ? stringValue(message.content) : "").filter(Boolean).at(-1) ?? ""
    : "";
  // Staging only: "/tool <name> <json>" makes the mock ask for that tool once, so the
  // whole tool loop can be exercised without a provider.
  const toolRequest = userText.match(/\/tool\s+([a-z_]+)\s*(\{[\s\S]*\})?/i);
  const alreadyCalled = Array.isArray(payload.messages) && payload.messages.some((message) => message?.role === "tool");
  if (toolRequest && !alreadyCalled) {
    return {
      text: "",
      toolCalls: [{ callId: `mock_${crypto.randomUUID()}`, name: toolRequest[1], arguments: toolRequest[2] ?? "{}" }],
      model,
      raw: { model, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    };
  }
  const text = `[staging:${provider.id}] ${provider.label} mock reply for "${userText.slice(0, 120) || "Mind Atlas request"}"`;
  const inputTokens = estimateTokens(JSON.stringify(payload.messages ?? "") + JSON.stringify(payload.context ?? ""));
  const outputTokens = estimateTokens(text);
  return {
    text,
    toolCalls: [],
    model,
    raw: {
      model,
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      },
    },
  };
}

async function callOpenAiCompatibleToolTurn(provider, payload) {
  const model = stringValue(payload.model) || provider.defaultModel;
  const tools = normalizeChatTools(payload.tools);
  const outputTokenLimit = readPayloadMaxOutputTokens(payload);
  const body = {
    model,
    messages: [
      { role: "system", content: buildPartnerSystemPrompt(payload) },
      ...buildChatMessages(payload.messages),
    ],
  };
  const tokenParam = openAiTokenParam(provider, model);
  body[tokenParam] = outputTokenLimit;
  if (tools.length) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (provider.id === "deepseek") {
    body.thinking = { type: payload.reasoningEffort === "none" ? "disabled" : "enabled" };
    if (["low", "high", "max"].includes(payload.reasoningEffort)) body.reasoning_effort = payload.reasoningEffort;
  } else {
    applyReasoningEffort(body, payload.reasoningEffort);
  }
  // Remembered from an earlier refusal: with tools, this model needs "none" spelled out.
  if (tools.length && openAiToolsNeedNoEffort.has(model)) body.reasoning_effort = "none";
  const send = (requestBody) => fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: bearerHeaders(provider.apiKey, { "Content-Type": "application/json" }),
    body: JSON.stringify(requestBody),
  });
  let upstream = await send(body);
  if (upstream.status === 400 && provider.id === "openai") {
    // Newer models reject max_tokens (and some older ones max_completion_tokens); retry once with the other.
    const text = await upstream.text();
    if (isTokenParamError(text)) {
      const otherParam = tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens";
      const { [tokenParam]: _dropped, ...rest } = body;
      upstream = await send({ ...rest, [otherParam]: outputTokenLimit });
      if (upstream.ok) rememberOpenAiTokenParam(provider, model, otherParam);
    } else if (isReasoningEffortError(text) && (body.reasoning_effort || tools.length)) {
      // Some models refuse function tools in /v1/chat/completions unless the effort is
      // explicitly "none" — dropping the field is not enough, their default effort still
      // counts. Try that first, then fall back to sending no effort at all.
      upstream = tools.length ? await send({ ...body, reasoning_effort: "none" }) : new Response(text, { status: 400 });
      if (upstream.ok) {
        openAiToolsNeedNoEffort.add(model);
      } else if (body.reasoning_effort) {
        const { reasoning_effort: _effort, ...rest } = body;
        upstream = await send(rest);
        if (upstream.ok) openAiEffortUnsupported.add(model);
      }
    } else {
      upstream = new Response(text, { status: upstream.status });
    }
  }
  const raw = await readUpstreamJson(upstream);
  return {
    text: extractAssistantText(raw),
    toolCalls: extractChatToolCalls(raw),
    model: stringValue(raw.model) || model,
    finishReason: stringValue(raw?.choices?.[0]?.finish_reason),
    raw,
  };
}

async function callAnthropicToolTurn(provider, payload) {
  const model = stringValue(payload.model) || provider.defaultModel;
  const tools = normalizeAnthropicTools(payload.tools);
  const outputTokenLimit = readPayloadMaxOutputTokens(payload);
  const body = {
    model,
    system: buildPartnerSystemPrompt(payload),
    max_tokens: outputTokenLimit,
    messages: buildAnthropicMessages(payload.messages),
  };
  if (tools.length) body.tools = tools;
  const upstream = await fetch(anthropicEndpoint(provider.baseUrl, "/v1/messages"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": provider.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
  const raw = await readUpstreamJson(upstream);
  return {
    text: extractAnthropicText(raw),
    toolCalls: extractAnthropicToolCalls(raw),
    model: stringValue(raw.model) || model,
    // Anthropic says "max_tokens"; report it the way chat completions does.
    finishReason: stringValue(raw?.stop_reason) === "max_tokens" ? "length" : stringValue(raw?.stop_reason),
    raw,
  };
}

function buildPartnerSystemPrompt(payload) {
  // Prefer the client context engine's compact markdown context; fall back to
  // the legacy JSON dump for older cached browser bundles.
  const contextText = stringValue(payload.contextText).trim();
  if (stringValue(payload.product) === "spatial") {
    return [
      "You are the AI partner inside MindAtlas, a spatial canvas where ideas are cards arranged along semantic axes (X/Y/Z).",
      "Follow the user's task exactly. When asked for JSON, reply with JSON only.",
      "Answer in the user's language unless told otherwise. Keep spoken replies short.",
      "When tools are available, use them to add cards, connect cards, change axes or focus cards, then briefly say what changed.",
      contextText ? `Current space context:\n${contextText.slice(0, 48000)}` : "",
    ].filter(Boolean).join("\n\n");
  }
  const contextBlock = contextText
    ? `Current Mind Atlas notebook context:\n${contextText.slice(0, 48000)}`
    : `Current Mind Atlas context:\n${JSON.stringify(payload.context ?? {}, null, 2).slice(0, 24000)}`;
  return [
    "You are Mind Atlas AI Partner.",
    "Mind Atlas is a local-first spatial tree notebook made of celestial nodes.",
    "Use the provided Mind Atlas context and tools. Notebook edit tools execute directly when available; file-picker actions cannot be performed through this API.",
    "Keep replies concise. After tool use, briefly say what changed.",
    payload.summary?.text ? `Previous session summary:\n${payload.summary.text}` : "",
    payload.voiceLogContext ? `Recent AI Partner log:\n${payload.voiceLogContext}` : "",
    contextBlock,
  ].filter(Boolean).join("\n\n");
}

function buildRealtimeSessionConfig(payload) {
  return {
    type: "realtime",
    model: stringValue(payload.model) || realtimeModel,
    instructions: buildPartnerSystemPrompt(payload),
    // No expires_at field — the Realtime API rejects it. The session is bounded by
    // realtimeMaxSessionSeconds through the slot timer and the client's own timer.
    max_output_tokens: realtimeMaxOutputTokens,
    audio: {
      input: {
        transcription: {
          model: realtimeTranscriptionModel,
        },
      },
      output: {
        voice: stringValue(payload.voice) || realtimeVoice,
      },
    },
    tools: Array.isArray(payload.tools) ? payload.tools : [],
    tool_choice: "auto",
  };
}

async function createSessionResponse(user) {
  const { subscription, credit, entitlement } = await buildEntitlement(user);
  return {
    publicService: true,
    authenticated: Boolean(user),
    user: user
      ? {
          id: user.id,
          email: user.email,
          name: user.name,
          pictureUrl: user.picture_url,
          role: user.role === "admin" ? "admin" : "user",
        }
      : null,
    subscription: subscription
      ? {
          status: subscription.status,
          currentPeriodStart: subscription.current_period_start?.toISOString?.() ?? subscription.current_period_start ?? undefined,
          currentPeriodEnd: subscription.current_period_end?.toISOString?.() ?? subscription.current_period_end ?? undefined,
          cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
        }
      : null,
    credit: credit
      ? {
          periodKey: credit.period_key,
          remainingPercent: creditPercent(credit),
          limitPercent: 100,
          limitMicroUsd: Number(credit.credit_limit_micro_usd ?? MONTHLY_CREDIT_MICRO_USD),
          exhausted: Number(credit.credit_remaining_micro_usd) <= 0,
          updatedAt: credit.updated_at?.toISOString?.() ?? credit.updated_at ?? undefined,
        }
      : null,
    entitlement,
    // The browser estimates a request with the same numbers the reservation uses.
    aiLimits: { reserveCharsPerToken: chatReserveCharsPerToken, maxOutputTokens },
    decide: { configured: decisionConfigured, model: decisionModel, maxQuestions: decisionMaxQuestions, maxChars: decisionMaxChars },
    chatOptions: await createChatOptionsResponse(),
    aiPreference: user ? await getUserAiPreference(user.id) : null,
  };
}

const AI_PREFERENCE_EFFORTS = new Set(["", "default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Saves the AI model the user picked so every device (and both the legacy app and the
// spatial beta) starts with it. The model must be one the service currently offers.
async function handleSaveAiPreference(request, response) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "ai-preference", 60);
  const payload = await readJson(request, 4096);
  const provider = providerCatalog.find((item) => item.id === stringValue(payload.provider));
  if (!provider || !provider.configured) throw new ServiceError(400, "Unknown chat provider");
  const model = stringValue(payload.model).trim();
  if (model) {
    const modelList = await getProviderModelList(provider);
    if (!modelList.models.includes(model) || modelLifecycle(provider.id, model).status === "retired") {
      throw new ServiceError(400, "model_not_enabled", `${model} is not enabled for ${provider.label}`, { provider: provider.id, model });
    }
  }
  const reasoningEffort = stringValue(payload.reasoningEffort).trim();
  if (!AI_PREFERENCE_EFFORTS.has(reasoningEffort)) throw new ServiceError(400, "Unknown reasoning effort");
  const preference = await saveUserAiPreference(user.id, { provider: provider.id, model, reasoningEffort });
  sendJson(response, 200, { preference });
}

async function authenticate(request) {
  const token = parseCookies(request.headers.cookie)[sessionCookieName];
  return await getSessionUser(token, sessionIdleDays);
}

async function requireUser(request) {
  const user = await authenticate(request);
  if (!user) throw new ServiceError(401, "auth_required", "Google login is required");
  return user;
}

async function requireAiEntitlement(request, response = null, options = {}) {
  const user = await requireUser(request);
  enforceUserRateLimit(user.id, "ai", userAiRateLimitMax);
  const { subscription, credit, entitlement } = await buildEntitlement(user);
  if (!isSubscriptionActive(subscription)) throw new ServiceError(402, "subscription_required", "Subscription is required for AI features");
  if (entitlement.reason === "billing_period_unavailable") {
    throw new ServiceError(409, "billing_period_unavailable", "Subscription billing period is unavailable");
  }
  if (!entitlement.aiEnabled || Number(credit?.credit_remaining_micro_usd ?? 0) <= 0) {
    throw new ServiceError(402, "credit_exhausted", "Mind Atlas token for this billing period is exhausted");
  }
  if (options.attachConcurrency !== false && response) {
    attachReleaseOnResponse(response, enterUserConcurrency(`ai:${user.id}`, userAiConcurrentRequests));
  }
  return { user, subscription, credit };
}

async function createChatOptionsResponse() {
  const services = await Promise.all(providerCatalog.map(async (provider) => {
    const modelList = await getProviderModelList(provider);
    const models = modelList.models.filter((model) => modelLifecycle(provider.id, model).status !== "retired");
    return {
      id: provider.id,
      label: provider.label,
      configured: provider.configured,
      defaultModel: models.includes(modelList.defaultModel) ? modelList.defaultModel : models[0] ?? "",
      defaultReasoningEffort: provider.defaultReasoningEffort,
      supportedReasoningEfforts: modelReasoningEfforts(provider, modelList.defaultModel),
      models: models.map((model) => ({
        model,
        displayName: modelDisplayName(provider, model),
        pricing: publicModelPricing(provider.id, model),
        lifecycle: modelLifecycle(provider.id, model),
        defaultReasoningEffort: provider.defaultReasoningEffort,
        supportedReasoningEfforts: modelReasoningEfforts(provider, model),
      })),
      detail: provider.configured
        ? providerModelDetail(provider, modelList)
        : `${provider.label} key not configured`,
    };
  }));
  return {
    defaultService: services.find((service) => service.id === "openai" && service.configured)?.id
      ?? services.find((service) => service.configured)?.id
      ?? "openai",
    services,
  };
}

function createProviderCatalog() {
  return [
    provider("openai", "OpenAI", "openai-compatible", "MIND_ATLAS_OPENAI", openAiBaseUrl, ["gpt-4.1-mini", "gpt-4.1"], ["none"], "none", openAiApiKey),
    provider("anthropic", "Anthropic", "anthropic", "MIND_ATLAS_ANTHROPIC", "https://api.anthropic.com", ["claude-sonnet-5-5", "claude-haiku-5-5"], ["default", "low", "medium", "high", "max"], "default"),
    provider("glm", "GLM", "openai-compatible", "MIND_ATLAS_GLM", "https://open.bigmodel.cn/api/paas/v4", ["glm-4.5", "glm-4.5-air"]),
    provider("deepseek", "DeepSeek", "openai-compatible", "MIND_ATLAS_DEEPSEEK", "https://api.deepseek.com/v1", ["deepseek-flash", "deepseek-v4-pro"], ["default", "none", "low", "high", "max"]),
    provider("gemini", "Gemini", "openai-compatible", "MIND_ATLAS_GEMINI", "https://generativelanguage.googleapis.com/v1beta/openai", ["gemini-2.5-flash", "gemini-2.5-pro"]),
    provider("qwen", "Qwen", "openai-compatible", "MIND_ATLAS_QWEN", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", ["qwen-plus", "qwen-max"]),
    provider("composer", "Composer", "openai-compatible", "MIND_ATLAS_COMPOSER", "", ["composer"]),
    provider("kimi", "Kimi", "openai-compatible", "MIND_ATLAS_KIMI", "https://api.moonshot.ai/v1", ["kimi-k2", "moonshot-v1-32k"]),
    provider("mimo", "Mimo", "openai-compatible", "MIND_ATLAS_MIMO", "", ["mimo-chat"]),
    provider("minimax", "MiniMax", "openai-compatible", "MIND_ATLAS_MINIMAX", "https://api.minimax.io/v1", ["MiniMax-M1", "abab6.5s-chat"]),
    provider("grok", "Grok", "openai-compatible", "MIND_ATLAS_GROK", "https://api.x.ai/v1", ["grok-4", "grok-3"]),
  ];
}

function provider(id, label, kind, envPrefix, fallbackBaseUrl, fallbackModels, supportedReasoningEfforts = ["default", "none", "low", "medium", "high"], defaultReasoningEffort = "default", overrideApiKey = "") {
  const apiKey = overrideApiKey || getProviderApiKey(id, envPrefix);
  const baseUrl = getEnv(`${envPrefix}_BASE_URL`, fallbackBaseUrl).replace(/\/+$/, "");
  const parsedModels = parseProviderModels(id, envPrefix, fallbackModels);
  const models = parsedModels.models;
  const defaultModel = getEnv(`${envPrefix}_MODEL`, models[0] ?? "");
  return {
    id,
    label,
    kind,
    apiKey,
    baseUrl,
    envPrefix,
    fallbackModels,
    models: models.length ? models : [defaultModel].filter(Boolean),
    modelsFromEnv: parsedModels.fromEnv,
    defaultModel,
    configured: stagingMockProviders || Boolean(isUsableServiceSecret(apiKey) && (kind === "anthropic" || baseUrl)),
    supportedReasoningEfforts,
    defaultReasoningEffort,
  };
}

async function resolveProviderModel(provider, requestedModel) {
  const modelList = await getProviderModelList(provider);
  const model = stringValue(requestedModel) || modelList.defaultModel;
  if (!model) throw new ServiceError(503, `${provider.label} has no enabled model`);
  if (!modelList.models.includes(model) || modelLifecycle(provider.id, model).status === "retired") {
    throw new ServiceError(400, "model_not_enabled", `${model} is not enabled for ${provider.label}`, { provider: provider.id, model });
  }
  return model;
}

function resolveRealtimeModel(requestedModel) {
  const model = stringValue(requestedModel) || realtimeModel;
  const allowedModels = parseListEnv("MIND_ATLAS_REALTIME_MODELS", [realtimeModel]);
  if (!allowedModels.includes(model)) throw new ServiceError(400, "model_not_enabled", `${model} is not enabled for Realtime Talk`, { provider: "openai", model });
  return model;
}

function getProviderApiKey(id, envPrefix) {
  const direct = getEnv(`${envPrefix}_API_KEY`);
  if (direct) return direct;
  if (id === "openai") return getEnv("OPENAI_API_KEY");
  if (id === "anthropic") return getEnv("ANTHROPIC_API_KEY", getEnv("MIND_ATLAS_CLAUDE_ANTHROPIC_API_KEY"));
  if (id === "deepseek") return getEnv("MIND_ATLAS_DEEPSEEK_AUTH_TOKEN", getEnv("DEEPSEEK_API_KEY", getEnv("MIND_ATLAS_CLAUDE_DEEPSEEK_AUTH_TOKEN")));
  return "";
}

function isUsableServiceSecret(value) {
  const normalized = stringValue(value).trim();
  if (!normalized) return false;
  if (/^(mock|placeholder)$/i.test(normalized)) return false;
  if (/^(replace-with|your-)/i.test(normalized)) return false;
  if (/^\.+$/.test(normalized)) return false;
  return true;
}

function parseProviderModels(id, envPrefix, fallbackModels) {
  const direct = parseListEnv(`${envPrefix}_MODELS`, []);
  if (direct.length) return { models: direct, fromEnv: true };
  if (id === "openai") {
    const chatModels = parseListEnv("MIND_ATLAS_OPENAI_CHAT_MODELS", []);
    if (chatModels.length) return { models: chatModels, fromEnv: true };
  }
  return { models: fallbackModels, fromEnv: false };
}

async function getProviderModelList(provider, options = {}) {
  const localModels = localProviderModels(provider);
  if (!provider.configured || stagingMockProviders || !providerModelFetchEnabled) {
    const source = stagingMockProviders ? "mock" : "configured";
    return {
      models: localModels,
      defaultModel: selectDefaultProviderModel(provider, localModels),
      source,
      fetchedCount: localModels.length,
      hiddenUnpricedCount: 0,
    };
  }

  const cacheKey = `${provider.id}:${provider.kind}:${provider.baseUrl}`;
  const cached = providerModelCache.get(cacheKey);
  if (!options.force && cached) {
    if (cached.expiresAt > Date.now()) return cached.value;
    // Serve the last list at once and refresh in the background: probing new models takes seconds.
    void refreshProviderModelList(provider, cacheKey, localModels).catch(() => undefined);
    return cached.value;
  }
  return await refreshProviderModelList(provider, cacheKey, localModels);
}

// One refresh per provider at a time, shared by every caller that is waiting for it.
function refreshProviderModelList(provider, cacheKey, localModels) {
  const running = providerModelInflight.get(cacheKey);
  if (running) return running;
  const task = loadLiveProviderModelList(provider, cacheKey, localModels).finally(() => providerModelInflight.delete(cacheKey));
  providerModelInflight.set(cacheKey, task);
  return task;
}

async function loadLiveProviderModelList(provider, cacheKey, localModels) {
  try {
    const fetched = await fetchProviderModelIds(provider);
    const candidates = filterProviderModelIds(provider, fetched);
    if (!candidates.length) {
      throw new Error(`${provider.label} did not return chat-capable models`);
    }
    // A model is offered only when credits can be metered for it (priced) and a real
    // request through the same endpoint the chat uses succeeds (requestable).
    const priced = filterPricedProviderModels(provider, candidates);
    const requestable = await filterRequestableProviderModels(provider, priced);
    if (!requestable.length) {
      throw new Error(`${provider.label} returned no priced, requestable chat models`);
    }
    const models = orderProviderModels(provider, requestable);
    const value = {
      models,
      defaultModel: selectDefaultProviderModel(provider, models),
      source: "live",
      fetchedCount: candidates.length,
      hiddenUnpricedCount: Math.max(0, candidates.length - priced.length),
      unavailableCount: Math.max(0, priced.length - requestable.length),
      estimatedPriceModels: models.filter((model) => isEstimatedModelPrice(provider.id, model)),
    };
    cacheProviderModels(cacheKey, value);
    return value;
  } catch (error) {
    const previous = providerModelCache.get(cacheKey)?.value;
    if (previous?.source === "live") {
      // Keep the last good live list through a temporary provider outage.
      cacheProviderModels(cacheKey, previous, Math.min(providerModelCacheMs, 60_000));
      return previous;
    }
    const value = {
      models: localModels,
      defaultModel: selectDefaultProviderModel(provider, localModels),
      source: "fallback",
      error: sanitizeProviderError(error),
      fetchedCount: 0,
      hiddenUnpricedCount: 0,
      unavailableCount: 0,
    };
    cacheProviderModels(cacheKey, value, Math.min(providerModelCacheMs, 60_000));
    return value;
  }
}

function scheduleProviderModelRefresh() {
  if (!providerModelFetchEnabled || stagingMockProviders || providerModelRefreshMs <= 0) return;
  const refresh = async () => {
    const configuredProviders = providerCatalog.filter((provider) => provider.configured);
    await Promise.allSettled(configuredProviders.map((provider) => getProviderModelList(provider, { force: true })));
  };
  void refresh();
  const timer = setInterval(() => {
    void refresh();
  }, providerModelRefreshMs);
  timer.unref?.();
}

function cacheProviderModels(cacheKey, value, ttlMs = providerModelCacheMs) {
  // Kept after expiry so callers can be served the last list while it refreshes.
  providerModelCache.set(cacheKey, { value, expiresAt: Date.now() + Math.max(0, ttlMs) });
}

async function fetchProviderModelIds(provider) {
  const url = provider.kind === "anthropic"
    ? anthropicEndpoint(provider.baseUrl, "/v1/models")
    : `${provider.baseUrl}/models`;
  const headers = provider.kind === "anthropic"
    ? {
        "x-api-key": provider.apiKey,
        "anthropic-version": "2023-06-01",
      }
    : bearerHeaders(provider.apiKey);
  const response = await fetchWithTimeout(url, { method: "GET", headers });
  const raw = await readUpstreamJson(response);
  // Provider-announced dates also work for newly deprecated models without a release.
  for (const item of Array.isArray(raw?.data) ? raw.data : []) {
    if (item?.id && typeof item.shutdown_date === "string") providerModelShutdowns.set(`${provider.id}:${item.id}`, item.shutdown_date);
  }
  return extractProviderModelIds(raw);
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), providerModelFetchTimeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function extractProviderModelIds(raw) {
  const data = Array.isArray(raw?.data) ? raw.data : [];
  return uniqueStrings(data.map((item) => stringValue(item?.id))).filter(Boolean);
}

function filterProviderModelIds(provider, models) {
  const filtered = uniqueStrings(models).filter((model) => !isPlaceholderModel(model) && modelLifecycle(provider.id, model).status !== "retired");
  if (provider.id === "openai") return collapseDatedSnapshots(filtered.filter(isOpenAiChatModel));
  if (provider.id === "anthropic") return filtered.filter((model) => model.toLowerCase().startsWith("claude-"));
  if (provider.id === "deepseek") return filtered.filter((model) => model.toLowerCase().startsWith("deepseek-"));
  return filtered;
}

// gpt-5.4-2026-03-05 and gpt-4-0613 are pinned copies of an alias that is also listed; offer the alias only.
function collapseDatedSnapshots(models) {
  const set = new Set(models);
  return models.filter((model) => {
    const base = model.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{4}$/, "");
    return base === model || !set.has(base);
  });
}

async function filterRequestableProviderModels(provider, models) {
  const available = await mapWithConcurrency(models, 4, (model) => probeProviderModel(provider, model));
  return models.filter((_, index) => available[index]);
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const MODEL_PROBE_OK_TTL_MS = 24 * 60 * 60 * 1000;
const MODEL_PROBE_UNAVAILABLE_TTL_MS = 6 * 60 * 60 * 1000;
const MODEL_PROBE_TRANSIENT_TTL_MS = 10 * 60 * 1000;

// Sends the smallest real request through the same endpoint the chat uses. Listed is not
// the same as requestable: some listed models are Responses-API only, retired, or gated.
async function probeProviderModel(provider, model) {
  const cacheKey = `${provider.id}:${model}`;
  const cached = providerModelProbeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.available;
  let result;
  try {
    result = provider.kind === "anthropic"
      ? await probeAnthropicModel(provider, model)
      : await probeOpenAiCompatibleModel(provider, model);
  } catch (error) {
    result = { status: "transient", reason: sanitizeProviderError(error) };
  }
  const available = result.status === "ok" || (result.status === "transient" && (cached?.available ?? true));
  const ttl = result.status === "ok"
    ? MODEL_PROBE_OK_TTL_MS
    : result.status === "unavailable" ? MODEL_PROBE_UNAVAILABLE_TTL_MS : MODEL_PROBE_TRANSIENT_TTL_MS;
  providerModelProbeCache.set(cacheKey, { available, status: result.status, reason: result.reason ?? "", expiresAt: Date.now() + ttl });
  if (result.status === "unavailable") console.log(`model probe: ${cacheKey} unavailable (${result.reason})`);
  return available;
}

async function probeOpenAiCompatibleModel(provider, model) {
  let last = { status: "unavailable", reason: "no response" };
  for (const tokenParam of openAiTokenParamCandidates(provider, model)) {
    const response = await fetchWithTimeout(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: bearerHeaders(provider.apiKey, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with OK." }],
        [tokenParam]: 16,
      }),
    });
    const text = await response.text();
    if (response.ok) {
      rememberOpenAiTokenParam(provider, model, tokenParam);
      return { status: "ok" };
    }
    last = classifyModelProbeFailure(response.status, text);
    if (!isTokenParamError(text)) return last;
  }
  return last;
}

async function probeAnthropicModel(provider, model) {
  const response = await fetchWithTimeout(anthropicEndpoint(provider.baseUrl, "/v1/messages"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": provider.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: "OK" }],
    }),
  });
  const text = await response.text();
  if (response.ok) return { status: "ok" };
  return classifyModelProbeFailure(response.status, text);
}

function classifyModelProbeFailure(status, text) {
  const reason = `${status} ${sanitizeProviderError(new Error(stringValue(text).slice(0, 300)))}`.trim();
  // Rate limits, overload and server errors say nothing about the model itself.
  if (status === 408 || status === 409 || status === 429 || status >= 500) return { status: "transient", reason };
  return { status: "unavailable", reason };
}

function isTokenParamError(text) {
  const value = stringValue(text);
  return /max_tokens|max_completion_tokens/i.test(value) && /unsupported|not supported|instead/i.test(value);
}

function openAiTokenParamCandidates(provider, model) {
  if (provider.id !== "openai") return ["max_tokens"];
  const preferred = openAiTokenParam(provider, model);
  return [preferred, preferred === "max_tokens" ? "max_completion_tokens" : "max_tokens"];
}

function openAiTokenParam(provider, model) {
  if (provider?.id !== "openai") return "max_tokens";
  return openAiTokenParamByModel.get(model)
    ?? (usesChatCompletionsMaxCompletionTokens(provider, model) ? "max_completion_tokens" : "max_tokens");
}

function rememberOpenAiTokenParam(provider, model, tokenParam) {
  if (provider?.id === "openai") openAiTokenParamByModel.set(model, tokenParam);
}

function isOpenAiChatModel(model) {
  const normalized = model.toLowerCase();
  if (!/^(gpt-|chatgpt-|o\d)/.test(normalized)) return false;
  return ![
    "audio",
    "dall-e",
    "deep-research",
    "embedding",
    "image",
    "instruct",
    "live",
    "moderation",
    "realtime",
    "search",
    "transcribe",
    "translate",
    "tts",
    "whisper",
  ].some((blocked) => normalized.includes(blocked));
}

// Newest generation first; within a generation, the most capable (highest priced) first.
function orderProviderModels(provider, models) {
  return uniqueStrings(models)
    .map((model) => ({
      model,
      generation: modelGeneration(provider.id, model),
      outputPrice: Number(resolveModelPriceEntry(provider.id, model)?.outputUsdPer1M ?? 0),
    }))
    .sort((a, b) => b.generation - a.generation || b.outputPrice - a.outputPrice || a.model.localeCompare(b.model))
    .map((item) => item.model)
    .slice(0, Math.max(1, providerModelMaxCount));
}

function localProviderModels(provider) {
  const configured = uniqueStrings(provider.models).filter((model) => !isPlaceholderModel(model));
  if (configured.length) return filterPricedProviderModels(provider, configured);
  const fallback = uniqueStrings(provider.fallbackModels).filter((model) => !isPlaceholderModel(model));
  if (fallback.length) return filterPricedProviderModels(provider, fallback);
  return filterPricedProviderModels(provider, uniqueStrings(provider.models).filter(Boolean));
}

function filterPricedProviderModels(provider, models) {
  models = models.filter((model) => modelLifecycle(provider.id, model).status !== "retired");
  if (modelPricePolicy !== "require-model") return models;
  return models.filter((model) => Boolean(resolveModelPriceEntry(provider.id, model)));
}

function selectDefaultProviderModel(provider, models) {
  const preferred = [
    stringValue(provider.defaultModel),
    ...localProviderModels(provider),
  ].filter((model) => model && !isPlaceholderModel(model));
  for (const model of preferred) {
    if (models.includes(model)) return model;
  }
  return models[0] ?? "";
}

function providerModelDetail(provider, modelList) {
  if (modelList.source === "live") {
    const policyNote = modelPricePolicy === "require-model" ? " priced" : "";
    const hiddenNote = modelList.hiddenUnpricedCount ? `; ${modelList.hiddenUnpricedCount} unpriced models hidden` : "";
    const unavailableNote = modelList.unavailableCount ? `; ${modelList.unavailableCount} not requestable` : "";
    const estimatedNote = modelList.estimatedPriceModels?.length
      ? `; ${modelList.estimatedPriceModels.length} on estimated prices (${modelList.estimatedPriceModels.join(", ")})`
      : "";
    return `${provider.label} key configured; ${modelList.models.length}${policyNote} models fetched${hiddenNote}${unavailableNote}${estimatedNote}`;
  }
  if (modelList.source === "fallback") {
    return `${provider.label} key configured; model fetch fallback: ${modelList.error}`;
  }
  return `${provider.label} key configured; ${modelList.models.length} configured models`;
}

function publicModelPricing(providerId, model) {
  const entry = resolveModelPriceEntry(providerId, model);
  if (!entry) return undefined;
  const current = modelPriceAtTime(entry);
  return {
    inputUsdPer1M: current.inputUsdPer1M,
    outputUsdPer1M: current.outputUsdPer1M,
    cachedInputUsdPer1M: current.cachedInputUsdPer1M,
    longContext: current.longContext,
    ...(entry.offPeak ? { peak: { inputUsdPer1M: entry.inputUsdPer1M, outputUsdPer1M: entry.outputUsdPer1M }, offPeak: entry.offPeak, currentPeriod: current === entry ? "peak" : "off-peak", holidayCalendarThroughYear: 2026 } : {}),
    estimated: entry.estimated,
  };
}

function modelLifecycle(providerId, model) {
  return hostedModelLifecycle(providerId, model, new Date(), providerModelShutdowns.get(`${providerId}:${model}`));
}

function modelDisplayName(provider, model) {
  if (provider.id === "anthropic") {
    // claude-opus-4-8 → Claude Opus 4.8, claude-fable-5-1 → Claude Fable 5.1, claude-haiku-4-5-20251001 → Claude Haiku 4.5
    const match = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
    if (match) return `Claude ${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}${match[3] ? `.${match[3]}` : ""}`;
  }
  return model;
}

function isFable5ChatModel(providerId, model) {
  return providerId === "anthropic" && stringValue(model).toLowerCase().startsWith("claude-fable-5");
}

function sanitizeProviderError(error) {
  if (error?.name === "AbortError") return "model list request timed out";
  return stringValue(error?.message || error)
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-...")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ...")
    .replace(/\s+/g, " ")
    .slice(0, 240) || "model list request failed";
}

function isPlaceholderModel(value) {
  return /staging|mock|placeholder|replace-with|your-/i.test(stringValue(value));
}

function anthropicEndpoint(baseUrl, endpoint) {
  const normalized = baseUrl.replace(/\/+$/, "");
  const pathPart = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  if (normalized.endsWith("/v1") && pathPart.startsWith("/v1/")) {
    return `${normalized}${pathPart.slice(3)}`;
  }
  return `${normalized}${pathPart}`;
}

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((value) => stringValue(value).trim()).filter(Boolean))];
}

function buildChatMessages(messages) {
  return Array.isArray(messages)
    ? messages.map((message) => {
        if (message?.role === "tool") {
          return {
            role: "tool",
            tool_call_id: stringValue(message.toolCallId),
            name: stringValue(message.name),
            content: stringValue(message.content),
          };
        }
        return {
          role: message?.role === "assistant" ? "assistant" : "user",
          content: stringValue(message?.content),
          ...(Array.isArray(message?.toolCalls) && message.toolCalls.length
            ? { tool_calls: message.toolCalls.map((call) => ({ id: call.callId, type: "function", function: { name: call.name, arguments: call.arguments } })) }
            : {}),
        };
      })
    : [];
}

function buildAnthropicMessages(messages) {
  const output = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === "assistant") {
      const content = [];
      const text = stringValue(message.content);
      if (text) content.push({ type: "text", text });
      for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
        content.push({ type: "tool_use", id: stringValue(call.callId), name: stringValue(call.name), input: safeJsonParse(call.arguments, {}) });
      }
      output.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "" }] });
      continue;
    }
    if (message?.role === "tool") {
      output.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: stringValue(message.toolCallId), content: stringValue(message.content) }],
      });
      continue;
    }
    output.push({ role: "user", content: stringValue(message?.content) });
  }
  return output;
}

function normalizeChatTools(tools) {
  return Array.isArray(tools)
    ? tools.map((tool) => ({
        type: "function",
        function: {
          name: stringValue(tool.name),
          description: stringValue(tool.description),
          parameters: tool.parameters && typeof tool.parameters === "object" ? tool.parameters : { type: "object", properties: {} },
        },
      }))
    : [];
}

function normalizeAnthropicTools(tools) {
  return Array.isArray(tools)
    ? tools.map((tool) => ({
        name: stringValue(tool.name),
        description: stringValue(tool.description),
        input_schema: tool.parameters && typeof tool.parameters === "object" ? tool.parameters : { type: "object", properties: {} },
      }))
    : [];
}

function extractAssistantText(raw) {
  const content = raw?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => typeof part?.text === "string" ? part.text : "").join("");
  return "";
}

function extractChatToolCalls(raw) {
  const calls = raw?.choices?.[0]?.message?.tool_calls;
  return Array.isArray(calls)
    ? calls.map((call) => ({
        name: stringValue(call?.function?.name),
        arguments: typeof call?.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? {}),
        callId: stringValue(call?.id),
      })).filter((call) => call.name)
    : [];
}

function extractAnthropicText(raw) {
  return Array.isArray(raw?.content)
    ? raw.content.map((item) => item?.type === "text" && typeof item.text === "string" ? item.text : "").join("")
    : "";
}

function extractAnthropicToolCalls(raw) {
  return Array.isArray(raw?.content)
    ? raw.content.filter((item) => item?.type === "tool_use").map((item) => ({
        name: stringValue(item.name),
        arguments: JSON.stringify(item.input ?? {}),
        callId: stringValue(item.id),
      }))
    : [];
}

function normalizeUsage(rawUsage, providerId, model, durationMs, payload, text) {
  return {
    ...settleModelTokenUsage(resolveModelPrice(providerId, model), providerId, rawUsage,
      estimateTokens(JSON.stringify(payload?.messages ?? "") + JSON.stringify(payload?.context ?? "")), estimateTokens(text), new Date(Date.now() - durationMs)),
    durationMs,
  };
}

function applyMinimumEstimatedCost(usage, minimumMicroUsd) {
  return {
    ...usage,
    estimatedCostMicroUsd: Math.max(Number(usage.estimatedCostMicroUsd ?? 0), Math.max(0, Number(minimumMicroUsd ?? 0))),
  };
}

function applyMinimumSettlementUsage(usage, minimumMicroUsd) {
  const minimum = Math.max(0, Math.round(Number(minimumMicroUsd ?? 0)));
  if (minimum <= 0) return usage;
  const estimatedCostMicroUsd = Math.max(1, Math.round(Number(usage.estimatedCostMicroUsd ?? 1)));
  if (estimatedCostMicroUsd >= minimum) return usage;
  return {
    ...usage,
    estimatedCostMicroUsd: minimum,
    rawEstimatedCostMicroUsd: estimatedCostMicroUsd,
  };
}

function enforceChatRequestLimits({ credit, provider, model, payload, outputTokenLimit = maxOutputTokens }) {
  const estimatedChars = estimateChatInputChars(payload);
  if (estimatedChars > chatInputMaxChars) {
    throw new ServiceError(413, "request_too_large", "Chat request is too large for hosted service mode");
  }

  const fable5OnePass = isFable5ChatModel(provider.id, model);
  const estimatedInputTokens = Math.max(1, Math.ceil(estimatedChars / chatReserveCharsPerToken));
  const inputOnlyCost = estimateCostMicroUsd(provider.id, model, estimatedInputTokens, 0);
  const remaining = Number(credit?.credit_remaining_micro_usd ?? 0);
  if (inputOnlyCost > remaining) {
    throw new ServiceError(402, "Mind Atlas token for this billing period is too low for this request");
  }

  const requestCeiling = estimateCostMicroUsd(provider.id, model, estimatedInputTokens, outputTokenLimit);
  if (maxRequestEstimateMicroUsd > 0 && requestCeiling > maxRequestEstimateMicroUsd) {
    throw new ServiceError(413, "Chat request exceeds the hosted service per-request safety limit");
  }
  return {
    estimatedInputTokens,
    inputOnlyCost,
    requestCeiling,
    reservationMicroUsd: fable5OnePass ? Math.max(1, Math.round(remaining)) : requestCeiling,
    minimumSettlementMicroUsd: fable5OnePass ? Math.max(1, Math.round(remaining)) : undefined,
    overageAllowed: fable5OnePass ? "fable5_one_pass" : undefined,
  };
}

function readPayloadMaxOutputTokens(payload) {
  const requested = Number(payload?.maxOutputTokens);
  if (Number.isFinite(requested) && requested > 0) return Math.min(Math.max(maxOutputTokens, reasoningMaxOutputTokens), Math.trunc(requested));
  return maxOutputTokens;
}

/**
 * A thinking model's larger budget must not push an ordinary request over the
 * per-request safety limit (at $30/1M output, 16k tokens alone is ~$0.49). Keep
 * as much of the extra budget as fits, never less than the normal budget.
 */
function fitOutputTokensToRequestCap(providerId, model, payload, limit) {
  if (limit <= maxOutputTokens || !(maxRequestEstimateMicroUsd > 0)) return limit;
  const inputTokens = Math.max(1, Math.ceil(estimateChatInputChars(payload) / chatReserveCharsPerToken));
  const inputCost = estimateCostMicroUsd(providerId, model, inputTokens, 0);
  const perMillionOutput = Number(priceForInputTokens(resolveModelPrice(providerId, model), inputTokens).outputUsdPer1M) * 1_000_000;
  if (!(perMillionOutput > 0)) return limit;
  const affordable = Math.floor(((maxRequestEstimateMicroUsd - inputCost) / perMillionOutput) * 1_000_000);
  return Math.max(maxOutputTokens, Math.min(limit, affordable));
}

/** Models whose output tokens include hidden reasoning, so a plain answer-sized budget starves them. */
function thinksBeforeAnswering(providerId, model) {
  const normalized = stringValue(model).toLowerCase();
  if (providerId === "deepseek") return normalized === "deepseek-flash" || normalized.startsWith("deepseek-v4") || normalized.includes("reasoner");
  if (providerId === "openai") return supportsReasoningEffort(normalized);
  return false;
}

function maxOutputTokensForModel(providerId, model) {
  const budget = thinksBeforeAnswering(providerId, model) ? Math.max(maxOutputTokens, reasoningMaxOutputTokens) : maxOutputTokens;
  if (!Number.isFinite(highCostOutputUsdPer1m) || highCostOutputUsdPer1m <= 0) return budget;
  const price = resolveModelPrice(providerId, model);
  const outputRate = Number(price.outputUsdPer1M);
  if (!Number.isFinite(outputRate) || outputRate < highCostOutputUsdPer1m) return budget;
  return Math.max(1, Math.min(maxOutputTokens, highCostMaxOutputTokens));
}

function estimateChatInputChars(payload) {
  return stringValue(payload?.messages ? JSON.stringify(payload.messages) : "").length
    + stringValue(payload?.context ? JSON.stringify(payload.context) : "").length
    + stringValue(payload?.contextText).length
    + stringValue(payload?.tools ? JSON.stringify(payload.tools) : "").length
    + stringValue(payload?.summary ? JSON.stringify(payload.summary) : "").length
    + stringValue(payload?.voiceLogContext).length;
}

async function reserveUsageCredit({ user, subscription, requestId, provider, model, amountMicroUsd, metadata = {} }) {
  const reservedMicroUsd = Math.max(1, Math.round(amountMicroUsd ?? 1));
  const account = await reserveCredit({
    userId: user.id,
    subscription,
    amountMicroUsd: reservedMicroUsd,
    requestId,
    metadata: { provider, model, reservedMicroUsd, ...metadata },
  });
  if (!account) throw new ServiceError(402, "Mind Atlas token for this billing period is too low for this request");
  await recordServerAnalyticsEventSafe("ai_request_started", {
    eventId: `ai-start:${requestId}`,
    userId: user.id,
    pageGroup: "app",
    properties: { feature: metadata.kind ?? "ai", provider, model },
  });
  return { requestId, reservedMicroUsd, provider, model, metadata };
}

async function refundUsageReservation({ user, subscription, reservation, provider, model, reason }) {
  if (!reservation) return;
  try {
    await settleCreditReservation({
      userId: user.id,
      subscription,
      requestId: reservation.requestId,
      reservedMicroUsd: reservation.reservedMicroUsd,
      actualMicroUsd: 0,
      metadata: {
        provider,
        model,
        reservedMicroUsd: reservation.reservedMicroUsd,
        refundReason: reason,
        ...reservation.metadata,
      },
    });
    await recordServerAnalyticsEventSafe("ai_request_failed", {
      eventId: `ai-failed:${reservation.requestId}`,
      userId: user.id,
      pageGroup: "app",
      properties: { feature: reservation.metadata?.kind ?? "ai", provider, model, error_code: reason },
    });
  } catch (error) {
    console.error("Failed to refund Mind Atlas credit reservation", error);
  }
}

async function meterReservedUsage({ user, subscription, requestId, provider, model, usage, reservation, metadata = {} }) {
  const estimatedCostMicroUsd = Math.max(1, Math.round(usage.estimatedCostMicroUsd ?? 1));
  const account = await settleCreditReservation({
    userId: user.id,
    subscription,
    reservedMicroUsd: reservation.reservedMicroUsd,
    actualMicroUsd: estimatedCostMicroUsd,
    requestId,
    metadata: {
      provider,
      model,
      reservedMicroUsd: reservation.reservedMicroUsd,
      // Billed at an estimated rate because the model has no published price yet.
      ...(isEstimatedModelPrice(provider, model) ? { priceEstimated: true } : {}),
      ...reservation.metadata,
      ...metadata,
    },
  });
  await recordUsageEvent({
    userId: user.id,
    requestId,
    provider,
    model,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    estimatedCostMicroUsd,
    creditSpentMicroUsd: estimatedCostMicroUsd,
    durationMs: usage.durationMs ?? null,
  });
  await recordServerAnalyticsEventSafe("ai_request_succeeded", {
    eventId: `ai-success:${requestId}`,
    userId: user.id,
    pageGroup: "app",
    properties: {
      feature: metadata.kind ?? reservation.metadata?.kind ?? "ai",
      provider,
      model,
      duration_ms: usage.durationMs ?? 0,
      cost_micro_usd: estimatedCostMicroUsd,
    },
  });
  return account;
}

function estimateCostMicroUsd(providerId, model, inputTokens, outputTokens) {
  return estimateTokenCostMicroUsd(resolveModelPrice(providerId, model), inputTokens, outputTokens);
}

/**
 * The rate a model is billed at: the published price when it is known, otherwise an
 * estimate from the provider's current generation so a model released today can be used
 * right away. Estimates are flagged everywhere they surface.
 */
function resolveModelPriceEntry(providerId, model) {
  const exactPrice = resolveExactModelPrice(modelPrices, providerId, model);
  if (exactPrice) {
    return { ...exactPrice, inputUsdPer1M: Number(exactPrice.inputUsdPer1M), outputUsdPer1M: Number(exactPrice.outputUsdPer1M), estimated: false };
  }
  const estimate = estimateModelPrice(modelPrices, providerId, model);
  if (estimate) {
    return { inputUsdPer1M: Number(estimate.inputUsdPer1M), outputUsdPer1M: Number(estimate.outputUsdPer1M), estimated: true, tier: estimate.tier };
  }
  return null;
}

function isEstimatedModelPrice(providerId, model) {
  return resolveModelPriceEntry(providerId, model)?.estimated === true;
}

function resolveModelPrice(providerId, model) {
  const providerKey = `${providerId}:*`;
  const entry = resolveModelPriceEntry(providerId, model);
  const providerPrice = modelPrices[providerKey];
  if ((modelPricePolicy === "require-provider" || modelPricePolicy === "require-model") && !entry && !providerPrice) {
    throw new ServiceError(503, "pricing_not_configured", `Pricing is not configured for ${providerId}`, { provider: providerId });
  }
  const price = entry ?? providerPrice ?? {};
  return {
    ...price,
    inputUsdPer1M: Number(price.inputUsdPer1M ?? defaultInputUsdPer1m),
    outputUsdPer1M: Number(price.outputUsdPer1M ?? defaultOutputUsdPer1m),
    longContext: price.longContext,
    estimated: price.estimated === true,
  };
}

function estimateTranscriptionMicroUsd(audio) {
  const size = typeof audio?.size === "number" ? audio.size : 0;
  // WebM/Opus browser recordings are commonly tens of kbps. This rough
  // duration estimate keeps hosted dictation from becoming unmetered when the
  // upstream API does not return token usage.
  const estimatedSeconds = size > 0 ? Math.max(1, (size * 8) / 24_000) : 1;
  const estimatedMinutes = estimatedSeconds / 60;
  const estimated = Math.ceil(estimatedMinutes * transcriptionUsdPerMinute * 1_000_000);
  return Math.max(transcriptionMinMicroUsd, estimated);
}

function isAllowedAudioMimeType(type) {
  const normalized = stringValue(type).split(";")[0].trim().toLowerCase();
  return [
    "audio/aac",
    "audio/flac",
    "audio/m4a",
    "audio/mp3",
    "audio/mp4",
    "audio/mpeg",
    "audio/ogg",
    "audio/opus",
    "audio/wav",
    "audio/webm",
    "audio/x-m4a",
    "audio/x-wav",
    "video/webm",
  ].includes(normalized);
}

function createPrivateQueryMetadata(query) {
  return {
    queryHash: crypto.createHash("sha256").update(query).digest("hex"),
    queryLength: query.length,
  };
}

function createMockRealtimeSdp() {
  return [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "s=Mind Atlas staging mock Realtime",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=sctp-port:5000",
    "",
  ].join("\r\n");
}

function estimateTokens(value) {
  return Math.max(1, Math.ceil(stringValue(value).length / 4));
}

function creditPercent(account) {
  const limit = Number(account?.credit_limit_micro_usd ?? MONTHLY_CREDIT_MICRO_USD);
  const remaining = Number(account?.credit_remaining_micro_usd ?? 0);
  if (limit <= 0) return 0;
  return Math.max(0, Math.min(100, (remaining / limit) * 100));
}

async function applyStripeEvent(event) {
  const object = event?.data?.object ?? {};
  const stripeEventId = stringValue(event?.id) || crypto.randomUUID();
  if (event.type === "checkout.session.completed") {
    const userId = stringValue(object.client_reference_id) || stringValue(object.metadata?.mind_atlas_user_id);
    if (!userId) return;
    const subscriptionId = stringValue(object.subscription);
    const subscription = subscriptionId ? await stripeGet(`/v1/subscriptions/${subscriptionId}`) : null;
    const patch = stripePatchFromStripeSubscription(subscription, object.customer, stripePriceId);
    await upsertSubscriptionByUserId(userId, patch);
    await recordServerAnalyticsEventSafe("checkout_completed", {
      eventId: `stripe:${stripeEventId}:checkout`,
      userId,
      pageGroup: "app",
      properties: { currency: patch.currency, amount_minor: patch.unitAmountMinor ?? 0 },
    });
    return;
  }
  if (event.type?.startsWith("customer.subscription.")) {
    const customerId = stringValue(object.customer);
    const userId = stringValue(object.metadata?.mind_atlas_user_id);
    const patch = stripePatchFromStripeSubscription(object, customerId, stripePriceId);
    const updated = await upsertStripeSubscription(customerId, patch, userId);
    if (event.type === "customer.subscription.created" && patch.status === "active") {
      await recordServerAnalyticsEventSafe("subscription_activated", {
        eventId: `stripe:${stripeEventId}:activated`,
        userId: updated?.user_id ?? userId,
        pageGroup: "app",
        properties: { currency: patch.currency, amount_minor: patch.unitAmountMinor ?? 0, billing_interval: patch.billingInterval },
      });
    }
    if (event.type === "customer.subscription.deleted" || patch.status === "canceled") {
      await recordServerAnalyticsEventSafe("subscription_cancelled", {
        eventId: `stripe:${stripeEventId}:cancelled`,
        userId: updated?.user_id ?? userId,
        pageGroup: "app",
        properties: { cancel_at_period_end: patch.cancelAtPeriodEnd === true },
      });
    }
    return;
  }
  if (event.type === "invoice.paid" || event.type === "invoice.payment_succeeded") {
    const customerId = stringValue(object.customer);
    const subscriptionId = stripeInvoiceSubscriptionId(object);
    const subscription = subscriptionId ? await stripeGet(`/v1/subscriptions/${subscriptionId}`) : null;
    const userId = stringValue(subscription?.metadata?.mind_atlas_user_id)
      || stringValue(object.subscription_details?.metadata?.mind_atlas_user_id)
      || stringValue(object.metadata?.mind_atlas_user_id);
    const patch = stripePatchFromStripeSubscription(subscription, customerId, stripePriceId);
    const updated = await upsertStripeSubscription(customerId, patch, userId);
    await recordServerAnalyticsEventSafe("invoice_paid", {
      eventId: `stripe:${stripeEventId}:paid`,
      userId: updated?.user_id ?? userId,
      pageGroup: "app",
      properties: {
        currency: stringValue(object.currency) || patch.currency,
        amount_minor: Number(object.amount_paid ?? patch.unitAmountMinor ?? 0),
      },
    });
    return;
  }
  if (event.type === "invoice.payment_failed") {
    const customerId = stringValue(object.customer);
    const updated = customerId ? await upsertSubscriptionByStripeCustomer(customerId, { status: "past_due" }) : null;
    await recordServerAnalyticsEventSafe("payment_failed", {
      eventId: `stripe:${stripeEventId}:failed`,
      userId: updated?.user_id ?? null,
      pageGroup: "app",
      properties: {
        currency: stringValue(object.currency) || "usd",
        amount_minor: Number(object.amount_due ?? 0),
        failure_code: stringValue(object.last_finalization_error?.code) || "payment_failed",
      },
    });
  }
}

async function upsertStripeSubscription(customerId, patch, fallbackUserId = "") {
  const updated = customerId ? await upsertSubscriptionByStripeCustomer(customerId, patch) : null;
  if (updated || !fallbackUserId) return updated;
  return await upsertSubscriptionByUserId(fallbackUserId, patch);
}

function stripeInvoiceSubscriptionId(invoice) {
  return stringValue(invoice?.subscription)
    || stringValue(invoice?.parent?.subscription_details?.subscription)
    || stringValue(invoice?.lines?.data?.[0]?.subscription);
}

async function stripeGet(pathname) {
  const response = await fetch(`https://api.stripe.com${pathname}`, {
    headers: { Authorization: `Bearer ${stripeSecretKey}` },
  });
  return await readUpstreamJson(response);
}

async function stripeFormRequest(pathname, params) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") body.set(key, String(value));
  }
  const response = await fetch(`https://api.stripe.com${pathname}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${stripeSecretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  return await readUpstreamJson(response);
}

function verifyStripeSignature(rawBody, signatureHeader) {
  const parts = Object.fromEntries(signatureHeader.split(",").map((part) => {
    const [key, value] = part.split("=");
    return [key, value];
  }));
  const timestamp = parts.t;
  const signature = parts.v1;
  if (!timestamp || !signature) throw new ServiceError(400, "Stripe signature is missing");
  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) throw new ServiceError(400, "Stripe signature timestamp is invalid");
  const timestampAgeSeconds = Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds);
  if (stripeWebhookToleranceSeconds > 0 && timestampAgeSeconds > stripeWebhookToleranceSeconds) {
    throw new ServiceError(400, "Stripe signature timestamp is outside the allowed tolerance");
  }
  const expected = crypto.createHmac("sha256", stripeWebhookSecret).update(`${timestamp}.${rawBody.toString("utf8")}`).digest("hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  const signatureBuffer = Buffer.from(signature, "hex");
  if (expectedBuffer.length !== signatureBuffer.length || !crypto.timingSafeEqual(expectedBuffer, signatureBuffer)) {
    throw new ServiceError(400, "Stripe signature verification failed");
  }
}

async function fetchFormJson(url, params) {
  const body = new URLSearchParams(params);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  return await readUpstreamJson(response);
}

async function readJson(request, maxBytes = jsonBodyMaxBytes) {
  const raw = await readRawBody(request, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ServiceError(400, "Request body must be valid JSON");
  }
}

async function readFormData(request) {
  const raw = await readRawBody(request, formBodyMaxBytes);
  const webRequest = new Request("http://mind-atlas.local", {
    method: request.method,
    headers: nodeHeadersToFetchHeaders(request.headers),
    body: raw,
  });
  return await webRequest.formData();
}

async function readRawBody(request, maxBytes = jsonBodyMaxBytes) {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ServiceError(413, "Request body is too large");
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new ServiceError(413, "Request body is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readUpstreamJson(response) {
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    console.warn("Upstream returned malformed JSON", { status: response.status, bodyPreview: text.slice(0, 500) });
    throw new ServiceError(response.ok ? 502 : response.status, "Upstream returned malformed JSON");
  }
  if (!response.ok) {
    console.warn("Upstream request failed", { status: response.status, bodyPreview: text.slice(0, 500) });
    throw new ServiceError(response.status, `Upstream request failed with ${response.status}`);
  }
  return data;
}

async function serveStatic(response, method, pathname, root = distDir) {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  if (!fs.existsSync(root)) throw new ServiceError(404, "not_found", "Not found");
  const distRoot = await fsp.realpath(path.resolve(root));
  const normalized = path.normalize(decodePathname(safePath).replace(/^[/\\]+/, ""));
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) {
    throw new ServiceError(403, "Forbidden");
  }
  let filePath = path.resolve(distRoot, normalized);
  if (!isPathWithin(filePath, distRoot)) throw new ServiceError(403, "Forbidden");
  if (fs.existsSync(filePath) && (await fsp.stat(filePath)).isDirectory()) {
    filePath = path.join(filePath, "index.html");
  }
  const status = fs.existsSync(filePath) ? 200 : 404;
  if (status === 404) filePath = path.join(distRoot, "404.html");
  const realFilePath = await fsp.realpath(filePath);
  if (!isPathWithin(realFilePath, distRoot)) throw new ServiceError(403, "Forbidden");
  const stat = await fsp.stat(realFilePath);
  const noCache = realFilePath.endsWith(".html") || realFilePath.endsWith("robots.txt") || realFilePath.endsWith("sitemap.xml");
  response.writeHead(status, {
    "Content-Type": contentType(realFilePath),
    "Content-Length": stat.size,
    "Cache-Control": noCache ? "no-cache" : "public, max-age=31536000, immutable",
    ...(status === 404 ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
  });
  if (method === "HEAD") {
    response.end();
    return;
  }
  fs.createReadStream(realFilePath).pipe(response);
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function decodePathname(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ServiceError(400, "Request path is invalid");
  }
}

function isPathWithin(filePath, rootDir) {
  const relative = path.relative(rootDir, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function createServiceErrorPayload(error, fallbackStatus, fallbackMessage) {
  const status = error instanceof ServiceError ? error.status : fallbackStatus;
  const message = error instanceof Error ? error.message : fallbackMessage;
  const code = error instanceof ServiceError && error.code ? error.code : serviceErrorCode(status, message);
  const payload = {
    error: serviceErrorMessage(code, status, message),
    code,
  };
  const params = error instanceof ServiceError ? safeServiceErrorParams(error.params) : undefined;
  return params ? { ...payload, params } : payload;
}

function safeServiceErrorParams(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, item]) =>
    typeof item === "string" || typeof item === "number" || typeof item === "boolean",
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function serviceErrorCode(status, message) {
  const text = stringValue(message).toLowerCase();
  if (text.includes("google login")) return "auth_required";
  if (status === 402 && text.includes("subscription")) return "subscription_required";
  if (text.includes("billing period")) return "billing_period_unavailable";
  if (status === 402 && (text.includes("exhausted") || text.includes("too low"))) return "credit_exhausted";
  if (status === 413 && text.includes("cloud notebook")) return "cloud_notebook_too_large";
  if (status === 413 && text.includes("audio")) return "audio_too_large";
  if (status === 413 || text.includes("too large") || text.includes("per-request safety limit")) return "request_too_large";
  if (text.includes("not enabled for") || text.includes("no enabled model")) return "model_not_enabled";
  if (text.includes("pricing is not configured")) return "pricing_not_configured";
  if (text.includes("not configured") || text.includes("api key")) return "service_not_configured";
  if (status === 403 && text.includes("origin")) return "origin_not_allowed";
  if (status === 403) return "request_forbidden";
  if (status === 429) return "rate_limited";
  if (status >= 500 || status === 401 || status === 403) return "provider_unavailable";
  if (status === 400) return "bad_request";
  return "service_error";
}

function serviceErrorMessage(code, status, message) {
  switch (code) {
    case "auth_required":
      return "Google login is required.";
    case "subscription_required":
      return "An active Mind Atlas Pro subscription is required for AI features.";
    case "billing_period_unavailable":
      return "Mind Atlas token renewal date is still syncing.";
    case "credit_exhausted":
      return "Mind Atlas token for this billing period is exhausted.";
    case "cloud_notebook_too_large":
      return "Cloud notebook text data is too large to save.";
    case "audio_too_large":
      return "The audio file is too large for hosted dictation.";
    case "request_too_large":
      return "The request is too large for hosted AI limits.";
    case "model_not_enabled":
      return "The selected model is not enabled.";
    case "pricing_not_configured":
      return "Pricing is not configured for this model.";
    case "service_not_configured":
      return "Mind Atlas service is not fully configured.";
    case "origin_not_allowed":
      return "Request origin is not allowed.";
    case "request_forbidden":
      return "This request is not allowed.";
    case "provider_unavailable":
      return "The AI provider is temporarily unavailable.";
    case "rate_limited":
      return "Too many requests. Please wait a little and try again.";
    case "bad_request":
      return scrubServiceErrorMessage(message) || "The request could not be accepted.";
    default:
      return status >= 500 ? "Mind Atlas service failed." : scrubServiceErrorMessage(message) || "Mind Atlas service request failed.";
  }
}

function scrubServiceErrorMessage(message) {
  return stringValue(message)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [secret]")
    .replace(/\b(sk|rk|pk|whsec|ghp|glpat)_[A-Za-z0-9._-]+/g, "[secret]")
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[secret]")
    .trim()
    .slice(0, 220);
}

function buildCanonicalPageRedirect(pathname, searchParams) {
  if (pathname === "/index.html") return "/";
  if (!["/about.html", "/privacy.html", "/terms.html"].includes(pathname)) return "";
  const aliases = {
    pt: "pt-BR",
    "pt-pt": "pt-BR",
    zh: "zh-Hans",
    "zh-cn": "zh-Hans",
    "zh-sg": "zh-Hans",
    "zh-tw": "zh-Hant",
    "zh-hk": "zh-Hant",
    "zh-mo": "zh-Hant",
  };
  const supported = new Set(["en", "ja", "es", "pt-BR", "fr", "de", "ko", "zh-Hans", "zh-Hant", "id", "hi", "ar"]);
  const requested = stringValue(searchParams.get("locale")).replaceAll("_", "-");
  const lower = requested.toLowerCase();
  const locale = aliases[lower]
    || [...supported].find((item) => item.toLowerCase() === lower)
    || "en";
  const retained = new URLSearchParams();
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    const value = stringValue(searchParams.get(key)).trim().slice(0, 160);
    if (value) retained.set(key, value);
  }
  const query = retained.toString();
  return `/${locale}${pathname}${query ? `?${query}` : ""}`;
}

function redirectResponse(response, location, status = 302) {
  response.writeHead(status, { Location: location });
  response.end();
}

function setCors(request, response) {
  const allowed = allowedOrigins();
  const origin = request.headers.origin;
  if (origin && allowed.includes(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Stripe-Signature");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
}

function enforceBrowserOrigin(request, url) {
  if (!isBrowserMutableApiRequest(request, url)) return;
  const origin = stringValue(request.headers.origin).replace(/\/+$/, "");
  if (origin) {
    if (!allowedOrigins().includes(origin)) {
      throw new ServiceError(403, "Request origin is not allowed");
    }
    return;
  }
  const referer = stringValue(request.headers.referer);
  if (referer) {
    try {
      const refererOrigin = new URL(referer).origin.replace(/\/+$/, "");
      if (allowedOrigins().includes(refererOrigin)) return;
    } catch {
      // fall through to fail-closed error
    }
  }
  if (isProductionOrigin()) {
    throw new ServiceError(403, "Request origin is not allowed");
  }
}

function isBrowserMutableApiRequest(request, url) {
  const method = stringValue(request.method).toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return false;
  if (!url.pathname.startsWith("/api/")) return false;
  return url.pathname !== "/api/billing/stripe/webhook";
}

function allowedOrigins() {
  return parseListEnv("MIND_ATLAS_ALLOWED_ORIGIN", [publicOrigin])
    .map((origin) => origin.replace(/\/+$/, ""))
    .filter((origin) => origin && origin !== "*");
}

function setCookie(response, name, value, options = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (cookieSecure) parts.push("Secure");
  if (typeof options.maxAge === "number") parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  response.setHeader("Set-Cookie", appendHeader(response.getHeader("Set-Cookie"), parts.join("; ")));
}

function appendHeader(current, value) {
  if (!current) return value;
  return Array.isArray(current) ? [...current, value] : [current, value];
}

function parseCookies(header = "") {
  return Object.fromEntries(
    String(header).split(";").map((part) => {
      const index = part.indexOf("=");
      if (index < 0) return ["", ""];
      return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    }).filter(([key]) => key),
  );
}

function bearerHeaders(apiKey, extra = {}) {
  return {
    Authorization: `Bearer ${apiKey}`,
    ...extra,
  };
}

function readBoolEnv(name, fallback = false) {
  const raw = getEnv(name);
  if (!raw) return fallback;
  const value = raw.toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function nodeHeadersToFetchHeaders(headers) {
  const output = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) output.append(key, item);
    } else if (value !== undefined) {
      output.set(key, value);
    }
  }
  return output;
}

// OpenAI's thinking models take a reasoning effort; the older chat models do not.
// A model that rejects the value is remembered so the next request leaves it out.
const OPENAI_REASONING_EFFORTS = ["default", "none", "low", "medium", "high", "xhigh", "max"];
const openAiEffortUnsupported = new Set();
/** Models that take function tools only when reasoning_effort is explicitly "none" */
const openAiToolsNeedNoEffort = new Set();

function modelReasoningEfforts(provider, model) {
  if (provider.id !== "openai") return provider.supportedReasoningEfforts;
  if (!model || !supportsReasoningEffort(model) || openAiEffortUnsupported.has(model)) return ["default"];
  return OPENAI_REASONING_EFFORTS;
}

function applyReasoningEffort(body, effort) {
  const value = stringValue(effort);
  if (!value || value === "default") return;
  if (!supportsReasoningEffort(body.model) || openAiEffortUnsupported.has(body.model)) return;
  if (OPENAI_REASONING_EFFORTS.includes(value) || value === "minimal") {
    body.reasoning_effort = value;
  }
}

function isReasoningEffortError(text) {
  return /reasoning_effort/i.test(stringValue(text));
}

function usesChatCompletionsMaxCompletionTokens(provider, model) {
  if (provider?.id !== "openai") return false;
  return supportsReasoningEffort(model);
}

function supportsReasoningEffort(model) {
  const normalized = stringValue(model).toLowerCase();
  return /^o\d/.test(normalized) || /^gpt-([5-9]|\d{2,})/.test(normalized) || normalized.includes("reasoning");
}

function extractResponseText(data) {
  if (typeof data.output_text === "string") return data.output_text;
  if (Array.isArray(data.output)) {
    return data.output.flatMap((item) => Array.isArray(item?.content) ? item.content : [])
      .map((content) => typeof content?.text === "string" ? content.text : "")
      .join("");
  }
  return "";
}

function extractResponseCitations(data) {
  const citations = [];
  const text = JSON.stringify(data);
  for (const match of text.matchAll(/"url"\s*:\s*"([^"]+)"/g)) {
    const url = match[1].replace(/\\\//g, "/");
    if (!citations.some((item) => item.url === url)) citations.push({ url });
  }
  return citations.slice(0, 12);
}

function safeJsonParse(value, fallback) {
  try {
    return typeof value === "string" ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

const cloudNodeKinds = new Set(["root", "workArea", "artifact", "event", "concept", "thread"]);
const cloudNodeTypes = new Set(["human_prompt", "ai_reply", "tool_call", "tool_result", "approval_request", "note", "file_context"]);
const cloudStatuses = new Set(["waiting", "done"]);
const cloudTextures = new Set(["speckled", "bands", "freckles", "craters", "mist", "cell"]);
const cloudAuthors = new Set(["human", "ai", "tool", "system"]);
const nativeBoardRecordModes = new Map([
  ["kif", "shogi"],
  ["pgn", "chess"],
  ["sgf", "go"],
]);

function normalizeCloudNotebookPayload(payload) {
  if (!payload || typeof payload !== "object") throw new ServiceError(400, "Cloud notebook payload is invalid");
  if (payload.record !== undefined) {
    const record = normalizeCloudBoardRecord(payload.record);
    const title = safeCloudText(payload.title || record.title || "Mind Atlas", "Mind Atlas", 240);
    const sizeBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
    if (sizeBytes > cloudNotebookMaxBytes) {
      throw new ServiceError(413, "cloud_notebook_too_large", "Board record is too large to save");
    }
    return { data: record, title, fileFormat: record.format, sizeBytes };
  }
  const rootInput = payload.root ?? payload;
  const state = { count: 0 };
  const root = normalizeCloudAtlasNode(rootInput, 0, state);
  const title = safeCloudText(payload.title || root.title || "Mind Atlas", "Mind Atlas", 240);
  const encoded = Buffer.byteLength(JSON.stringify(root), "utf8");
  if (encoded > cloudNotebookMaxBytes) {
    throw new ServiceError(413, "cloud_notebook_too_large", "Cloud notebook is too large to save");
  }
  return { data: root, title, fileFormat: "mindatlas", sizeBytes: encoded };
}

function normalizeCloudBoardRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError(400, "Board record payload is invalid");
  }
  const format = stringValue(value.format).toLowerCase();
  const expectedMode = nativeBoardRecordModes.get(format);
  if (!expectedMode || value.kind !== "board-record" || value.schemaVersion !== 1 || value.mode !== expectedMode) {
    throw new ServiceError(400, "Board record format does not match its game mode");
  }
  const text = typeof value.text === "string" ? value.text : "";
  if (!text.trim()) throw new ServiceError(400, "Board record text is empty");
  if (Buffer.byteLength(text, "utf8") > cloudNotebookMaxBytes) {
    throw new ServiceError(413, "cloud_notebook_too_large", "Board record is too large to save");
  }
  return {
    kind: "board-record",
    schemaVersion: 1,
    mode: expectedMode,
    format,
    title: safeCloudText(value.title, "Mind Atlas", 240),
    text,
  };
}

function normalizeCloudAtlasNode(value, depth, state) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError(400, "Cloud notebook node is invalid");
  }
  state.count += 1;
  if (state.count > cloudNotebookMaxNodes) throw new ServiceError(413, "Cloud notebook has too many nodes");
  const now = new Date().toISOString();
  const isRoot = depth === 0;
  const id = safeCloudText(value.id, `${isRoot ? "root" : "node"}-${crypto.randomUUID()}`, 240);
  const children = Array.isArray(value.children)
    ? value.children.map((child) => normalizeCloudAtlasNode(child, depth + 1, state))
    : [];
  return compactObject({
    id,
    kind: isRoot ? "root" : cloudNodeKinds.has(value.kind) ? value.kind : "thread",
    nodeType: cloudNodeTypes.has(value.nodeType) ? value.nodeType : "note",
    title: safeCloudString(value.title, ""),
    subtitle: safeCloudString(value.subtitle, ""),
    body: safeCloudString(value.body, ""),
    author: cloudAuthors.has(value.author) ? value.author : "human",
    status: cloudStatuses.has(value.status) ? value.status : "waiting",
    color: safeCloudText(value.color, "#6f8cff", 80),
    texture: cloudTextures.has(value.texture) ? value.texture : "speckled",
    radius: safeCloudRadius(value.radius, isRoot ? 80 : 28),
    summary: safeCloudString(value.summary, ""),
    nextDecision: safeCloudString(value.nextDecision, ""),
    tags: Array.isArray(value.tags)
      ? value.tags.filter((tag) => typeof tag === "string").map((tag) => tag.slice(0, 160)).slice(0, 100)
      : [],
    attachments: [],
    createdAt: safeCloudDate(value.createdAt, now),
    updatedAt: safeCloudDate(value.updatedAt, now),
    position: isVec3(value.position) ? value.position : undefined,
    reminderAt: typeof value.reminderAt === "string" && value.reminderAt ? value.reminderAt.slice(0, 120) : undefined,
    reminderFiredAt: typeof value.reminderFiredAt === "string" && value.reminderFiredAt ? value.reminderFiredAt.slice(0, 120) : undefined,
    cardPlanetId: typeof value.cardPlanetId === "string" && value.cardPlanetId ? value.cardPlanetId.slice(0, 120) : undefined,
    notebookMode: isRoot ? normalizeCloudNotebookMode(value.notebookMode) : undefined,
    structuredContent: normalizeCloudStructuredContent(value.structuredContent),
    children,
  });
}

function normalizeCloudNotebookMode(value) {
  return value === "shogi" || value === "chess" || value === "go" ? value : undefined;
}

function normalizeCloudStructuredContent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1) return undefined;
  const role = value.role === "record-root" || value.role === "move" ? value.role : undefined;
  const recordId = safeCloudText(value.recordId, "", 240);
  const sourceFormat = safeCloudText(value.sourceFormat, "", 16);
  const ply = boundedCloudPly(value.ply);
  if (!role || !recordId || ply === undefined) return undefined;

  if (value.kind === "shogi-record" && ["kif", "ki2", "csa", "new"].includes(sourceFormat) && typeof value.sfen === "string" && value.sfen) {
    return compactObject({
      kind: "shogi-record",
      schemaVersion: 1,
      role,
      recordId,
      sourceFormat,
      ply,
      sfen: value.sfen.slice(0, 500),
      specialMove: normalizeCloudShogiSpecialMove(value.specialMove),
      ...normalizeCloudStructuredCommon(value),
    });
  }

  if (value.kind === "chess-record" && ["pgn", "new"].includes(sourceFormat) && typeof value.fen === "string" && value.fen) {
    const nags = Array.isArray(value.nags)
      ? value.nags.filter((item) => Number.isInteger(item) && item >= 0 && item <= 255).slice(0, 32)
      : undefined;
    return compactObject({
      kind: "chess-record",
      schemaVersion: 1,
      role,
      recordId,
      sourceFormat,
      ply,
      fen: value.fen.slice(0, 500),
      nags,
      ...normalizeCloudStructuredCommon(value),
    });
  }

  if (value.kind === "go-record" && ["sgf", "new"].includes(sourceFormat) && typeof value.board === "string") {
    const boardSize = Number(value.boardSize);
    if (!Number.isInteger(boardSize) || boardSize < 2 || boardSize > 25 || value.board.length !== boardSize * boardSize || !/^[.XO]+$/.test(value.board)) {
      return undefined;
    }
    const setupBlack = normalizeCloudGoSetup(value.setupBlack);
    const setupWhite = normalizeCloudGoSetup(value.setupWhite);
    return compactObject({
      kind: "go-record",
      schemaVersion: 1,
      role,
      recordId,
      sourceFormat,
      ply,
      boardSize,
      board: value.board,
      color: value.color === "B" || value.color === "W" ? value.color : undefined,
      setupBlack,
      setupWhite,
      ...normalizeCloudStructuredCommon(value),
    });
  }

  return undefined;
}

function normalizeCloudStructuredCommon(value) {
  const result = {};
  for (const key of ["usi", "uci", "san", "vertex", "displayText"]) {
    if (typeof value[key] === "string" && value[key]) result[key] = value[key].slice(0, 240);
  }
  if (Number.isInteger(value.branchIndex) && value.branchIndex >= 0 && value.branchIndex < 1000) result.branchIndex = value.branchIndex;
  if (value.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata)) {
    const entries = Object.entries(value.metadata)
      .filter(([key, item]) => typeof key === "string" && typeof item === "string")
      .slice(0, 80)
      .map(([key, item]) => [safeCloudText(key, "", 120), safeCloudText(item, "", 1000)])
      .filter(([key, item]) => key && item);
    if (entries.length) result.metadata = Object.fromEntries(entries);
  }
  return result;
}

function normalizeCloudShogiSpecialMove(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const type = safeCloudText(value.type, "", 80);
  if (!type) return undefined;
  const name = safeCloudText(value.name, "", 240);
  return compactObject({ type, name: name || undefined });
}

function normalizeCloudGoSetup(value) {
  if (!Array.isArray(value)) return undefined;
  const setup = value.filter((item) => typeof item === "string" && /^[A-Z]{1,2}\d{1,2}$/.test(item)).slice(0, 625);
  return setup.length ? setup : undefined;
}

function boundedCloudPly(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10000 ? value : undefined;
}

function formatCloudNotebookEntry(row) {
  const title = stringValue(row.title) || "Mind Atlas";
  const fileFormat = nativeBoardRecordModes.has(row.file_format) ? row.file_format : "mindatlas";
  return {
    id: row.id,
    name: `${sanitizeFileLabel(title)}.${fileFormat}`,
    title,
    fileFormat,
    ...(fileFormat !== "mindatlas" ? { notebookMode: nativeBoardRecordModes.get(fileFormat) } : {}),
    size: Number(row.size_bytes ?? 0),
    updatedAt: dateIso(row.updated_at),
    visibility: row.visibility === "public" ? "public" : "private",
    ...(row.share_token ? { shareToken: row.share_token } : {}),
  };
}

function cloudNotebookContentResponse(row) {
  const fileFormat = stringValue(row.file_format).toLowerCase();
  if (nativeBoardRecordModes.has(fileFormat)) {
    return { record: normalizeCloudBoardRecord(row.data) };
  }
  return { root: row.data };
}

function createShareToken() {
  return crypto.randomBytes(18).toString("base64url");
}

function isShareToken(value) {
  return /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

function isCloudNotebookId(value) {
  return /^cld_[0-9a-fA-F-]{36}$/.test(value);
}

function safeCloudString(value, fallback) {
  return typeof value === "string" ? value : fallback;
}

function safeCloudText(value, fallback, maxLength) {
  const text = typeof value === "string" && value.trim() ? value.trim() : fallback;
  return text.length <= maxLength ? text : text.slice(0, maxLength);
}

function safeCloudDate(value, fallback) {
  return typeof value === "string" && value.trim() ? value.slice(0, 120) : fallback;
}

function safeCloudRadius(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(240, Math.round(number)) : fallback;
}

function sanitizeFileLabel(value) {
  const label = stringValue(value).trim().replace(/[\\/:*?"<>|#\r\n\t]+/g, "-").replace(/\s+/g, " ").slice(0, 80);
  return label || "Mind Atlas";
}

function dateIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function isVec3(value) {
  return Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === "number" && Number.isFinite(item));
}

function compactObject(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ""));
}

function safeReturnPath(value) {
  const pathValue = String(value || "/");
  if (!pathValue.startsWith("/") || pathValue.startsWith("//")) return "/";
  return pathValue;
}

function numberValue(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function stringValue(value) {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js") return "text/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".webmanifest") return "application/manifest+json";
  if (ext === ".txt") return "text/plain; charset=utf-8";
  if (ext === ".xml") return "application/xml; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".wasm") return "application/wasm";
  return "application/octet-stream";
}

class ServiceError extends Error {
  constructor(status, codeOrMessage, messageOrParams, params) {
    const explicitCode = typeof messageOrParams === "string" ? codeOrMessage : undefined;
    const message = typeof messageOrParams === "string" ? messageOrParams : codeOrMessage;
    super(message);
    this.status = status;
    this.code = explicitCode;
    this.params = typeof messageOrParams === "string" ? params : messageOrParams;
  }
}
