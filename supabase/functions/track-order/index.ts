import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";
import { getCorsHeaders, requireCsrf } from "../_shared/csrf.ts";
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
} from "../_shared/rateLimit.ts";
import {
  createTrackingToken,
  verifyTrackingToken,
} from "../_shared/trackingToken.ts";

type TrackOrderRequest = {
  orderNumber?: number | string;
  customerPhone?: string;
  trackingToken?: string;
};

function normalizeSouthAfricanPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");

  if (digits.startsWith("0027")) return `27${digits.slice(4)}`;
  if (digits.startsWith("27")) return digits;
  if (digits.startsWith("0")) return `27${digits.slice(1)}`;

  return digits;
}

function orderResponse(order: any, trackingToken?: string) {
  return Response.json({
    success: true,
    ...(trackingToken ? { trackingToken } : {}),
    order: {
      id: order.id,
      orderNumber: order.order_number,
      customerName: order.customer_name,
      items: order.items,
      total: order.total,
      status: order.status,
      paymentMethod: order.payment_method,
      createdAt: order.created_at,
      updatedAt: order.updated_at,
    },
  });
}

export default {
  fetch: withSupabase(
    {
      auth: ["publishable"],
      cors: {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers":
            "authorization, x-client-info, apikey, content-type, x-csrf-token",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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
            { error: "Method not allowed." },
            { status: 405, headers: corsHeaders },
          );
        }

        const body = (await req.json()) as TrackOrderRequest;

        // Existing tracking session: authenticate with the signed token.
        if (body.trackingToken) {
          const orderId = await verifyTrackingToken(body.trackingToken);

          if (!orderId) {
            return Response.json(
              { error: "Your tracking session has expired. Please verify your order again." },
              { status: 401, headers: corsHeaders },
            );
          }

          const { data: order, error } = await ctx.supabaseAdmin
            .from("orders")
            .select(`
              id,
              order_number,
              customer_name,
              items,
              total,
              status,
              payment_method,
              created_at,
              updated_at
            `)
            .eq("id", orderId)
            .maybeSingle();

          if (error) {
            console.error("Tracking session lookup error:", error);

            return Response.json(
              { error: "Could not look up your order." },
              { status: 500, headers: corsHeaders },
            );
          }

          if (!order) {
            return Response.json(
              { error: "Order not found." },
              { status: 404, headers: corsHeaders },
            );
          }

          return orderResponse(order);
        }

        // Initial verification requires an order number and phone number.
        const orderNumber = Number(body.orderNumber);
        const customerPhone = body.customerPhone?.trim();

        if (
          !Number.isSafeInteger(orderNumber) ||
          orderNumber <= 0 ||
          !customerPhone
        ) {
          return Response.json(
            { error: "Please provide a valid order number and phone number." },
            { status: 400, headers: corsHeaders },
          );
        }

        const normalizedPhone =
          normalizeSouthAfricanPhone(customerPhone);

        if (!/^27\d{9}$/.test(normalizedPhone)) {
          return Response.json(
            { error: "Please enter a valid South African phone number." },
            { status: 400, headers: corsHeaders },
          );
        }

        // Fail closed if the trusted gateway IP is unavailable.
        let clientIp: string;

        try {
          clientIp = getClientIp(req);
        } catch {
          console.error("Trusted client IP unavailable for order tracking.");

          return Response.json(
            { error: "Order tracking is temporarily unavailable." },
            { status: 503, headers: corsHeaders },
          );
        }

        const ipLimit = await checkRateLimit(
          ctx.supabaseAdmin,
          `track-order:ip:${clientIp}`,
          60,
          900,
        );

        if (!ipLimit.allowed) {
          return rateLimitResponse(ipLimit.retryAfterSeconds, corsHeaders);
        }

        const lookupLimit = await checkRateLimit(
          ctx.supabaseAdmin,
          `track-order:lookup:${clientIp}:${orderNumber}:${normalizedPhone}`,
          5,
          900,
        );

        if (!lookupLimit.allowed) {
          return rateLimitResponse(lookupLimit.retryAfterSeconds, corsHeaders);
        }

        const { data: orders, error: lookupError } =
          await ctx.supabaseAdmin
            .from("orders")
            .select(`
              id,
              order_number,
              customer_name,
              customer_phone,
              items,
              total,
              status,
              payment_method,
              created_at,
              updated_at
            `)
            .eq("order_number", orderNumber)
            .limit(1);

        if (lookupError) {
          console.error("Order tracking lookup error:", lookupError);

          return Response.json(
            { error: "Could not look up your order." },
            { status: 500, headers: corsHeaders },
          );
        }

        const order = orders?.find(
          (candidate) =>
            normalizeSouthAfricanPhone(candidate.customer_phone) ===
            normalizedPhone,
        );

        if (!order) {
          return Response.json(
            {
              error:
                "No matching order was found. Please check your order number and phone number.",
            },
            { status: 404, headers: corsHeaders },
          );
        }

        const trackingToken = await createTrackingToken(order.id);

        return orderResponse(order, trackingToken);
      } catch (error) {
        console.error("Track order error:", error);

        return Response.json(
          { error: "Something went wrong while tracking your order." },
          { status: 500, headers: corsHeaders },
        );
      }
    },
  ),
};
