/**
 * Chốt chặn giá sàn cho tin AI (chủ shop chốt 01/12, sau 2 ca bot tự chào
 * 650k ngày 30/11): giá niêm yết 699.000đ, sàn tuyệt đối 679.000đ.
 *
 * - findBelowFloorOffer(reply): true nếu tin chào 1 mức giá dưới sàn.
 *   Mức giá khách đòi được nhắc lại kèm câu từ chối ("600k thì em không
 *   bán được") KHÔNG tính là chào giá — kiểm tra ngữ cảnh quanh số tiền.
 * - FLOOR_HOLD_REPLY: câu giữ sàn chuẩn thay thế khi bị chặn.
 * - normalizeProductName(reply): thay tên gọi tắt "bộ nồi inox 304" /
 *   "bộ inox 304" (kèm "loại 1" tự thêm) bằng tên chuẩn của shop.
 */

export const FLOOR_VND = 679000;

export const FLOOR_HOLD_REPLY =
  "Dạ mức thấp nhất bên em hỗ trợ được là 679.000đ anh/chị nhé, bộ nồi Đức 6 món cao cấp nặng hơn 7kg, miễn phí ship và được kiểm tra hàng trước khi nhận ạ.\n" +
  "👉 Anh/Chị cho em xin Tên + SĐT + Địa chỉ, em lên đơn cho mình ạ";

const REFUSAL_CUES = [
  "không bán được",
  "không hỗ trợ được",
  "không thể bán",
  "không bán",
  "không có mức",
  "không được ạ",
  "không được anh",
  "không được chị",
];

function parseAmount(m: RegExpExecArray): number | null {
  if (m[1]) return parseInt(m[1].replace(/[.,]/g, ""), 10);
  if (m[2]) return parseInt(m[2], 10) * 1000;
  if (m[3]) return parseInt(m[3], 10);
  return null;
}

export function findBelowFloorOffer(reply: string): boolean {
  const text = (reply || "").toLowerCase();
  const re =
    /(?:(\d{1,3}(?:[.,]\d{3})+)|(\d{3})\s*k|(\d{6}))\s*(?:đ|vnd|vnđ)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const amount = parseAmount(m);
    if (amount === null || amount >= FLOOR_VND || amount < 50000) continue;
    const start = Math.max(0, m.index - 40);
    const end = Math.min(text.length, m.index + m[0].length + 40);
    const window = text.slice(start, end);
    const isEcho = REFUSAL_CUES.some((cue) => window.includes(cue));
    if (!isEcho) return true;
  }
  return false;
}

export function normalizeProductName(reply: string): string {
  return (reply || "")
    .replace(/bộ nồi inox 304 chuẩn loại 1/gi, "bộ nồi Đức 6 món cao cấp")
    .replace(/bộ nồi inox 304 loại 1/gi, "bộ nồi Đức 6 món cao cấp")
    .replace(/bộ inox 304 chuẩn loại 1/gi, "bộ nồi Đức 6 món cao cấp")
    .replace(/bộ inox 304 loại 1/gi, "bộ nồi Đức 6 món cao cấp")
    .replace(/bộ nồi inox 304/gi, "bộ nồi Đức 6 món cao cấp")
    .replace(/bộ inox 304/gi, "bộ nồi Đức 6 món cao cấp");
}
