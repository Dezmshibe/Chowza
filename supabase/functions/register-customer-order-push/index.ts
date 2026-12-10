import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";
import { getCorsHeaders, requireCsrf } from "../_shared/csrf.ts";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "../_shared/rateLimit.ts";
import { verifyTrackingToken } from "../_shared/trackingToken.ts";

type RegisterRequest = {
  trackingToken: string;
  token: string;
  platform: string;
};

export default {
  fetch: withSupabase(
    {
      auth: ["publishable"],
      cors: {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers":
            "authorization, x-client-info, apikey, content-type, x-csrf-token",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
        },
      },
    },
    async (req, ctx) => {
      const corsHeaders = getCorsHeaders(req);

      try {
        if (req.method === "OPTIONS") {
          return new Response("ok", {
            status: 200,
            headers: corsHeaders,
          });
        }

        const csrfError = await requireCsrf(req);
        if (csrfError) return csrfError;

        if (req.method !== "POST") {
          return Response.json(
            { success: false, error: "Method not allowed." },
            { status: 405, headers: corsHeaders },
          );
        }

        const body = (await req.json()) as RegisterRequest;

        const trackingToken = body.trackingToken?.trim();
        const token = body.token?.trim();
        const platform = body.platform?.toLowerCase();

        if (
          !trackingToken ||
          !token ||
          token.length > 4096 ||
          !["android", "ios"].includes(platform)
        ) {
          return Response.json(
            { success: false, error: "Invalid subscription details." },
            { status: 400, headers: corsHeaders },
          );
        }

        const orderId = await verifyTrackingToken(trackingToken);

        if (!orderId) {
          return Response.json(
            { success: false, error: "Invalid or expired tracking session." },
            { status: 401, headers: corsHeaders },
          );
        }

        let clientIp: string;

        try {
          clientIp = getClientIp(req);
        } catch {
          return Response.json(
            { success: false, error: "Notification registration is temporarily unavailable." },
            { status: 503, headers: corsHeaders },
          );
        }

        const ipLimit = await checkRateLimit(
          ctx.supabaseAdmin,
          `customer-push:ip:${clientIp}`,
          20,
          900,
        );

        if (!ipLimit.allowed) {
          return rateLimitResponse(ipLimit.retryAfterSeconds, corsHeaders);
        }

        const orderLimit = await checkRateLimit(
          ctx.supabaseAdmin,
          `customer-push:order:${orderId}`,
          10,
          900,
        );

        if (!orderLimit.allowed) {
          return rateLimitResponse(orderLimit.retryAfterSeconds, corsHeaders);
        }

        const { data: order, error: lookupError } =
          await ctx.supabaseAdmin
            .from("orders")
            .select("id")
            .eq("id", orderId)
            .maybeSingle();

        if (lookupError) {
          console.error("Order lookup failed:", lookupError);

          return Response.json(
            { success: false, error: "Could not verify the order." },
            { status: 500, headers: corsHeaders },
          );
        }

        if (!order) {
          return Response.json(
            { success: false, error: "Order not found." },
            { status: 404, headers: corsHeaders },
          );
        }

        const { error: saveError } = await ctx.supabaseAdmin
          .from("customer_order_push_subscriptions")
          .upsert(
            {
              order_id: order.id,
              token,
              platform,
              is_active: true,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "order_id,token" },
          );

        if (saveError) {
          console.error("Subscription save failed:", saveError);

          return Response.json(
            { success: false, error: "Could not save notification subscription." },
            { status: 500, headers: corsHeaders },
          );
        }

        return Response.json(
          { success: true },
          { headers: corsHeaders },
        );
      } catch (error) {
        console.error("Customer push registration error:", error);

        return Response.json(
          { success: false, error: "Something went wrong." },
          { status: 500, headers: corsHeaders },
        );
      }
    },
  ),
};
