import { FacebookGraphClient } from "@/lib/facebook/graph-client";
import {
  checkUserMessagingPermission,
  formatMessagingError,
  MessagingPermissionError,
  refreshPageTokens,
} from "@/lib/facebook/messaging-access";
import {
  FACEBOOK_RATE_LIMIT_MESSAGE,
  isFacebookRateLimitError,
} from "@/lib/facebook/rate-limit";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/crypto/token-encryption";
import { generateMessageAdvice } from "@/lib/ai/message-advisor";
import { stripVnDiacritics } from "@/lib/messages/vn-text";
import {
  findBelowFloorOffer,
  FLOOR_HOLD_REPLY,
  normalizeProductName,
} from "@/lib/messages/price-floor-guard";
import { sanitizeFalseConfirmation } from "@/lib/messages/false-confirmation-guard";
import { learnAfterAiReply } from "@/lib/ai/customer-learning";
import { captureOrderFromConversation } from "@/lib/messages/orders";
import { isAddressFragment } from "@/lib/messages/customer-memory";
import {
  pickSettledAddressTargets,
  SETTLE_ADDRESS_MS,
  SETTLE_SWEEP_MAX_MESSAGES,
  SETTLE_SWEEP_WINDOW_MS,
} from "@/lib/messages/settle-address";
import {
  isRawJsonReply,
  resolveCustomerPhotoUrls,
  resolveProductImageUrls,
  sendConversationReply,
} from "@/lib/messages/send-page-reply";
import {
  customerAskedForPhotos,
  pickDetailPhotoFiles,
} from "@/lib/messages/photo-request";
import type { MessageDirection } from "@prisma/client";

const DEFAULT_CONVERSATION_LIMIT = 20;
const DEFAULT_MESSAGE_LIMIT = 20;
export const SYNC_RECENT_CONVERSATIONS = 20;
export const SYNC_RECENT_MESSAGES_PER_CONV = 20;
export const SYNC_FULL_MAX_MESSAGES = 400;
export const SYNC_FULL_CONV_BATCH = 25;
export const SYNC_FULL_MESSAGES_PER_CONV = 30;

// --- Rate limit theo tung Page: cooldown luu DB + backoff tang dan ---
// Khi 1 Page bi Facebook (hoac bo gioi han noi bo cua graph-client) chan
// do rate limit, ghi nhan de cac vong dong bo sau bo qua Page do cho den
// khi het cooldown, thay vi cu 5 phut lai goi va loi lai nhu cu.
const RATE_LIMIT_BASE_MINUTES = 30;
const RATE_LIMIT_MAX_MINUTES = 240;

function isRateLimitError(err: unknown): boolean {
  return (
    isFacebookRateLimitError(err) ||
    (err instanceof Error && /rate limit/i.test(err.message))
  );
}

async function recordPageRateLimit(
  pageId: string,
  currentStrikes: number
): Promise<number> {
  const strikes = currentStrikes + 1;
  const minutes = Math.min(
    RATE_LIMIT_BASE_MINUTES * 2 ** (strikes - 1),
    RATE_LIMIT_MAX_MINUTES
  );
  await prisma.page
    .update({
      where: { id: pageId },
      data: {
        rateLimitStrikes: strikes,
        rateLimitUntil: new Date(Date.now() + minutes * 60 * 1000),
      },
    })
    .catch(() => undefined);
  return minutes;
}

/** Tin khách chỉ là sticker like (👍) hoặc toàn emoji — không có câu hỏi nào để
 * tư vấn. Trước đây advisor vẫn bị gọi cho từng 👍 và trả về 1 bài pitch giá
 * đầy đủ, kể cả SAU khi khách đã chốt đơn (hội thoại Thong Vo Huy, đơn
 * #DH-20261103-003: 3 pitch liên tiếp trả lời 3 sticker like). */
export function isAckOnlyMessage(
  text: string | null,
  attachments: unknown
): boolean {
  const t = (text || "").trim();
  if (t && t !== "[Đính kèm]") {
    // RegExp qua constructor: tsconfig target < es6 không cho flag "u" trên literal
    const stripped = t
      .replace(
        new RegExp("[\\p{Extended_Pictographic}\\p{So}\\s\\uFE0F]", "gu"),
        ""
      )
      .trim();
    return stripped.length === 0;
  }
  if (!Array.isArray(attachments) || attachments.length === 0) return false;
  return attachments.every((a) => {
    const rec = a as { id?: string; name?: string } | null;
    const id = rec?.id || "";
    const name = rec?.name || "";
    return id.startsWith("sticker_") || name.startsWith("sticker-");
  });
}

/** Phân loại lượt đơn giản giữa hội thoại (chủ shop duyệt 01/12): câu hỏi
 * thông tin ngắn (thông số, loại bếp, ship, COD, xin ảnh...) → Flash cho
 * nhanh. Có số giá/mặc cả/so giá đối thủ/phàn nàn/lỗi sản phẩm hoặc tin dài
 * > 120 ký tự → giữ Pro xử lý cho chắc. So khớp trên chữ đã bỏ dấu. */
const HARD_TURN_PATTERNS: RegExp[] = [
  /\d{3}\s*k/,
  /\d{3}[.,]000/,
  /giam gia|giam them|bot gia|bot di|bot them|mac qua|dat qua|re hon|mac hon/,
  /ben kia|cho khac|shop khac|doi thu|so sanh|gia khac/,
  /khong mua|thoi khong|huy don|tra hang|doi tra|hoan tien/,
  /bi nut|bi vo|bi hong|bi loi|khong dung duoc|chay|that vong|lua dao|scam|te qua|kem qua/,
];

export function isSimpleTurn(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw || raw.length > 120) return false;
  const t = stripVnDiacritics(raw).toLowerCase();
  return !HARD_TURN_PATTERNS.some((re) => re.test(t));
}

/** Mẫu trả lời KHÔNG gọi AI (tối ưu token, chủ shop duyệt 01/12):
 * - Tin đầu tiên của hội thoại: đúng câu đầu chuẩn của shop + ảnh vòng 1
 *   (luồng gửi ảnh ở dưới tự kèm như lượt AI). Tin đầu đã có SĐT thì để AI
 *   xử lý (khách có ý chốt ngay, cần trả lời theo ngữ cảnh).
 * - Tin like/sticker/emoji giữa hội thoại: câu tư vấn mẫu (luật móc nối),
 *   tối đa 1 lần/60 phút để khách bấm like liên tục không bị trả lời dồn. */
const FIRST_REPLY_TEMPLATE = `Dạ bộ nồi Đức 6 món cao cấp giá 699.000đ, được kiểm tra hàng trước khi nhận và miễn phí ship anh/chị nhé 🍳
Anh/chị dùng bếp ga hay bếp từ để em tư vấn tốt nhất cho mình ạ?`;
const ACK_REPLY_TEMPLATE =
  "Anh/chị dùng bếp ga hay bếp từ để em tư vấn tốt nhất cho mình ạ?";

async function buildTemplateAdvice(args: {
  pageId: string;
  conversationId: string;
  message: { id: string; text: string; sentAt: Date };
  inboundText: string;
  isAckOnly: boolean;
  isFirstContact: boolean;
}) {
  // Chỉ tin like/sticker/emoji mới dùng mẫu (không có câu hỏi để trả lời).
  // Tin đầu có chữ đi đường AI Flash để trả lời đúng câu hỏi của khách
  // (chủ shop chốt 01/12, ca Le Hung hỏi bếp từ mà mẫu chào chung chung).
  if (!args.isAckOnly) return null;
  const isFirstContact = args.isFirstContact;
  if (!isFirstContact) {
    const recentAckReply = await prisma.pageMessage.findFirst({
      where: {
        conversationId: args.conversationId,
        direction: "INBOUND",
        id: { not: args.message.id },
        aiSuggestedReply: ACK_REPLY_TEMPLATE,
        aiReplyAt: {
          gte: new Date(args.message.sentAt.getTime() - 60 * 60 * 1000),
        },
      },
      select: { id: true },
    });
    if (recentAckReply) return null;
  }
  const primaryProduct = await prisma.pageProduct.findFirst({
    where: { pageId: args.pageId, isActive: true },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
    select: { id: true },
  });
  return {
    reply: isFirstContact ? FIRST_REPLY_TEMPLATE : ACK_REPLY_TEMPLATE,
    nextStage: "discovery",
    consultingStage: "discovery",
    consultingStageLabel: "",
    customerContext: null,
    recommendedProducts: primaryProduct
      ? [{ id: primaryProduct.id, reason: "template" }]
      : [],
    sendImages: primaryProduct ? [primaryProduct.id] : [],
    sendCustomerPhotos: [] as string[],
    model: "template",
  };
}

/** Đợt tin dồn (vá 10/11, ca Hong Đang): khách gửi nhiều tin ngắn liên
 * tiếp, mỗi tin một lượt sync chạy song song — bot trả lời TỪNG tin nên
 * khách nhận 2-3 tin chồng nhau, lặp lại cùng một ý (xin SĐT/địa chỉ
 * 2 lần trong 2 giây). Rule: nếu đã có tin inbound MỚI HƠN (có nội dung
 * trả lời được) chưa được AI trả lời, bỏ qua tin cũ — tin mới nhất của
 * đợt sẽ trả lời một lần với đầy đủ ngữ cảnh. */
async function findNewerUnansweredInbound(
  conversationId: string,
  message: { id: string; sentAt: Date }
) {
  const candidates = await prisma.pageMessage.findMany({
    where: {
      conversationId,
      direction: "INBOUND",
      aiSuggestedReply: null,
      OR: [
        { sentAt: { gt: message.sentAt } },
        { sentAt: message.sentAt, id: { gt: message.id } },
      ],
    },
    select: { id: true, text: true, attachments: true },
    take: 10,
  });
  return candidates.find(
    (c) =>
      Boolean(c.text) &&
      c.text !== "[Đính kèm]" &&
      !isAckOnlyMessage(c.text, c.attachments)
  );
}

async function autoReplyToInbound(
  page: { id: string; autoAiEnabled: boolean },
  conversationId: string,
  message: { id: string; text: string; sentAt: Date },
  userId: string
): Promise<boolean> {
  if (!page.autoAiEnabled) return false;

  const alreadyReplied = await prisma.pageMessage.findFirst({
    where: {
      conversationId,
      direction: "OUTBOUND",
      sentAt: { gt: message.sentAt },
    },
  });
  if (alreadyReplied) return false;

  // Gộp đợt tin (kiểm tra sớm): tin mới hơn trong đợt sẽ trả lời thay.
  if (await findNewerUnansweredInbound(conversationId, message)) {
    console.info(
      `[syncPageMessages] Gộp đợt tin: bỏ qua tin ${message.id} vì có tin mới hơn chưa trả lời (hội thoại ${conversationId})`
    );
    return false;
  }

  // Không pitch cho tin chỉ là 👍/sticker/emoji xác nhận — không có gì để trả
  // lời mà gửi bài pitch giá là spam, kể cả trước lẫn sau khi chốt đơn.
  const msgRow = await prisma.pageMessage.findUnique({
    where: { id: message.id },
    select: { text: true, attachments: true },
  });
  // Tin like/sticker/emoji (chủ shop chốt 01/12): vẫn trả lời bằng câu tư vấn
  // mẫu ở dưới (không gọi AI), trừ khi đã có đơn hoàn chỉnh — luật im lặng
  // sau đơn ngay dưới vẫn thắng. (Trước 01/12: bỏ qua hẳn, không trả lời.)
  const isAckOnly = Boolean(
    msgRow && isAckOnlyMessage(msgRow.text, msgRow.attachments)
  );

  // Hội thoại đã có đơn HOÀN CHỈNH (chưa hủy, đủ SĐT + địa chỉ) hay
  // chưa — quyết định chế độ trả lời. Đơn nháp thiếu thông tin KHÔNG
  // tính là đã chốt (vá 10/11, ca #DH-20261110-005): bot vẫn trả lời
  // bình thường để lấy đủ thông tin thay vì im lặng giữa chừng.
  const existingOrder = await prisma.pageCustomerOrder.findFirst({
    where: {
      conversationId,
      status: { not: "cancelled" },
      phone: { not: null },
      address: { not: null },
    },
    select: { id: true },
  });

  // LUẬT IM LẶNG SAU ĐƠN (chủ shop chốt 2026-11-06): khách đã chốt và gửi
  // SĐT + địa chỉ → Page gửi phiếu xác nhận, sau đó bot KHÔNG nhắn thêm bất
  // cứ tin nào nữa trong hội thoại này — không tư vấn, không upsell, không
  // trả lời tự động; khách nhắn tiếp thì nhân viên tự xử lý. (Thay chế độ
  // "purchased" hỗ trợ sau mua của 2026-11-03.)
  if (existingOrder) {
    console.info(
      `[syncPageMessages] Hội thoại ${conversationId} đã có đơn — bot im lặng theo luật chủ shop`
    );
    return false;
  }

  // VÁ ĐỢI-GỘP ĐỊA CHỈ — PHẦN 1 (chủ shop duyệt 10/12): khách gửi địa chỉ
  // từng mảnh thì đợi gom đủ mảnh rồi mới trả 1 lần. Tin mảnh địa chỉ còn
  // "non" (< 45 giây tuổi) thì bỏ qua lượt này KHÔNG đánh dấu đã trả — vòng
  // quét lại trong cron 1 phút sẽ nhặt lại khi đủ tuổi. Lượt tư vấn (hỏi
  // giá/bếp/size/ship/câu hỏi chung) không phải mảnh địa chỉ nên trả ngay.
  if (
    isAddressFragment(message.text) &&
    Date.now() - message.sentAt.getTime() < SETTLE_ADDRESS_MS
  ) {
    console.info(
      `[syncPageMessages] Đợi-gộp địa chỉ: giữ tin ${message.id} (hội thoại ${conversationId}) — mảnh mới ${Math.round((Date.now() - message.sentAt.getTime()) / 1000)}s, chờ đủ ${SETTLE_ADDRESS_MS / 1000}s`
    );
    return false;
  }

  // Đã chốt đơn + tin chỉ là đính kèm không chữ → im lặng, không pitch nữa
  const inboundText = (msgRow?.text || message.text || "").trim();
  if (
    existingOrder &&
    msgRow &&
    (inboundText === "[Đính kèm]" || inboundText === "")
  ) {
    console.info(
      `[syncPageMessages] Hội thoại ${conversationId} đã có đơn — bỏ qua pitch cho tin đính kèm`
    );
    return false;
  }

  // Chặn trả lời trùng: khách gửi lại đúng nội dung vừa được AI trả lời trong vòng
  // 3 phút (chạm đúp, bấm lại nút đặt mua từ quảng cáo) thì bỏ qua, tránh bot lặp y hệt.
  const normalizedText = message.text.trim().toLowerCase();
  if (normalizedText && normalizedText !== "[đính kèm]") {
    const windowStart = new Date(message.sentAt.getTime() - 3 * 60 * 1000);
    const windowEnd = new Date(message.sentAt.getTime() + 3 * 60 * 1000);
    const answeredSiblings = await prisma.pageMessage.findMany({
      where: {
        conversationId,
        direction: "INBOUND",
        id: { not: message.id },
        sentAt: { gte: windowStart, lte: windowEnd },
        aiSuggestedReply: { not: null },
      },
      select: { text: true },
    });
    if (
      answeredSiblings.some(
        (sibling) => sibling.text.trim().toLowerCase() === normalizedText
      )
    ) {
      console.info(
        `[syncPageMessages] Bỏ qua tin trùng nội dung đã trả lời cho page ${page.id}`
      );
      return false;
    }
  }

  // TỐI ƯU TOKEN (chủ shop duyệt 01/12): tin đầu tiên của hội thoại dùng mẫu
  // câu đầu chuẩn, tin like/sticker dùng câu tư vấn mẫu — cả hai không gọi AI.
  const outboundCount = await prisma.pageMessage.count({
    where: { conversationId, direction: "OUTBOUND" },
  });
  const isFirstContact = outboundCount === 0;
  const templateAdvice = await buildTemplateAdvice({
    pageId: page.id,
    conversationId,
    message,
    inboundText,
    isAckOnly,
    isFirstContact,
  });
  const advice =
    templateAdvice ??
    (await generateMessageAdvice({
      userId,
      pageId: page.id,
      messageId: message.id,
      // Tin đầu + lượt đơn giản: Flash trả lời (nhanh + rẻ); lượt mặc cả/
      // phàn nàn/phức tạp giữ Pro. Ảnh vòng 1 vẫn tự kèm ở dưới.
      ...(isFirstContact || isSimpleTurn(inboundText)
        ? { modelTier: "flash" as const }
        : {}),
      // Đã có đơn → ép stage "purchased": chỉ hỗ trợ sau mua, không tư vấn bán
      ...(existingOrder ? { stageOverride: "purchased" as const } : {}),
    }));

  if (!advice.reply) return false;

  // CHỐT CHẶN GIÁ SÀN + TÊN SP (chủ shop chốt 01/12, sau 2 ca bot tự chào 650k
  // ngày 30/11): AI chào giá dưới sàn 679.000đ → thay bằng câu giữ sàn chuẩn;
  // tên gọi tắt "bộ nồi inox 304" → tên chuẩn "bộ nồi Đức 6 món cao cấp".
  if (advice.model !== "template") {
    if (findBelowFloorOffer(advice.reply)) {
      console.error(
        `[syncPageMessages] Chặn tin chào giá dưới sàn cho tin ${message.id} (hội thoại ${conversationId}): ${advice.reply.slice(0, 160)}`
      );
      advice.reply = FLOOR_HOLD_REPLY;
    }
    advice.reply = normalizeProductName(advice.reply);
    // Chặn câu xác nhận sớm (vá 10/12): AI vẫn lọt biến thể "đã lưu
    // LẠI địa chỉ" dù prompt đã cấm — chặn cứng ở code, bỏ đúng dòng
    // chứa câu cấm, giữ phần còn lại.
    const cleanedReply = sanitizeFalseConfirmation(advice.reply);
    if (cleanedReply !== advice.reply) {
      console.error(
        `[syncPageMessages] Chặn câu xác nhận sớm cho tin ${message.id} (hội thoại ${conversationId}): ${advice.reply.slice(0, 160)}`
      );
      advice.reply = cleanedReply;
    }
  }

  // Chặn JSON thô (vá 15/11): đặt TRƯỚC khi đánh dấu đã trả lời để lượt sync
  // sau thử lại với câu trả lời mới thay vì bỏ lơ khách.
  if (isRawJsonReply(advice.reply)) {
    console.error(
      `[syncPageMessages] Chặn tin JSON thô cho tin ${message.id} (hội thoại ${conversationId})`
    );
    return false;
  }

  await prisma.pageMessage.update({
    where: { id: message.id },
    data: {
      aiSuggestedReply: advice.reply,
      aiReplyAt: new Date(),
      aiModel: advice.model || "gemini",
      recommendedProducts: advice.recommendedProducts || undefined,
    },
  });

  // Gioi han gui anh: toi da 2 luot moi hoi thoai (chu shop yeu cau - kem anh
  // vao moi tin tra loi lam phien khach). Moi luot gui gom nhieu anh lien tiep,
  // duoc luu thanh cac tin "[Hinh anh]" co sentAt sat nhau, nen gom nhom
  // 10 giay duoc tinh la 1 luot.
  const MAX_IMAGE_ROUNDS_PER_CONVERSATION = 2;
  const sentImageMessages = await prisma.pageMessage.findMany({
    where: { conversationId, direction: "OUTBOUND", text: "[Hình ảnh]" },
    select: { sentAt: true },
  });
  const imageRoundsSent = new Set(
    sentImageMessages.map((m) => Math.floor(m.sentAt.getTime() / 10000))
  ).size;
  // Đã có đơn thì KHÔNG gửi ảnh sản phẩm nữa — khách đã mua rồi.
  // Luật gửi ảnh (chủ shop 10/11): lượt ảnh đầu tiên tự kèm để mở màn;
  // từ lượt thứ hai chỉ gửi khi khách xin xem ảnh — không spam ảnh.
  // Ảnh chi tiết 12/11: khách hỏi CỤ THỂ 1 chi tiết (đáy/quánh/nồi 18cm/
  // chảo/cận cảnh/kích thước) thì gửi đúng ảnh đó — ảnh là 1 phần câu trả
  // lời, không phải spam. Trần 2 lượt/hội thoại vẫn giữ nguyên.
  const detailPick = pickDetailPhotoFiles(inboundText, imageRoundsSent);
  const maySendImages =
    !existingOrder &&
    imageRoundsSent < MAX_IMAGE_ROUNDS_PER_CONVERSATION &&
    (imageRoundsSent === 0 ||
      customerAskedForPhotos(inboundText) ||
      (detailPick !== null && detailPick.specific));

  let imageProductIds = existingOrder
    ? []
    : advice.sendImages?.length > 0
      ? advice.sendImages
      : advice.recommendedProducts?.map((p) => p.id) || [];

  // Khi bat dau hoi thoai (chua tung gui anh), luon kem anh cua san pham chinh
  // dang ban de khach thay ngay san pham (chu shop yeu cau: tin san pham khi
  // bat dau phai kem 1-2 anh). AI chua chon SP nao thi lay SP dang ban dau tien.
  if (!existingOrder && imageRoundsSent === 0 && imageProductIds.length === 0) {
    const primaryProduct = await prisma.pageProduct.findFirst({
      where: { pageId: page.id, isActive: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
      select: { id: true },
    });
    if (primaryProduct) imageProductIds = [primaryProduct.id];
  }
  let productUrls: string[] = [];
  let customerUrls: string[] = [];
  if (maySendImages) {
    [productUrls, customerUrls] = await Promise.all([
      resolveProductImageUrls(page.id, imageProductIds, {
        maxPerProduct: 2,
        preferredFiles: detailPick?.files,
      }),
      resolveCustomerPhotoUrls(page.id, advice.sendCustomerPhotos || []),
    ]);
  } else if (
    imageProductIds.length > 0 ||
    (advice.sendCustomerPhotos || []).length > 0
  ) {
    console.info(
      "[syncPageMessages] Hoi thoai " + conversationId + " da du " +
        MAX_IMAGE_ROUNDS_PER_CONVERSATION + " luot gui anh - chi gui text"
    );
  }

  // Chốt chặn cuối TRƯỚC KHI GỬI (vá gộp đợt tin 10/11): trong lúc AI
  // soạn trả lời, một lượt sync song song có thể đã trả lời rồi, hoặc
  // khách đã nhắn thêm tin mới hơn — gửi nữa là chồng tin/lặp ý.
  const repliedMeanwhile = await prisma.pageMessage.findFirst({
    where: {
      conversationId,
      direction: "OUTBOUND",
      sentAt: { gt: message.sentAt },
    },
    select: { id: true },
  });
  if (repliedMeanwhile) {
    console.info(
      `[syncPageMessages] Gộp đợt tin: không gửi trả lời cho tin ${message.id} vì đã có trả lời mới hơn (hội thoại ${conversationId})`
    );
    return false;
  }
  if (await findNewerUnansweredInbound(conversationId, message)) {
    console.info(
      `[syncPageMessages] Gộp đợt tin: không gửi trả lời cho tin ${message.id} vì khách đã nhắn tin mới hơn (hội thoại ${conversationId})`
    );
    return false;
  }

  await sendConversationReply({
    conversationId,
    userId,
    text: advice.reply,
    stripCustomerName: true,
    imageUrls: [...productUrls, ...customerUrls],
  });

  void learnAfterAiReply(conversationId, advice.nextStage || advice.consultingStage || "");

  return true;
}

/** Vòng quét đợi-gộp địa chỉ (chạy trong cron 1 phút, sau sync thường):
 * nhặt tin mảnh địa chỉ đã lắng (đủ 45 giây tuổi, trong 30 phút gần
 * nhất, chưa có OUTBOUND sau nó) rồi cho chạy autoReplyToInbound như
 * bình thường — lúc này đã gom đủ mảnh nên chỉ trả 1 lần. Các chốt chặn
 * trong autoReplyToInbound (đã có OUTBOUND mới hơn, có tin mới hơn chưa
 * trả, đã có đơn hoàn chỉnh) vẫn giữ nguyên; lỗi 1 hội thoại không dừng
 * các hội thoại khác. */
export async function sweepSettledAddressReplies(
  pageId: string,
  userId: string
): Promise<{ checked: number; replied: number }> {
  const page = await prisma.page.findUnique({
    where: { id: pageId },
    select: { id: true, autoAiEnabled: true },
  });
  if (!page || !page.autoAiEnabled) return { checked: 0, replied: 0 };
  const nowMs = Date.now();
  const rows = await prisma.pageMessage.findMany({
    where: {
      conversation: { pageId },
      sentAt: { gte: new Date(nowMs - SETTLE_SWEEP_WINDOW_MS) },
    },
    select: {
      id: true,
      conversationId: true,
      direction: true,
      text: true,
      sentAt: true,
      aiSuggestedReply: true,
    },
    orderBy: { sentAt: "desc" },
    take: SETTLE_SWEEP_MAX_MESSAGES,
  });
  const targets = pickSettledAddressTargets(rows, nowMs);
  let replied = 0;
  for (const t of targets) {
    const existingOrder = await prisma.pageCustomerOrder.findFirst({
      where: {
        conversationId: t.conversationId,
        status: { not: "cancelled" },
        phone: { not: null },
        address: { not: null },
      },
      select: { id: true },
    });
    if (existingOrder) continue;
    try {
      const sent = await autoReplyToInbound(
        page,
        t.conversationId,
        { id: t.id, text: t.text, sentAt: t.sentAt },
        userId
      );
      if (sent) replied++;
    } catch (err) {
      console.error(
        `[syncPageMessages] Quét đợi-gộp lỗi hội thoại ${t.conversationId}:`,
        err
      );
    }
  }
  if (targets.length > 0) {
    console.info(
      `[syncPageMessages] Quét đợi-gộp địa chỉ page ${pageId}: ${targets.length} hội thoại đủ tuổi, đã trả ${replied}`
    );
  }
  return { checked: targets.length, replied };
}

export interface SyncPageMessagesOptions {
  conversationLimit?: number;
  messageLimit?: number;
  conversationsAfter?: string;
  conversationId?: string;
  messagesBefore?: string;
  /** Dừng khi đã đồng bộ đủ số tin (dùng cho đồng bộ tất cả) */
  maxMessagesToSync?: number;
}

async function getPageWithToken(pageId: string, userId: string) {
  await refreshPageTokens(userId);

  const page = await prisma.page.findFirst({
    where: {
      id: pageId,
      isActive: true,
      facebookAccount: { userId, isActive: true },
    },
    include: { facebookAccount: true },
  });

  if (!page?.accessTokenEncrypted) {
    throw new Error("Page chưa có token. Hãy kết nối lại Facebook.");
  }

  const pageToken = decrypt(page.accessTokenEncrypted);
  const client = new FacebookGraphClient(pageToken);
  return { page, client };
}

async function upsertConversation(
  page: { id: string; fbPageId: string },
  fbConv: {
    id: string;
    updated_time?: string;
    snippet?: string;
    unread_count?: number;
    participants?: { data?: Array<{ id: string; name?: string }> };
  }
) {
  const participants = fbConv.participants?.data || [];
  const customer = participants.find((p) => p.id !== page.fbPageId);

  return prisma.pageConversation.upsert({
    where: {
      pageId_fbConversationId: {
        pageId: page.id,
        fbConversationId: fbConv.id,
      },
    },
    create: {
      pageId: page.id,
      fbConversationId: fbConv.id,
      participantName: customer?.name || "Khách hàng",
      participantFbId: customer?.id,
      snippet: fbConv.snippet || null,
      unreadCount: fbConv.unread_count || 0,
      lastMessageAt: fbConv.updated_time ? new Date(fbConv.updated_time) : null,
    },
    update: {
      participantName: customer?.name || undefined,
      participantFbId: customer?.id || undefined,
      snippet: fbConv.snippet || null,
      unreadCount: fbConv.unread_count || 0,
      lastMessageAt: fbConv.updated_time ? new Date(fbConv.updated_time) : null,
    },
  });
}

async function syncMessagesForConversation(
  page: { id: string; fbPageId: string; autoAiEnabled: boolean },
  conversationId: string,
  fbMessages: Array<{
    id: string;
    message?: string;
    from?: { id: string; name?: string };
    created_time?: string;
    attachments?: { data?: Array<Record<string, unknown>> };
  }>,
  userId: string
) {
  let messagesSynced = 0;
  let aiSuggestions = 0;

  for (const fbMsg of fbMessages) {
    const fromId = fbMsg.from?.id;
    const direction: MessageDirection =
      fromId === page.fbPageId ? "OUTBOUND" : "INBOUND";
    const text = fbMsg.message?.trim() || "[Đính kèm]";
    const sentAt = fbMsg.created_time ? new Date(fbMsg.created_time) : new Date();

    const existing = await prisma.pageMessage.findUnique({
      where: {
        conversationId_fbMessageId: {
          conversationId,
          fbMessageId: fbMsg.id,
        },
      },
    });

    if (existing) continue;

    const message = await prisma.pageMessage.create({
      data: {
        conversationId,
        fbMessageId: fbMsg.id,
        direction,
        text,
        attachments: fbMsg.attachments?.data
          ? (fbMsg.attachments.data as object)
          : undefined,
        sentAt,
      },
    });
    messagesSynced++;

    let orderJustConfirmed = false;
    if (direction === "INBOUND") {
      try {
        const capture = await captureOrderFromConversation(conversationId, userId);
        orderJustConfirmed = Boolean(capture.confirmationJustSent);
      } catch (err) {
        console.error("[syncPageMessages] order capture failed:", err);
      }
    }

    // Vừa gửi xác nhận đơn cho tin này thì KHÔNG trả lời AI thêm nữa —
    // khách đã chốt đơn, tránh spam 2 tin shop liên tiếp (chủ shop chốt 2026-11-03)
    if (direction === "INBOUND" && page.autoAiEnabled && !orderJustConfirmed) {
      try {
        const sent = await autoReplyToInbound(page, conversationId, message, userId);
        if (sent) aiSuggestions++;
      } catch (err) {
        console.error("[syncPageMessages] AI advice failed:", err);
      }
    }
  }

  return { messagesSynced, aiSuggestions };
}

export async function syncPageMessages(
  pageId: string,
  userId: string,
  options: SyncPageMessagesOptions = {}
) {
  const pageRateLimit = await prisma.page.findUnique({
    where: { id: pageId },
    select: { rateLimitUntil: true, rateLimitStrikes: true },
  });
  if (
    pageRateLimit?.rateLimitUntil &&
    pageRateLimit.rateLimitUntil > new Date()
  ) {
    console.info(
      "[syncPageMessages] Bo qua Page " +
        pageId +
        " - dang cooldown rate limit den " +
        pageRateLimit.rateLimitUntil.toISOString()
    );
    return {
      conversationsSynced: 0,
      messagesSynced: 0,
      aiSuggestions: 0,
      conversationsNextCursor: undefined,
      hasMoreConversations: false,
      messageLimitReached: false,
    };
  }
  const rateLimitStrikes = pageRateLimit?.rateLimitStrikes ?? 0;

  const permCheck = await checkUserMessagingPermission(userId);
  if (permCheck.rateLimited) {
    await recordPageRateLimit(pageId, rateLimitStrikes);
    throw new MessagingPermissionError(FACEBOOK_RATE_LIMIT_MESSAGE);
  }
  if (!permCheck.granted) {
    throw new MessagingPermissionError(
      `Thiếu quyền: ${permCheck.missing.join(", ")}. ` +
        "Bấm «Cấp quyền Messenger» trong Cài đặt hoặc Tin nhắn Page để kết nối lại Facebook."
    );
  }

  const conversationLimit = options.conversationLimit ?? DEFAULT_CONVERSATION_LIMIT;
  const messageLimit = options.messageLimit ?? DEFAULT_MESSAGE_LIMIT;

  const { page, client } = await getPageWithToken(pageId, userId);

  let conversationsSynced = 0;
  let messagesSynced = 0;
  let aiSuggestions = 0;
  let conversationsNextCursor: string | undefined;

  if (options.conversationId) {
    const conversation = await prisma.pageConversation.findFirst({
      where: { id: options.conversationId, pageId: page.id },
    });
    if (!conversation) {
      throw new Error("Hội thoại không tồn tại");
    }

    let messagesBefore = options.messagesBefore;
    if (!messagesBefore) {
      const oldest = await prisma.pageMessage.findFirst({
        where: { conversationId: conversation.id },
        orderBy: { sentAt: "asc" },
        select: { fbMessageId: true },
      });
      messagesBefore = oldest?.fbMessageId;
    }

    let fbMessages: Awaited<
      ReturnType<typeof client.getConversationMessages>
    >;
    try {
      fbMessages = await client.getConversationMessages(
        conversation.fbConversationId,
        page.id,
        { limit: messageLimit, before: messagesBefore }
      );
    } catch (err) {
      if (isRateLimitError(err)) {
        await recordPageRateLimit(pageId, rateLimitStrikes);
      }
      throw err;
    }

    const result = await syncMessagesForConversation(
      page,
      conversation.id,
      fbMessages.data,
      userId
    );
    messagesSynced += result.messagesSynced;
    aiSuggestions += result.aiSuggestions;

    await prisma.page.update({
      where: { id: page.id },
      data: {
        lastMessageSyncAt: new Date(),
        rateLimitUntil: null,
        rateLimitStrikes: 0,
      },
    });

    return {
      conversationsSynced: 0,
      messagesSynced,
      aiSuggestions,
      hasMoreMessages: Boolean(fbMessages.paging?.next),
    };
  }

  let fbConversations;
  try {
    fbConversations = await client.getPageConversations(page.fbPageId, page.id, {
      limit: conversationLimit,
      after: options.conversationsAfter,
    });
  } catch (err) {
    if (isRateLimitError(err)) {
      const minutes = await recordPageRateLimit(pageId, rateLimitStrikes);
      console.error(
        "[syncPageMessages] Page " +
          pageId +
          " bi rate limit - nghi " +
          minutes +
          " phut"
      );
    }
    throw new MessagingPermissionError(formatMessagingError(err));
  }

  conversationsNextCursor = fbConversations.paging?.cursors?.after;

  for (const fbConv of fbConversations.data) {
    if (options.maxMessagesToSync && messagesSynced >= options.maxMessagesToSync) {
      break;
    }

    const existingConv = await prisma.pageConversation.findUnique({
      where: {
        pageId_fbConversationId: {
          pageId: page.id,
          fbConversationId: fbConv.id,
        },
      },
      select: { lastMessageAt: true },
    });

    const conversation = await upsertConversation(page, fbConv);
    conversationsSynced++;

    // Bo qua hoi thoai khong co tin moi ke tu lan dong bo truoc:
    // moi hoi thoai la 1 request Graph, day la noi ton request nhat.
    const fbUpdatedAt = fbConv.updated_time
      ? new Date(fbConv.updated_time)
      : null;
    if (
      existingConv?.lastMessageAt &&
      fbUpdatedAt &&
      existingConv.lastMessageAt >= fbUpdatedAt
    ) {
      continue;
    }

    let fbMessages: Awaited<
      ReturnType<typeof client.getConversationMessages>
    >;
    try {
      fbMessages = await client.getConversationMessages(fbConv.id, page.id, {
        limit: messageLimit,
      });
    } catch (err) {
      if (isRateLimitError(err)) {
        const minutes = await recordPageRateLimit(pageId, rateLimitStrikes);
        console.error(
          "[syncPageMessages] Page " +
            pageId +
            " bi rate limit - nghi " +
            minutes +
            " phut"
        );
      }
      throw err;
    }

    const result = await syncMessagesForConversation(
      page,
      conversation.id,
      fbMessages.data,
      userId
    );
    messagesSynced += result.messagesSynced;
    aiSuggestions += result.aiSuggestions;
  }

  await prisma.page.update({
    where: { id: page.id },
    data: {
      lastMessageSyncAt: new Date(),
      rateLimitUntil: null,
      rateLimitStrikes: 0,
    },
  });

  return {
    conversationsSynced,
    messagesSynced,
    aiSuggestions,
    conversationsNextCursor,
    hasMoreConversations: Boolean(fbConversations.paging?.next),
    messageLimitReached: Boolean(
      options.maxMessagesToSync && messagesSynced >= options.maxMessagesToSync
    ),
  };
}

/** Đồng bộ nhiều hội thoại cho đến khi đạt ~400 tin (giới hạn 300–500) */
export async function syncPageMessagesFull(
  pageId: string,
  userId: string,
  maxMessages = SYNC_FULL_MAX_MESSAGES
) {
  let conversationsAfter: string | undefined;
  let conversationsSynced = 0;
  let messagesSynced = 0;
  let aiSuggestions = 0;
  let hasMoreConversations = true;

  while (messagesSynced < maxMessages && hasMoreConversations) {
    const remaining = maxMessages - messagesSynced;
    const batch = await syncPageMessages(pageId, userId, {
      conversationLimit: SYNC_FULL_CONV_BATCH,
      messageLimit: SYNC_FULL_MESSAGES_PER_CONV,
      conversationsAfter,
      maxMessagesToSync: remaining,
    });

    conversationsSynced += batch.conversationsSynced;
    messagesSynced += batch.messagesSynced;
    aiSuggestions += batch.aiSuggestions;
    hasMoreConversations = Boolean(batch.hasMoreConversations);
    conversationsAfter = batch.conversationsNextCursor;

    if (batch.conversationsSynced === 0) break;
  }

  return {
    conversationsSynced,
    messagesSynced,
    aiSuggestions,
    syncMode: "full" as const,
    maxMessages,
    hasMoreConversations,
  };
}

export async function syncAllPagesForUser(userId: string) {
  const pages = await prisma.page.findMany({
    where: {
      isActive: true,
      facebookAccount: { userId, isActive: true },
    },
  });

  let totalConversations = 0;
  let totalMessages = 0;
  let totalAi = 0;

  for (const page of pages) {
    try {
      const result = await syncPageMessages(page.id, userId);
      totalConversations += result.conversationsSynced;
      totalMessages += result.messagesSynced;
      totalAi += result.aiSuggestions;
    } catch (err) {
      console.error(`[syncAllPages] page ${page.id}:`, err);
    }
  }

  return {
    pagesSynced: pages.length,
    conversationsSynced: totalConversations,
    messagesSynced: totalMessages,
    aiSuggestions: totalAi,
  };
}
