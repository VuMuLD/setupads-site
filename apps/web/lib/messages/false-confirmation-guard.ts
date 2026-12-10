/**
 * Chốt chặn câu xác nhận sớm cho tin AI (vá 10/12, ca Thủy Lê
 * TGDGD-DH-20261210-001: bot nói "Dạ em đã lưu lại địa chỉ của mình
 * rồi ạ" dù đơn chưa đủ thông tin — luật cấm xác nhận sớm đã có trong
 * prompt nhưng AI vẫn lọt biến thể "lưu LẠI / nhận được địa chỉ").
 *
 * - containsFalseConfirmation(reply): true nếu tin chứa 1 câu xác nhận
 *   đơn/địa chỉ sớm ("đã lên đơn", "đã lưu (lại) địa chỉ", "đã nhận
 *   (được) địa chỉ/thông tin", "đã ghi nhận đơn/địa chỉ"...).
 * - sanitizeFalseConfirmation(reply): bỏ đúng DÒNG chứa câu cấm, giữ
 *   lại phần còn lại; nếu không còn gì thì trả CÂU CHỐT chuẩn để hỏi
 *   tiếp thông tin. So khớp trên chữ đã bỏ dấu.
 * - KHÔNG chặn câu nhận SĐT ("đã nhận được số điện thoại") — SĐT đã
 *   nhận thật, câu đó không xác nhận sai về đơn/địa chỉ.
 * - Mẫu "nhan" bắt buộc kèm "da"/"duoc" ("da em nhan duoc dia chi") để
 *   không bắt nhầm "nhắn địa chỉ" (nhan = nhan tin, khong phai nhan duoc).
 */

import { stripVnDiacritics } from "@/lib/messages/vn-text";

export const FALSE_CONFIRMATION_HOLD_REPLY =
  "👉 Anh/Chị cho em xin Tên + SĐT + Địa chỉ, em lên đơn cho mình ạ";

const FALSE_CONFIRMATION_PATTERNS: RegExp[] = [
  /da len don/,
  /da chuan bi don/,
  /da luu (lai )?dia chi/,
  /da luu (lai )?thong tin/,
  /da (em )?nhan (duoc )?dia chi/,
  /em nhan duoc dia chi/,
  /da (em )?nhan (duoc )?thong tin/,
  /em nhan duoc thong tin/,
  /da ghi nhan (don|dia chi)/,
  /em len don cho minh ngay day/,
  /de em chuan bi don/,
];

function hasFalseConfirmationLine(line: string): boolean {
  const stripped = stripVnDiacritics(line).toLowerCase();
  return FALSE_CONFIRMATION_PATTERNS.some((re) => re.test(stripped));
}

export function containsFalseConfirmation(reply: string): boolean {
  return (reply || "")
    .split("\n")
    .some((line) => hasFalseConfirmationLine(line));
}

export function sanitizeFalseConfirmation(reply: string): string {
  const kept = (reply || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !hasFalseConfirmationLine(line));
  if (kept.length === 0) return FALSE_CONFIRMATION_HOLD_REPLY;
  return kept.join("\n");
}
