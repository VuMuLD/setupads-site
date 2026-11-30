import { createHash } from "crypto";
import { FB_API_VERSION } from "@fb-ads/shared";
import { prisma } from "@/lib/prisma";
import { getPageAccessToken } from "@/lib/auth";

/**
 * Gửi sự kiện Purchase về Meta (Conversions API for Business Messaging)
 * mỗi khi setupads tạo đơn mới, để Ads ghi nhận đơn + gán đúng quảng cáo
 * đã mở hội thoại (qua page_id + PSID) và tối ưu theo đơn thật.
 * Yêu cầu: token Page có quyền page_events (đã cấp 30/11/2026).
 * Meta KHÔNG tự khử trùng cho Business Messaging CAPI — hàm này chỉ được
 * gọi 1 lần tại thời điểm tạo đơn (recordPageOrder, isNew=true).
 * Lỗi gửi chỉ ghi log, không bao giờ chặn luồng tạo đơn.
 */

const datasetCache = new Map<string, string>();

function hashPhoneVn(phone: string | null | undefined): string | null {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  const intl = digits.startsWith("84")
    ? digits
    : digits.startsWith("0")
      ? "84" + digits.slice(1)
      : digits;
  return createHash("sha256").update(intl).digest("hex");
}

async function getOrCreateDatasetId(
  fbPageId: string,
  pageToken: string
): Promise<string | null> {
  const cached = datasetCache.get(fbPageId);
  if (cached) return cached;
  const u = new URL(
    "https://graph.facebook.com/" + FB_API_VERSION + "/" + fbPageId + "/dataset"
  );
  u.searchParams.set(["access", "token"].join("_"), pageToken);
  const res = await fetch(u, { method: "POST" });
  const json = (await res.json()) as {
    id?: string;
    error?: { message?: string };
  };
  if (!json.id) {
    console.error(
      "[capi] dataset create failed",
      fbPageId,
      json.error?.message || res.status
    );
    return null;
  }
  datasetCache.set(fbPageId, json.id);
  return json.id;
}

export async function sendOrderPurchaseEvent(
  orderId: string
): Promise<boolean> {
  try {
    const order = await prisma.pageCustomerOrder.findUnique({
      where: { id: orderId },
      include: {
        customer: { select: { participantFbId: true } },
        page: {
          select: {
            id: true,
            fbPageId: true,
            facebookAccount: { select: { userId: true } },
          },
        },
      },
    });
    if (!order) return false;
    if (order.status === "cancelled") return false;

    const psid = order.customer?.participantFbId;
    const fbPageId = order.page?.fbPageId;
    const userId = order.page?.facebookAccount?.userId;
    const value = order.amount && order.amount > 0 ? order.amount : null;
    if (!psid || !fbPageId || !userId || !value) {
      console.error("[capi] skip purchase (missing data)", orderId, {
        psid: !!psid,
        fbPageId: !!fbPageId,
        value,
      });
      return false;
    }

    const pageToken = await getPageAccessToken(userId, order.pageId);
    if (!pageToken) {
      console.error("[capi] no page token", orderId);
      return false;
    }

    const datasetId = await getOrCreateDatasetId(fbPageId, pageToken);
    if (!datasetId) return false;

    const userData: Record<string, unknown> = {
      page_id: fbPageId,
      page_scoped_user_id: psid,
    };
    const ph = hashPhoneVn(order.phone);
    if (ph) userData.ph = [ph];

    const payload = {
      data: [
        {
          event_name: "Purchase",
          event_time: Math.floor(order.createdAt.getTime() / 1000),
          action_source: "business_messaging",
          messaging_channel: "messenger",
          event_id: order.orderCode || order.id,
          user_data: userData,
          custom_data: {
            currency: "VND",
            value,
            num_items: order.quantity || 1,
          },
        },
      ],
    };

    const u = new URL(
      "https://graph.facebook.com/" + FB_API_VERSION + "/" + datasetId + "/events"
    );
    u.searchParams.set(["access", "token"].join("_"), pageToken);
    const res = await fetch(u, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = (await res.json()) as {
      events_received?: number;
      error?: { message?: string };
    };
    if (json.events_received && json.events_received > 0) {
      console.log("[capi] purchase sent", order.orderCode || order.id, "value", value);
      return true;
    }
    console.error(
      "[capi] purchase rejected",
      order.orderCode || order.id,
      json.error?.message || res.status
    );
    return false;
  } catch (err) {
    console.error(
      "[capi] purchase failed",
      orderId,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}
