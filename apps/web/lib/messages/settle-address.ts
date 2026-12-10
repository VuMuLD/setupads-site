import { isAddressFragment } from "./customer-memory";

// VÁ ĐỢI-GỘP ĐỊA CHỈ — PHẦN 1 (chủ shop duyệt 10/12, phương án settle
// gate + retry sweep): mảnh địa chỉ phải im lặng đủ 45 giây mới được trả;
// vòng quét trong cron 1 phút chỉ nhặt tin trong 30 phút gần nhất.
// Module nhẹ, không kéo theo next-auth, để sim import được dưới sucrase-node.
export const SETTLE_ADDRESS_MS = 45 * 1000;
export const SETTLE_SWEEP_WINDOW_MS = 30 * 60 * 1000;
export const SETTLE_SWEEP_MAX_MESSAGES = 500;

export interface SettleSweepRow {
  id: string;
  conversationId: string;
  direction: "INBOUND" | "OUTBOUND";
  text: string;
  sentAt: Date;
  aiSuggestedReply: string | null;
}

/** Chọn tin mảnh địa chỉ đã "lắng" để vòng quét trả lời (vá đợi-gộp,
 * phần 1). Thuần túy (không chạm DB) để sim kiểm tra được: với mỗi hội
 * thoại, chỉ xét tin INBOUND chưa trả lời MỚI NHẤT; nó phải là mảnh địa
 * chỉ, tuổi >= 45 giây, trong 30 phút gần nhất, và không có OUTBOUND nào
 * sau nó (câu hỏi chen giữa đã được trả lời thì các mảnh trước đó không
 * trả thêm lần nữa). */
export function pickSettledAddressTargets(
  rows: SettleSweepRow[],
  nowMs: number = Date.now()
): SettleSweepRow[] {
  const byConv = new Map<string, SettleSweepRow[]>();
  rows.forEach((r) => {
    const list = byConv.get(r.conversationId);
    if (list) list.push(r);
    else byConv.set(r.conversationId, [r]);
  });
  const targets: SettleSweepRow[] = [];
  byConv.forEach((list) => {
    const sorted = list
      .slice()
      .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
    const latestInbound = sorted
      .slice()
      .reverse()
      .find((r) => r.direction === "INBOUND");
    if (!latestInbound) return;
    if (latestInbound.aiSuggestedReply !== null) return;
    const ageMs = nowMs - latestInbound.sentAt.getTime();
    if (ageMs < SETTLE_ADDRESS_MS || ageMs > SETTLE_SWEEP_WINDOW_MS) return;
    if (!isAddressFragment(latestInbound.text)) return;
    const hasOutboundAfter = sorted.some(
      (r) =>
        r.direction === "OUTBOUND" &&
        r.sentAt.getTime() > latestInbound.sentAt.getTime()
    );
    if (hasOutboundAfter) return;
    targets.push(latestInbound);
  });
  return targets;
}
